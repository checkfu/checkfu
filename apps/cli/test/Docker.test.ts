import { MACHINE_ENTRYPOINT_SCRIPT } from "@checkfu/pi/machine-entrypoint"
import type { RunnerWorkItem, RunnerWorkResult } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Redacted from "effect/Redacted"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import { spawnSync } from "node:child_process"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	describePlatform,
	dockerMachines,
	machinePlatform,
	SANDBOX_IMAGE_PLATFORM,
} from "../src/SelfHosted/Docker.ts"
import type { Machines } from "../src/SelfHosted/Machines.ts"
import type { ContainerLimits } from "../src/SelfHosted/Docker.ts"
import { scopedEgressNetwork } from "../src/SelfHosted/EgressNetwork.ts"
import { startRunnerEgressProxy } from "../src/SelfHosted/EgressProxy.ts"
import { machineFailure, serve } from "../src/SelfHosted/Serve.ts"
import { sessionAllowlists } from "../src/SelfHosted/SessionAllowlists.ts"
import type { WorkClient } from "../src/SelfHosted/Work.ts"

const utf8 = new TextEncoder()

const makeFakeHandle = (options: {
	readonly exitCode: number
	readonly stdoutChunks?: ReadonlyArray<Uint8Array>
	readonly stderrChunks?: ReadonlyArray<Uint8Array>
}) => {
	const code = ChildProcessSpawner.ExitCode(options.exitCode)
	return ChildProcessSpawner.makeHandle({
		pid: ChildProcessSpawner.ProcessId(1),
		exitCode: Effect.succeed(code),
		exitStatus: Effect.succeed({ _tag: "Exited", code }),
		isRunning: Effect.succeed(false),
		kill: () => Effect.void,
		stdin: Sink.drain,
		stdout:
			options.stdoutChunks === undefined ? Stream.empty : Stream.fromIterable(options.stdoutChunks),
		stderr:
			options.stderrChunks === undefined ? Stream.empty : Stream.fromIterable(options.stderrChunks),
		all: Stream.empty,
		getInputFd: () => Sink.drain,
		getOutputFd: () => Stream.empty,
		unref: Effect.succeed(Effect.void),
	})
}

const newSessionHandle = (args: ReadonlyArray<string>) =>
	makeFakeHandle(
		args[0] === "inspect"
			? {
					exitCode: 1,
					stderrChunks: [
						utf8.encode(`Error response from daemon: No such container: ${args.at(-1)}`),
					],
				}
			: { exitCode: 0 },
	)

