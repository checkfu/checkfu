import { execFileSync } from "node:child_process"
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Containers } from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import * as Duration from "effect/Duration"
import {
	machineInactivityMs,
	machineStartOptions,
	setUpMachine,
	startFromLayer,
	makeBoundedDestroy,
	ORPHAN_DESTROY_RETRY_MS,
	TRUST_EGRESS_SCRIPT,
} from "../src/Sandbox/CloudflareSandboxes.do.ts"
import { machineSizeOf, SandboxError } from "../src/Sandbox/Sandboxes.ts"

it("skips snapshots on image rollout and discards a failed restore before a fresh boot", async () => {
	const boot = { type: "restore", image: "base", id: "snapshot", layer: "layer" } as const
	const calls: Array<string> = []
	const attempt = (image: string, expired: boolean, failedCleanup = false) =>
		Effect.runPromise(
			startFromLayer(
				boot,
				Effect.succeed(image),
				(candidate) =>
					Effect.suspend(() => {
						calls.push(candidate?.type ?? "fresh")
						if (candidate?.type === "restore") {
							return expired
								? Effect.fail(new SandboxError({ message: "expired" }))
								: Effect.succeed(candidate.layer)
						}
						return Effect.undefined
					}),
				() =>
					Effect.suspend(() => {
						calls.push("discard")
						return failedCleanup
							? Effect.fail(new SandboxError({ message: "still running" }))
							: Effect.void
					}),
			),
		)
	expect(await attempt("base", false)).toEqual({ restoredLayer: "layer" })
	expect((await attempt("rollout", false)).failedSnapshot).toBeUndefined()
	expect(await attempt("base", true)).toEqual({ failedSnapshot: "snapshot" })
	await expect(attempt("base", true, true)).rejects.toThrow("still running")
	expect(calls).toEqual(["restore", "fresh", "restore", "discard", "fresh", "restore", "discard"])
})

it("blames a snapshot only when the start without it succeeds and nothing else explains the failure", async () => {
	const boot = { type: "restore", image: "base", id: "snapshot", layer: "layer" } as const
	const after = (restore: Error, fresh?: Error) =>
		Effect.runPromise(
			startFromLayer(
				boot,
				Effect.succeed("base"),
				(candidate) =>
					Effect.suspend(() => {
						const error = candidate?.type === "restore" ? restore : fresh
						return error === undefined ? Effect.undefined : Effect.fail(error)
					}),
				() => Effect.void,
			),
		)
	const blamed = { failedSnapshot: "snapshot" }
	expect(
		await after(new Containers.ContainerError({ message: "container is not running" })),
	).toEqual(blamed)
	for (const other of [
		new Containers.NoContainerInstanceError({ message: "No container instance available" }),
		new Containers.ContainerRateLimitedError({ message: "Rate limited starting container" }),
		new Containers.ContainerError({ message: "Network connection lost." }),
		new Containers.ContainerError({ message: "internal error; reference = abc" }),
	]) {
		expect(await after(other)).toEqual({})
	}
	await expect(
		after(
			new Containers.ContainerError({ message: "container is not running" }),
			new Containers.ContainerError({ message: "no machine at all" }),
		),
	).rejects.toThrow("no machine at all")
})

it("starts once more without the snapshot when the restored machine cannot be set up", async () => {
	const boot = { type: "restore", image: "base", id: "snapshot", layer: "layer" } as const
	const output = (exitCode: number, stderr = "") => ({
		exitCode,
		stdout: new Uint8Array(),
		stderr: new TextEncoder().encode(stderr),
	})
	const open = async (restored: string, fresh?: string) => {
		const calls: Array<string> = []
		let allowedMs = 0
		const started = await Effect.runPromise(
			Effect.result(
				startFromLayer(
					boot,
					Effect.succeed("base"),
					(candidate, setupMs) =>
						Effect.gen(function* () {
							calls.push(candidate?.type ?? "fresh")
							const problem = candidate?.type === "restore" ? restored : fresh
							yield* setUpMachine(
								(_argv, command) =>
									Effect.sync(() => {
										allowedMs += command.timeout ?? Number.POSITIVE_INFINITY
										// The first command works; the second one meets the problem.
										return command.stdin === undefined || problem === undefined
											? output(0)
											: output(1, problem)
									}),
								"token",
								setupMs,
							)
							return candidate?.type === "restore" ? candidate.layer : undefined
						}),
					() =>
						Effect.sync(() => {
							calls.push("discard")
						}),
				),
			),
		)
		return { started, calls, allowedMs }
	}
	const once = ["restore", "discard", "fresh"]

	const broken = await open("mktemp: Read-only file system")
	expect(broken.started).toMatchObject({ success: { failedSnapshot: "snapshot" } })
	expect(broken.calls).toEqual(once)
	expect(broken.allowedMs).toBeLessThanOrEqual(240_000)

	const slow = await open("Timed out after 60000 ms.")
	expect(slow.started).toMatchObject({ success: {} })
	expect(slow.started).not.toHaveProperty("success.failedSnapshot")
	expect(slow.calls).toEqual(once)

	const both = await open("mktemp: Read-only file system", "no space left")
	expect(both.started).toMatchObject({
		failure: { message: "The machine could not be set up: no space left" },
	})
	expect(both.calls).toEqual(once)
})

const createSelfSignedCert = (dir: string) => {
	const cert = join(dir, "ca.crt")
	const key = join(dir, "ca.key")
	execFileSync("openssl", [
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-subj",
		"/CN=Checkfu Test Egress CA",
		"-days",
		"1",
		"-keyout",
		key,
		"-out",
		cert,
	])
	const hash = execFileSync("openssl", ["x509", "-hash", "-noout", "-in", cert], {
		encoding: "utf8",
	}).trim()
	return { path: cert, hash }
}