describe("machine lifecycle", () => {
	const lifecycle = (exitCode: number, stdout: string, stderr: string) =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			let revoked = false
			const fake = ChildProcessSpawner.make((command) => {
				if (command._tag !== "StandardCommand") {
					return Effect.die(new Error("expected command"))
				}
				const op = String(command.args[0])
				calls.push(op)
				return Effect.succeed(
					makeFakeHandle({
						exitCode: op === "inspect" ? exitCode : op === "rm" && stderr === "busy" ? 1 : 0,
						stdoutChunks: [utf8.encode(op === "ps" ? "abc" : stdout)],
						stderrChunks: [utf8.encode(stderr)],
					}),
				)
			})
			const machines = yield* dockerMachines({
				image: "sandbox:test",
				environmentId: "env_1",
				runnerId: "r1",
				proxy: {
					url: "http://localhost:1234",
					onRemoveAll: () => {
						revoked = true
					},
				},
			}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake))
			return { machines, calls, revoked: () => revoked }
		})
	it.effect("leaves unknown states untouched", () =>
		Effect.gen(function* () {
			for (const [exitCode, stdout, stderr] of [
				[1, "", "permission denied"],
				[1, "", "error: no such container: other"],
				[0, "invalid", ""],
				[1, "", ""],
			] as const) {
				const { machines, calls } = yield* lifecycle(exitCode, stdout, stderr)
				const failure = yield* Effect.flip(machines.start("ses"))
				expect(failure.message).toContain("inspect")
				expect(calls).toEqual(["inspect"])
			}
		}),
	)
	it.effect("reuses running machines and replaces stopped machines", () =>
		Effect.gen(function* () {
			for (const state of ["true", "false"]) {
				const { machines, calls } = yield* lifecycle(0, state, "")
				yield* machines.start("ses")
				expect(calls).toEqual(state === "true" ? ["inspect"] : ["inspect", "rm", "run", "exec"])
			}
		}),
	)
	it.effect("drops the name a machine's image came with, and keeps one the machine was given", () =>
		Effect.acquireUseRelease(
			Effect.sync(() => mkdtempSync(join(tmpdir(), "checkfu-machine-"))),
			(home) =>
				Effect.gen(function* () {
					const name = join(home, ".checkfu", "incarnation")
					const hostname = join(home, "hostname")
					mkdirSync(join(home, ".checkfu"))
					writeFileSync(name, "0123456789abcdef0123456789abcdef")
					writeFileSync(hostname, "container")
					utimesSync(hostname, 2000, 2000)
					const spawner = ChildProcessSpawner.make((command) => {
						if (command._tag !== "StandardCommand") {
							return Effect.die(new Error("expected command"))
						}
						const args = command.args.map(String)
						if (args[0] !== "exec") {
							return Effect.succeed(newSessionHandle(args))
						}
						const [shell = "", ...script] = args.slice(2)
						const ran = spawnSync(
							shell,
							script.map((arg) => arg.replaceAll("/etc/hostname", hostname)),
							{ env: { PATH: process.env.PATH, HOME: home } },
						)
						return Effect.succeed(makeFakeHandle({ exitCode: ran.status ?? 1 }))
					})
					const machines = yield* dockerMachines({
						image: "made-from-a-used-machine",
						environmentId: "env_1",
						runnerId: "r1",
					}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

					utimesSync(name, 3000, 3000)
					expect((yield* machines.start("ses")).exitCode).toBe(0)
					expect(existsSync(name)).toBe(true)

					utimesSync(name, 1000, 1000)
					expect((yield* machines.start("ses")).exitCode).toBe(0)
					expect(existsSync(name)).toBe(false)

					expect((yield* machines.start("ses")).exitCode).toBe(0)
				}),
			(home) => Effect.sync(() => rmSync(home, { recursive: true, force: true })),
		),
	)
	it.effect("reports failed bulk removal while revoking credentials", () =>
		Effect.gen(function* () {
			const { machines, revoked } = yield* lifecycle(0, "", "busy")
			const failure = yield* Effect.flip(machines.removeAll)
			expect(failure.message).toContain("busy")
			expect(revoked()).toBe(true)
		}),
	)
})