describe("CloudflareSandboxes direct CA setup and bounded destroy", () => {
	it("starts the machine at its environment's size and keeps it up for its idle time", () => {
		const deployment = Duration.minutes(10)
		expect(machineSizeOf(undefined, deployment)).toEqual({
			instanceType: "standard-1",
			idleMs: 600_000,
		})
		expect(machineSizeOf({ instance_type: "standard-4" }, deployment)).toEqual({
			instanceType: "standard-4",
			idleMs: 600_000,
		})
		const sized = machineSizeOf(
			{ instance_type: "standard-2", idle_timeout_seconds: 90 },
			deployment,
		)
		expect(sized).toEqual({ instanceType: "standard-2", idleMs: 90_000 })
		expect(machineStartOptions(sized)).toMatchObject({
			enableInternet: false,
			instance: "standard-2",
		})
		expect(machineInactivityMs(sized)).toBe(90_000 + 20 * 60 * 1000)
	})

	it("installs the egress CA cert idempotently without update-ca-certificates", () => {
		const root = mkdtempSync(join(tmpdir(), "checkfu-ca-"))
		try {
			const { path: src, hash } = createSelfSignedCert(root)
			const localDir = join(root, "local-ca")
			const certsDir = join(root, "ssl-certs")
			const bundle = join(certsDir, "ca-certificates.crt")
			const env = {
				...process.env,
				CHECKFU_EGRESS_CA_SRC: src,
				CHECKFU_LOCAL_CA_DIR: localDir,
				CHECKFU_SSL_CERTS_DIR: certsDir,
				CHECKFU_CA_BUNDLE: bundle,
			}

			execFileSync("sh", ["-c", TRUST_EGRESS_SCRIPT], { env })
			const pem = readFileSync(src, "utf8")
			expect(readFileSync(join(localDir, "cloudflare-containers-ca.crt"), "utf8")).toBe(pem)
			expect(readFileSync(join(certsDir, "cloudflare-containers-ca.pem"), "utf8")).toBe(pem)
			const firstBundle = readFileSync(bundle, "utf8")
			expect(firstBundle).toContain(pem)
			expect(lstatSync(join(certsDir, `${hash}.0`)).isSymbolicLink()).toBe(true)

			// Re-running with the same certificate is an idempotent no-op.
			execFileSync("sh", ["-c", TRUST_EGRESS_SCRIPT], { env })
			expect(readFileSync(bundle, "utf8")).toBe(firstBundle)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("fails cleanly when the egress CA certificate is missing", () => {
		const root = mkdtempSync(join(tmpdir(), "checkfu-ca-missing-"))
		try {
			expect(() =>
				execFileSync("sh", ["-c", TRUST_EGRESS_SCRIPT], {
					env: {
						...process.env,
						CHECKFU_EGRESS_CA_SRC: join(root, "missing.crt"),
						CHECKFU_LOCAL_CA_DIR: join(root, "local-ca"),
						CHECKFU_SSL_CERTS_DIR: join(root, "ssl-certs"),
					},
					stdio: "pipe",
				}),
			).toThrow()
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("bounds hanging container destroys and retries cleanup through the orphan alarm", async () => {
		let orphan = false
		let running = true
		let hangDestroy = true
		const alarms: Array<number> = []
		let clock = 1000

		const destroyer = makeBoundedDestroy({
			running: Effect.sync(() => running),
			destroy: Effect.suspend(() =>
				hangDestroy
					? Effect.never
					: Effect.sync(() => {
							running = false
						}),
			),
			isOrphan: () => orphan,
			markOrphan: () => {
				orphan = true
			},
			clearOrphan: () => {
				orphan = false
			},
			scheduleAlarm: (at) =>
				Effect.sync(() => {
					alarms.push(at)
				}),
			now: () => clock,
			deadlineMs: 25,
			retryDelayMs: ORPHAN_DESTROY_RETRY_MS,
		})

		const first = await Effect.runPromise(destroyer.destroy())
		expect(first).toEqual({ status: "timed_out" })
		expect(orphan).toBe(true)
		expect(alarms).toEqual([1000 + ORPHAN_DESTROY_RETRY_MS])

		// Alarm retries while destroy still hangs: re-arms for later without throwing.
		clock = 31_000
		const second = await Effect.runPromise(destroyer.reapOrphan())
		expect(second).toEqual({ status: "timed_out" })
		expect(orphan).toBe(true)
		expect(alarms).toEqual([1000 + ORPHAN_DESTROY_RETRY_MS, 31_000 + ORPHAN_DESTROY_RETRY_MS])

		// Next alarm succeeds and clears orphan state.
		hangDestroy = false
		const third = await Effect.runPromise(destroyer.reapOrphan())
		expect(third).toEqual({ status: "destroyed" })
		expect(orphan).toBe(false)
		expect(running).toBe(false)

		const idle = await Effect.runPromise(destroyer.reapOrphan())
		expect(idle).toEqual({ status: "idle" })
	})

	it("clears orphan state without calling destroy when the container already stopped", async () => {
		let orphan = true
		let destroyed = 0
		const destroyer = makeBoundedDestroy({
			running: Effect.succeed(false),
			destroy: Effect.sync(() => {
				destroyed += 1
			}),
			isOrphan: () => orphan,
			markOrphan: () => {
				orphan = true
			},
			clearOrphan: () => {
				orphan = false
			},
			scheduleAlarm: () => Effect.void,
			deadlineMs: 25,
		})

		const outcome = await Effect.runPromise(destroyer.reapOrphan())
		expect(outcome).toEqual({ status: "destroyed" })
		expect(orphan).toBe(false)
		expect(destroyed).toBe(0)
	})
})