describe("two runners with one id on one Docker host", () => {
	/** A Docker daemon that keeps containers and networks by name, with their labels. */
	const daemon = () => {
		const containers = new Map<string, ReadonlyArray<string>>()
		const networks = new Map<string, ReadonlyArray<string>>()
		const valuesOf = (args: ReadonlyArray<string>, flag: string) =>
			args.flatMap((arg, at) => (args[at - 1] === flag ? [arg] : []))
		const list = (things: Map<string, ReadonlyArray<string>>, args: ReadonlyArray<string>) =>
			Array.from(things)
				.filter(([, labels]) =>
					valuesOf(args, "--filter").every((filter) =>
						labels.includes(filter.slice("label=".length)),
					),
				)
				.map(([name]) => name)
				.join("\n")
		const spawner = ChildProcessSpawner.make((command) => {
			if (command._tag !== "StandardCommand") {
				return Effect.die(new Error("expected command"))
			}
			const args = command.args.map(String)
			const [things, op] =
				args[0] === "network" ? [networks, args[1]] : ([containers, args[0]] as const)
			if (op === "inspect") {
				return Effect.succeed(newSessionHandle(args))
			}
			if (op === "run") {
				things.set(valuesOf(args, "--name")[0] ?? "", valuesOf(args, "--label"))
			} else if (op === "create") {
				things.set(args.at(-1) ?? "", valuesOf(args, "--label"))
			} else if (op === "rm") {
				args.forEach((name) => things.delete(name))
			}
			const stdout = op === "ps" || op === "ls" ? list(things, args) : ""
			return Effect.succeed(makeFakeHandle({ exitCode: 0, stdoutChunks: [utf8.encode(stdout)] }))
		})
		return { containers, networks, spawner }
	}

	it.effect("keeps one environment's machines when the other environment's runner cleans up", () =>
		Effect.gen(function* () {
			const { containers, spawner } = daemon()
			const runner = (environmentId: string) =>
				dockerMachines({ image: "sandbox:test", environmentId, runnerId: "host" }).pipe(
					Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				)
			const first = yield* runner("env_1")
			const second = yield* runner("env_2")
			yield* first.start("ses_a")
			yield* second.start("ses_b")
			yield* second.removeAll
			expect(Array.from(containers.keys())).toEqual(["checkfu-env_1-ses_a"])
			yield* first.removeAll
			expect(containers.size).toBe(0)
		}),
	)

	it.effect("keeps one environment's way out when the other environment's runner starts", () =>
		Effect.gen(function* () {
			const { containers, networks, spawner } = daemon()
			const egress = (environmentId: string) =>
				scopedEgressNetwork({
					runnerId: "host",
					environmentId,
					image: "sandbox:test",
					proxyHost: "host.docker.internal",
					proxyPort: 1234,
				})
			yield* Effect.gen(function* () {
				const first = yield* egress("env_1")
				const network = yield* first.join("ses_a")
				yield* Effect.scoped(egress("env_2"))
				expect(Array.from(containers.keys())).toEqual([first.forwarder])
				expect(Array.from(networks.keys())).toEqual([network])
			}).pipe(
				Effect.scoped,
				Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
			)
			expect(containers.size + networks.size).toBe(0)
		}),
	)
})

describe("dockerMachines bounded output and per-session proxy tokens", () => {
	it.effect(
		"caps stdout (head) and stderr (tail) buffering without retaining chunks beyond the cap",
		() =>
			Effect.gen(function* () {
				const stdoutPayload = new Uint8Array(2500)
				for (let i = 0; i < stdoutPayload.byteLength; i += 1) {
					stdoutPayload[i] = 65 + (i % 26)
				}
				const stderrPayload = new Uint8Array(2500)
				for (let i = 0; i < stderrPayload.byteLength; i += 1) {
					stderrPayload[i] = 97 + (i % 26)
				}

				const chunk = (data: Uint8Array, size: number): Array<Uint8Array> => {
					const out: Array<Uint8Array> = []
					for (let offset = 0; offset < data.byteLength; offset += size) {
						out.push(data.subarray(offset, Math.min(data.byteLength, offset + size)))
					}
					return out
				}

				const fakeSpawner = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand") {
						return Effect.die(new Error("Expected StandardCommand"))
					}
					return Effect.succeed(
						makeFakeHandle({
							exitCode: 0,
							stdoutChunks: chunk(stdoutPayload, 137),
							stderrChunks: chunk(stderrPayload, 149),
						}),
					)
				})

				const machines = yield* dockerMachines({
					image: "ghcr.io/checkfu/sandbox:test",
					environmentId: "env_1",
					runnerId: "runner_1",
					maxStdoutBytes: 1024,
					maxStderrBytes: 512,
				}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner))

				const ran = yield* machines.exec("ses_noisy", {
					argv: ["cat"],
					cwd: null,
					env: {},
					stdin: undefined,
				})

				expect(ran.exitCode).toBe(0)
				expect(ran.stdout.byteLength).toBe(1024)
				expect(ran.stdoutTruncated).toBe(true)
				expect(ran.stdout).toEqual(stdoutPayload.subarray(0, 1024))

				expect(ran.stderr.byteLength).toBe(512)
				expect(ran.stderrTruncated).toBe(true)
				expect(ran.stderr).toEqual(stderrPayload.subarray(stderrPayload.byteLength - 512))
			}),
	)

	it.effect("asks Docker before it calls a machine missing, and stops a cancelled command", () =>
		Effect.gen(function* () {
			let state = "true"
			const calls: Array<ReadonlyArray<string>> = []
			const spawner = ChildProcessSpawner.make((command) => {
				if (command._tag !== "StandardCommand") {
					return Effect.die(new Error("Expected StandardCommand"))
				}
				const args = command.args.map(String)
				calls.push(args)
				if (args.includes("sleep")) {
					return Effect.never
				}
				return Effect.succeed(
					makeFakeHandle(
						args[0] === "inspect"
							? { exitCode: 0, stdoutChunks: [utf8.encode(state)] }
							: args.includes("grep")
								? {
										exitCode: 7,
										stderrChunks: [
											utf8.encode("Error response from daemon: No such container: other"),
										],
									}
								: { exitCode: 0 },
					),
				)
			})
			const machines = yield* dockerMachines({
				image: "sandbox:test",
				environmentId: "env_1",
				runnerId: "r1",
			}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
			const run = (...argv: ReadonlyArray<string>) =>
				machines.exec("ses", { argv, cwd: null, env: {}, stdin: undefined })
			expect((yield* run("grep", "container", "docker.log")).exitCode).toBe(7)
			state = "false"
			expect((yield* Effect.flip(run("grep", "container", "docker.log"))).message).toContain(
				"not running on this runner",
			)

			const slow = yield* Effect.forkChild(run("sleep", "600"), { startImmediately: true })
			yield* Fiber.interrupt(slow)
			const [started, stopped] = calls.slice(-2)
			expect(started).toEqual(expect.arrayContaining(["sleep", "600"]))
			expect(stopped?.join(" ")).toContain("kill -9")
			// Both name the same command.
			expect(stopped?.at(-1)).toBe(started?.at(-3))
		}),
	)

	it.effect("assigns distinct per-session proxy tokens on start and revokes them on remove", () =>
		Effect.gen(function* () {
			const proxy = yield* Effect.promise(() =>
				startRunnerEgressProxy({
					baseUrl: "https://api.checkfu.example",
					environmentId: "env_1",
					runnerKey: Redacted.make("ckr_secret"),
					allowedHosts: () => [],
					requireSessionTokens: true,
				}),
			)
			try {
				const runCalls: Array<ReadonlyArray<string>> = []
				const fakeSpawner = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand") {
						return Effect.die(new Error("Expected StandardCommand"))
					}
					const args = command.args.map((arg) =>
						typeof arg === "string" ? arg : Redacted.value(arg),
					)
					if (args[0] === "run") {
						runCalls.push(args)
					}
					return Effect.succeed(newSessionHandle(args))
				})

				const machines = yield* dockerMachines({
					image: "ghcr.io/checkfu/sandbox:test",
					environmentId: "env_1",
					runnerId: "runner_1",
					proxy: {
						url: proxy.containerUrl,
						urlForSession: proxy.sessionContainerUrl,
						onSessionRemoved: proxy.revokeSession,
						onRemoveAll: proxy.clearSessionTokens,
					},
				}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner))

				yield* machines.start("ses_A")
				yield* machines.start("ses_B")

				const proxyEnvA = runCalls[0]?.find((arg) => arg.startsWith("HTTP_PROXY="))
				const proxyEnvB = runCalls[1]?.find((arg) => arg.startsWith("HTTP_PROXY="))
				expect(proxyEnvA).toBeDefined()
				expect(proxyEnvB).toBeDefined()

				const urlA = new URL(proxyEnvA!.slice("HTTP_PROXY=".length))
				const urlB = new URL(proxyEnvB!.slice("HTTP_PROXY=".length))
				expect(urlA.username).toBe("ses_A")
				expect(urlB.username).toBe("ses_B")
				expect(urlA.password.length).toBeGreaterThanOrEqual(32)
				expect(urlB.password.length).toBeGreaterThanOrEqual(32)
				expect(urlA.password).not.toBe(urlB.password)

				// Removing ses_A revokes its token so starting ses_A again mints a fresh token.
				yield* machines.remove("ses_A")
				yield* machines.start("ses_A")
				const proxyEnvA2 = runCalls[2]?.find((arg) => arg.startsWith("HTTP_PROXY="))
				const urlA2 = new URL(proxyEnvA2!.slice("HTTP_PROXY=".length))
				expect(urlA2.password).not.toBe(urlA.password)
			} finally {
				yield* Effect.promise(() => proxy.close())
			}
		}),
	)

	it.effect(
		"starts each container without capabilities beyond setup's, without new privileges and within the runner's limits",
		() =>
			Effect.gen(function* () {
				const runCalls: Array<ReadonlyArray<string>> = []
				const fakeSpawner = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand") {
						return Effect.die(new Error("Expected StandardCommand"))
					}
					const args = command.args.map((arg) =>
						typeof arg === "string" ? arg : Redacted.value(arg),
					)
					if (args[0] === "run") {
						runCalls.push(args)
					}
					return Effect.succeed(newSessionHandle(args))
				})
				const start = (limits?: ContainerLimits) =>
					dockerMachines({
						image: "ghcr.io/checkfu/sandbox:test",
						environmentId: "env_1",
						runnerId: "runner_1",
						...(limits === undefined ? {} : { limits }),
					}).pipe(
						Effect.flatMap((machines) => machines.start("ses_A")),
						Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner),
					)
				yield* start()
				yield* start({ memory: "512m", pids: 128, readOnlyRoot: true })
				const [defaults, bounded] = runCalls
				expect(defaults).toEqual(
					expect.arrayContaining([
						"--cap-drop=ALL",
						"--cap-add=SETUID",
						"--cap-add=SETGID",
						"--cap-add=CHOWN",
						"--security-opt=no-new-privileges",
						"--pids-limit=4096",
						"--memory=4g",
						"--memory-swap=4g",
					]),
				)
				expect(defaults).not.toContain("--read-only")
				expect(defaults?.filter((arg) => arg.startsWith("--cap-add="))).toHaveLength(7)
				expect(defaults?.indexOf("--cap-drop=ALL")).toBeLessThan(
					defaults?.indexOf("ghcr.io/checkfu/sandbox:test") ?? 0,
				)
				// The container runs the image's workspace agent, as a Checkfu-hosted machine does.
				expect(defaults?.slice(-4)).toEqual([
					"ghcr.io/checkfu/sandbox:test",
					"sh",
					"-c",
					MACHINE_ENTRYPOINT_SCRIPT,
				])
				expect(bounded).toEqual(
					expect.arrayContaining([
						"--pids-limit=128",
						"--memory=512m",
						"--memory-swap=512m",
						"--read-only",
						"--tmpfs=/tmp",
						"--tmpfs=/run",
					]),
				)
			}),
	)

	const recording = (answer: (args: ReadonlyArray<string>) => string = () => "") => {
		const calls: Array<ReadonlyArray<string>> = []
		const spawner = ChildProcessSpawner.make((command) => {
			if (command._tag !== "StandardCommand") {
				return Effect.die(new Error("Expected StandardCommand"))
			}
			const args = command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg)))
			calls.push(args)
			return Effect.succeed(
				args[0] === "inspect"
					? newSessionHandle(args)
					: makeFakeHandle({ exitCode: 0, stdoutChunks: [utf8.encode(answer(args))] }),
			)
		})
		return { calls, spawner }
	}

	it.effect("mounts the operator's folders read-only unless marked writable, written as them", () =>
		Effect.gen(function* () {
			const { calls, spawner } = recording()
			const machines = yield* dockerMachines({
				image: "sandbox:test",
				environmentId: "env_1",
				runnerId: "r1",
				hostMounts: [
					{ name: "docs", source: "/home/me/docs", access: "read_only" },
					{ name: "out", source: "/home/me/out", access: "read_write" },
				],
				writeAs: 1000,
			}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
			yield* machines.start("ses_A")
			const run = calls.find((args) => args[0] === "run") ?? []
			expect(run.flatMap((arg, at) => (run[at - 1] === "--mount" ? [arg] : []))).toEqual([
				"type=bind,source=/home/me/docs,target=/mnt/host/docs,bind-propagation=rprivate,readonly,bind-recursive=readonly",
				"type=bind,source=/home/me/out,target=/mnt/host/out,bind-propagation=rprivate",
			])
			expect(run).toContain("--cap-drop=ALL")
			expect(run.lastIndexOf("--mount")).toBeLessThan(run.indexOf("sandbox:test"))
			expect(calls.at(-1)?.slice(0, 2)).toEqual(["exec", "checkfu-env_1-ses_A"])
			expect(calls.at(-1)?.at(-1)).toBe("1000")
		}),
	)

	it.effect("removes the machines an earlier runner left with other folders", () =>
		Effect.gen(function* () {
			const mount = { name: "docs", source: "/home/me/docs", access: "read_only" } as const
			const withMount = recording()
			const options = { image: "sandbox:test", environmentId: "env_1", runnerId: "r1" }
			const machines = yield* dockerMachines({ ...options, hostMounts: [mount] }).pipe(
				Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, withMount.spawner),
			)
			yield* machines.start("ses_A")
			const label = withMount.calls.flat().find((arg) => arg.startsWith("checkfu.mounts=")) ?? ""
			const digest = label.slice("checkfu.mounts=".length)
			expect(digest).not.toBe("")
			const removedBy = (hostMounts: ReadonlyArray<typeof mount>) =>
				Effect.gen(function* () {
					const { calls, spawner } = recording((args) =>
						args[0] === "ps" ? `mounted ${digest}\nplain \n` : "",
					)
					const restarted = yield* dockerMachines({ ...options, hostMounts }).pipe(
						Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
					)
					yield* restarted.removeOutdated
					return calls.filter((args) => args[0] === "rm")
				})
			expect(yield* removedBy([mount])).toEqual([["rm", "-f", "plain"]])
			expect(yield* removedBy([])).toEqual([["rm", "-f", "mounted"]])
		}),
	)

	it.effect(
		"runs the image for the platform it was built for, and the host's when none is named",
		() =>
			Effect.gen(function* () {
				const runCalls: Array<ReadonlyArray<string>> = []
				const fakeSpawner = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand") {
						return Effect.die(new Error("Expected StandardCommand"))
					}
					const args = command.args.map((arg) =>
						typeof arg === "string" ? arg : Redacted.value(arg),
					)
					if (args[0] === "run") {
						runCalls.push(args)
					}
					return Effect.succeed(newSessionHandle(args))
				})
				const start = (platform?: string) =>
					dockerMachines({
						image: "ghcr.io/checkfu/sandbox:test",
						environmentId: "env_1",
						runnerId: "runner_1",
						...(platform === undefined ? {} : { platform }),
					}).pipe(
						Effect.flatMap((machines) => machines.start("ses_A")),
						Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner),
					)
				yield* start("linux/amd64")
				yield* start()
				const [pinned, host] = runCalls
				const at = pinned?.indexOf("--platform") ?? -1
				expect(at).toBeGreaterThan(0)
				expect(pinned?.[at + 1]).toBe("linux/amd64")
				expect(at).toBeLessThan(pinned?.indexOf("ghcr.io/checkfu/sandbox:test") ?? 0)
				expect(host).not.toContain("--platform")
			}),
	)

	it("asks for the sandbox image's own platform, which its workflow builds, and names emulation", () => {
		const workflow = readFileSync(
			new URL("../../../.github/workflows/sandbox-image.yml", import.meta.url),
			"utf8",
		)
		expect(workflow).toContain(`docker build --platform ${SANDBOX_IMAGE_PLATFORM}`)
		expect(machinePlatform({ image: undefined, platform: undefined })).toBe("linux/amd64")
		expect(machinePlatform({ image: "my/image:1", platform: undefined })).toBeUndefined()
		expect(machinePlatform({ image: undefined, platform: "linux/arm64" })).toBe("linux/arm64")
		expect(describePlatform("linux/amd64", "arm64")).toBe(
			"linux/amd64, emulated on this arm64 host",
		)
		expect(describePlatform("linux/amd64", "x64")).toBe("linux/amd64")
		expect(describePlatform(undefined, "arm64")).toBe("the host's platform")
	})

	it.live("serve prints each machine it could not start with docker's reason", () =>
		Effect.gen(function* () {
			const logged: Array<string> = []
			const reports: Array<RunnerWorkResult> = []
			let leased = false
			const work: WorkClient = {
				lease: () => {
					if (leased) {
						return Effect.as(Effect.sleep("20 millis"), [])
					}
					leased = true
					return Effect.succeed([
						{
							id: "work_start",
							session_id: "ses_1",
							op: "start",
							argv: [],
							cwd: null,
							env: {},
							stdin_base64: null,
							stdin_file: null,
						} satisfies RunnerWorkItem,
					])
				},
				heartbeat: () => Effect.succeed({ cancel: [], expired: [] }),
				report: (_id, result) => Effect.sync(() => void reports.push(result)),
				input: () => Effect.succeed(new Uint8Array()),
				output: () => Effect.succeed("file_unused"),
			}
			const machines: Machines = {
				start: () =>
					Effect.succeed({
						exitCode: 125,
						stdout: new Uint8Array(),
						stderr: utf8.encode(
							"Unable to find image 'ghcr.io/checkfu/sandbox:abc' locally\ndocker: Error response from daemon: no matching manifest for linux/arm64/v8 in the manifest list entries\n\nRun 'docker run --help' for more information\n",
						),
					}),
				exec: () => Effect.die(new Error("unused")),
				remove: () => Effect.die(new Error("unused")),
				removeAll: Effect.void,
			}
			const stop = yield* Deferred.make<void>()
			const fiber = yield* Effect.forkChild(
				serve({
					work,
					machines,
					capacity: 1,
					heartbeatEvery: "1 hour",
					retryAfter: "5 millis",
					stop: Deferred.await(stop),
					log: (line) => Effect.sync(() => void logged.push(line)),
				}),
			)
			while (reports.length === 0) {
				yield* Effect.sleep("5 millis")
			}
			yield* Deferred.succeed(stop, undefined)
			yield* Fiber.join(fiber)

			expect(reports[0]).toMatchObject({ exit_code: 125 })
			expect(logged).toContain(
				"Could not start the machine of session ses_1: Unable to find image 'ghcr.io/checkfu/sandbox:abc' locally / docker: Error response from daemon: no matching manifest for linux/arm64/v8 in the manifest list entries",
			)
			expect(machineFailure({ error: "Docker is not running" })).toBe("Docker is not running")
			expect(machineFailure({ exit_code: 0, stdout: "", stderr: "" })).toBeUndefined()
		}),
	)

	it.live("serve reports an error instead of uploading truncated stdout", () =>
		Effect.gen(function* () {
			const reports: Array<{ readonly id: string; readonly result: RunnerWorkResult }> = []
			let uploads = 0
			let leased = false
			const work: WorkClient = {
				lease: () => {
					if (leased) {
						return Effect.as(Effect.sleep("20 millis"), [])
					}
					leased = true
					return Effect.succeed([
						{
							id: "work_trunc",
							session_id: "ses_1",
							op: "exec",
							argv: ["yes"],
							cwd: null,
							env: {},
							stdin_base64: null,
							stdin_file: null,
						} satisfies RunnerWorkItem,
					])
				},
				heartbeat: () => Effect.succeed({ cancel: [], expired: [] }),
				report: (id, result) => Effect.sync(() => void reports.push({ id, result })),
				input: () => Effect.succeed(new Uint8Array()),
				output: () =>
					Effect.sync(() => {
						uploads += 1
						return "file_should_not_upload"
					}),
			}
			const machines: Machines = {
				start: () =>
					Effect.succeed({ exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }),
				exec: () =>
					Effect.succeed({
						exitCode: 0,
						stdout: utf8.encode("truncated"),
						stderr: new Uint8Array(),
						stdoutTruncated: true,
					}),
				remove: () =>
					Effect.succeed({ exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }),
				removeAll: Effect.void,
			}

			const stop = yield* Deferred.make<void>()
			const fiber = yield* Effect.forkChild(
				serve({
					work,
					machines,
					capacity: 1,
					heartbeatEvery: "1 hour",
					retryAfter: "5 millis",
					stop: Deferred.await(stop),
					log: () => Effect.void,
				}),
			)
			while (reports.length === 0) {
				yield* Effect.sleep("5 millis")
			}
			yield* Deferred.succeed(stop, undefined)
			yield* Fiber.join(fiber)

			expect(uploads).toBe(0)
			expect(reports).toHaveLength(1)
			expect(reports[0]?.result).toEqual({
				error: expect.stringContaining("wrote more than"),
			})
		}),
	)

	it.live(
		"serve keeps the allowlist each work item carries for its session until the session is removed",
		() =>
			Effect.gen(function* () {
				const item = (
					id: string,
					op: RunnerWorkItem["op"],
					hosts?: ReadonlyArray<string> | null,
				): RunnerWorkItem => ({
					id,
					session_id: "ses_1",
					op,
					argv: op === "exec" ? ["true"] : [],
					cwd: null,
					env: {},
					stdin_base64: null,
					stdin_file: null,
					...(hosts === undefined ? {} : { allowed_hosts: hosts }),
				})
				const batches = [
					[item("w1", "start", ["github.com"])],
					[item("w2", "exec")],
					[item("w3", "exec", ["pypi.org"])],
					[item("w4", "remove", ["pypi.org"])],
				]
				const allowlists = sessionAllowlists(null)
				const seen: Array<ReadonlyArray<string> | null> = []
				const whileRemoving: Array<ReadonlyArray<string> | null> = []
				const reported: Array<string> = []
				const ok = { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }
				const work: WorkClient = {
					lease: () => {
						const next =
							batches.length > 0 && reported.length === 4 - batches.length
								? batches.shift()
								: undefined
						return next === undefined
							? Effect.as(Effect.sleep("5 millis"), [])
							: Effect.succeed(next)
					},
					heartbeat: () => Effect.succeed({ cancel: [], expired: [] }),
					report: (id) =>
						Effect.sync(() => {
							seen.push(allowlists.of("ses_1"))
							reported.push(id)
						}),
					input: () => Effect.succeed(new Uint8Array()),
					output: () => Effect.succeed("file_unused"),
				}
				const machines: Machines = {
					start: () => Effect.succeed(ok),
					exec: () => Effect.succeed(ok),
					remove: () =>
						Effect.sync(() => {
							whileRemoving.push(allowlists.of("ses_1"))
							return ok
						}),
					removeAll: Effect.void,
				}
				const stop = yield* Deferred.make<void>()
				const fiber = yield* Effect.forkChild(
					serve({
						work,
						machines,
						capacity: 1,
						heartbeatEvery: "1 hour",
						retryAfter: "5 millis",
						stop: Deferred.await(stop),
						log: () => Effect.void,
						allowlists,
					}),
				)
				while (reported.length < 4) {
					yield* Effect.sleep("5 millis")
				}
				yield* Deferred.succeed(stop, undefined)
				yield* Fiber.join(fiber)
				expect(seen).toEqual([["github.com"], ["github.com"], ["pypi.org"], null])
				expect(whileRemoving).toEqual([["pypi.org"]])
			}),
	)
})
