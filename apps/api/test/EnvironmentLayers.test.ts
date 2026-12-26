import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as realTime } from "node:timers/promises"
import * as Effect from "effect/Effect"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import type { LayerObjects } from "../src/Workspace/EnvironmentLayers.ts"
import type { ExecResult, Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { memoryLayerObjects } from "./helpers/MemoryLayerObjects.ts"
import {
	baseFingerprint,
	layerStatus,
	layerSnapshot,
	saveLayerSnapshot,
	forgetLayerSnapshot,
	layerPrefix,
	planDigest,
	provisionFromLayer,
	layerStoreOf,
	trackLayerBuild,
	layerParts,
} from "../src/Workspace/EnvironmentLayers.ts"

const directories: Array<string> = []
afterEach(() => {
	vi.useRealTimers()
	for (const directory of directories.splice(0)) {
		rmSync(directory, { recursive: true, force: true })
	}
})

const localMachine: Sandbox = {
	incarnation: "inc-1",
	exec: (command) =>
		Effect.sync(() => {
			const [program = "bash", ...args] = typeof command === "string" ? [command] : command
			const ran = spawnSync(program, args, { encoding: "utf8" })
			return {
				exitCode: ran.status ?? 1,
				stdout: ran.stdout,
				stderr: ran.stderr,
			} satisfies ExecResult
		}),
	readFile: () => Effect.succeed(new Uint8Array()),
	readTextFile: () => Effect.succeed(""),
	writeFile: () => Effect.void,
}

describe("a machine's base image fingerprint", () => {
	it("is read once before the first setup and kept, so files a setup writes later never change it (KIR-1508)", async () => {
		const directory = mkdtempSync(join(tmpdir(), "checkfu-base-"))
		directories.push(directory)
		const record = join(directory, "var", "lib", "checkfu-base-image")

		const first = await baseFingerprint(localMachine, undefined, record)
		expect(first).toMatch(/^[0-9a-f]{64}$/u)
		expect(readFileSync(record, "utf8").trim()).toBe(first)

		const recorded = "f".repeat(64)
		writeFileSync(record, `${recorded}\n`)
		expect(await baseFingerprint(localMachine, undefined, record)).toBe(recorded)
	})
})

describe("environment build reporting", () => {
	const memoryStore = () => layerStoreOf(memoryLayerObjects().layerObjects)
	it("uses a prepared filesystem only for the published layer generation", async () => {
		const store = memoryStore()
		const plan = { script: "true" }
		const fingerprint = "a".repeat(64)
		const prefix = layerPrefix("env", await planDigest(plan), fingerprint)
		const manifest = { format: 1, generation: "v1", bytes: 10, parts: 1, seconds: 1 } as const
		await store.writeManifest(prefix, manifest)
		await store.writePart(prefix + "v1/", 0, new Uint8Array([1]))
		const calls: Array<string> = []
		const machine: Sandbox = {
			...localMachine,
			exec: () =>
				Effect.sync(() => {
					calls.push("exec")
					return { exitCode: 0, stdout: fingerprint, stderr: "" }
				}),
			snapshot: () =>
				Effect.sync(() => {
					calls.push("capture")
					return { image: "base", id: "id1" }
				}),
		}
		await saveLayerSnapshot(machine, store, "env", plan, { ok: true, manifest, fingerprint })
		expect(calls.at(-1)).toBe("capture")
		const snapshot = await layerSnapshot(store, "env", plan)
		expect(snapshot?.id).toBe("id1")
		expect(await layerSnapshot(store, "env2", plan)).toBeUndefined()
		expect(await layerSnapshot(store, "env", { script: "false" })).toBeUndefined()
		if (!snapshot) {
			throw Error("expected snapshot")
		}
		await forgetLayerSnapshot(store, "env", plan, "an older one")
		expect((await layerSnapshot(store, "env", plan))?.id).toBe("id1")
		calls.length = 0
		const outcome = await provisionFromLayer({ ...machine, restoredLayer: snapshot.layer }, plan, {
			environmentId: "env",
			store,
			now: Date.now,
			build: async () => undefined,
		})
		expect(outcome?.ok).toBe(true)
		expect(calls).toEqual([])
		await forgetLayerSnapshot(store, "env", plan, "id1")
		expect(await layerSnapshot(store, "env", plan)).toBeUndefined()
		await saveLayerSnapshot(machine, store, "env", plan, { ok: true, manifest, fingerprint })
		expect((await layerSnapshot(store, "env", plan))?.id).toBe("id1")
		await store.writeManifest(prefix, { ...manifest, generation: "v2" })
		expect(await layerSnapshot(store, "env", plan)).toBeUndefined()
	})
	it("keeps a failure's log readable when variables have short values, and hides the longer ones whole", async () => {
		const store = memoryStore()
		const plan = { script: "false" }
		const env = { CI: "1", DEBUG: "true", HOST: "database", TOKEN: "database-key-41" }
		await trackLayerBuild(store, "env", plan, env, async () => ({
			ok: false,
			step: "script",
			tail: "added 211 packages in 11s\nstrict is true\nrefused database-key-41 at database",
		}))
		expect(await layerStatus(store, "env", plan)).toMatchObject({
			log_tail: "added 211 packages in 11s\nstrict is true\nrefused [redacted] at [redacted]",
		})
	})
	it("tracks pending setup, bounds UTF-8 logs and hides environment values", async () => {
		const store = memoryStore()
		const plan = { script: "false" }
		const read = () => layerStatus(store, "env", plan)
		expect((await read()).state).toBe("never_built")
		await trackLayerBuild(store, "env", plan, { TOKEN: "private" }, async () => {
			expect((await read()).state).toBe("pending")
			return { ok: false, step: "script", tail: "😀".repeat(1200) + " private" }
		})
		const status = await read()
		if (status.state !== "failed") {
			throw new Error("Expected a failed build")
		}
		expect(status.log_tail).toBe("😀".repeat(1021) + " [redacted]")
		expect((await layerStatus(store, "env", { script: "true" })).state).toBe("never_built")
		await expect(
			trackLayerBuild(store, "env", plan, {}, () => Promise.reject(new Error("private"))),
		).rejects.toThrow("private")
		expect(await read()).toMatchObject({ state: "failed", error_code: "start" })
		expect(JSON.stringify(await read())).not.toContain("private")
	})
	it("calls a build whose builder was lost failed, so that it can be built again", async () => {
		const plan = { script: "true" }
		const builds = memoryStore()
		let finish = () => {}
		const lost = trackLayerBuild(
			builds,
			"env",
			plan,
			{},
			() =>
				new Promise((resolve) => {
					finish = () => resolve(undefined)
				}),
		)
		await vi.waitFor(async () =>
			expect((await layerStatus(builds, "env", plan)).state).toBe("pending"),
		)
		vi.useFakeTimers({ now: Date.now() + 31 * 60_000, toFake: ["Date"] })
		expect(await layerStatus(builds, "env", plan)).toMatchObject({
			state: "failed",
			error_code: "start",
		})
		finish()
		await lost
	})
	describe("a stored layer that cannot be unpacked", () => {
		const plan = { script: "true" }
		const fingerprint = "a".repeat(64)
		const GOOD = 1
		const damaged = {
			exitCode: 1,
			stdout: "",
			stderr: "Read error (39) : premature end",
		}
		const setup = async (tested: ExecResult, broken: Partial<LayerObjects> = {}) => {
			const memory = memoryLayerObjects()
			const store = layerStoreOf({ ...memory.layerObjects, ...broken })
			const prefix = layerPrefix("env", await planDigest(plan), fingerprint)
			const write = async (generation: string, byte: number) => {
				const manifest = { format: 1, generation, bytes: 1, parts: 1, seconds: 1 } as const
				await store.writePart(`${prefix}${generation}/`, 0, Uint8Array.of(byte))
				await store.writeManifest(prefix, manifest)
				return manifest
			}
			await write("old", 0)
			let builds = 0
			let running = 0
			let most = 0
			const session = () => {
				let staged = 0
				const machine: Sandbox = {
					...localMachine,
					writeFile: (_, bytes) =>
						Effect.sync(() => {
							staged = Number(bytes[0])
						}),
					exec: (command) =>
						Effect.sync(() => {
							const script = command[2] ?? ""
							if (script.includes("tar -x")) {
								return { exitCode: staged === GOOD ? 0 : 1, stdout: "", stderr: "tar failed" }
							}
							return script.includes("zstd -tq")
								? tested
								: { exitCode: 0, stdout: fingerprint, stderr: "" }
						}),
				}
				return provisionFromLayer(machine, plan, {
					environmentId: "env",
					store,
					now: Date.now,
					build: async () => {
						builds += 1
						running += 1
						most = Math.max(most, running)
						await Effect.runPromise(Effect.sleep(20))
						running -= 1
						return { ok: true, fingerprint, manifest: await write(`new-${builds}`, GOOD) }
					},
				})
			}
			return { session, memory, prefix, counts: () => ({ builds, most }) }
		}

		/** Moves the clock only to the next timer, so that work which takes real time never adds to a wait. */
		const settled = async <A>(work: Promise<A>): Promise<A> => {
			let done = false
			const end = () => {
				done = true
			}
			void work.then(end, end)
			while (!done) {
				await vi.advanceTimersToNextTimerAsync()
				await new Promise<void>((resolve) => {
					setImmediate(resolve)
				})
			}
			return work
		}
		// Test files share a worker, and what an earlier one left running may set timers here too.
		// Only the timers of the calling test go to the fake clock, so no other one can move it.
		const calledByTest = new AsyncLocalStorage<true>()
		const fakeClock = () => {
			const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout }
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
			const fake = { set: globalThis.setTimeout, clear: globalThis.clearTimeout }
			const faked = new WeakSet<NodeJS.Timeout>()
			Object.assign(globalThis, {
				setTimeout: (...asked: [run: () => void, delay?: number]) => {
					if (calledByTest.getStore() === undefined) {
						return real.set(...asked)
					}
					const timer = fake.set(...asked)
					faked.add(timer)
					return timer
				},
				clearTimeout: (timer: NodeJS.Timeout | undefined) =>
					(timer !== undefined && faked.has(timer) ? fake : real).clear(timer),
			})
			calledByTest.enterWith(true)
		}

		it("is built again once, while many sessions wait and only read", async () => {
			fakeClock()
			const { session, counts, memory } = await setup(damaged)
			const sessions = Promise.all(Array.from({ length: 20 }, session))
			expect((await settled(sessions)).every((outcome) => outcome?.ok === true)).toBe(true)
			expect(counts()).toEqual({ builds: 1, most: 1 })
			// Those who saw no claim at the same moment try once; nobody writes while waiting.
			expect(memory.conditionalWrites.length).toBeLessThanOrEqual(21)
			const before = memory.conditionalWrites.length
			expect(await settled(session())).toMatchObject({ ok: true })
			expect(memory.conditionalWrites).toHaveLength(before)
		})

		it("writes nothing while another session holds the claim, and takes over a lost one", async () => {
			fakeClock()
			const { session, counts, memory, prefix } = await setup(damaged)
			await memory.layerObjects.writeIf(`${prefix}repair`, "another session", null)
			const since = Date.now()
			expect(await settled(session())).toMatchObject({ ok: true })
			const [held, takenOver] = memory.conditionalWrites
			expect(held?.body).toBe("another session")
			expect(takenOver?.at).toBeGreaterThanOrEqual(since + 10 * 60_000)
			expect(counts().builds).toBe(1)
		})

		it("leaves a claim that another session took over", async () => {
			const memory = memoryLayerObjects()
			const store = layerStoreOf(memory.layerObjects)
			const lost = await store.claimRepair("layer/")
			memory.uploaded.set("layer/repair", new Date(Date.now() - 11 * 60_000))
			const taken = await store.claimRepair("layer/")
			expect(taken).not.toBeNull()
			await store.releaseRepair("layer/", lost ?? "")
			expect(await store.claimRepair("layer/")).toBeNull()
			await store.releaseRepair("layer/", taken ?? "")
			expect(await store.claimRepair("layer/")).not.toBeNull()
		})

		it.each([
			["claim", 0],
			["release", 0],
			["first read of a waiting session", 2],
			["read after the claim", 3],
		])("is still set up when one %s fails", async (failing, failingRead) => {
			fakeClock()
			const good = memoryLayerObjects()
			let failed = 0
			const refuse = () => {
				failed += 1
				return Promise.reject(new Error("429"))
			}
			let manifests = 0
			const { session, counts } = await setup(damaged, {
				...good.layerObjects,
				writeIf: (key, body, etag) =>
					failed === 0 && failing === (body === "" ? "release" : "claim")
						? refuse()
						: good.layerObjects.writeIf(key, body, etag),
				read: (key) => {
					manifests += key.endsWith("manifest.json") ? 1 : 0
					return failed === 0 && manifests === failingRead ? refuse() : good.layerObjects.read(key)
				},
			})
			expect(await settled(session())).toMatchObject({ ok: true })
			expect(failed).toBe(1)
			expect(counts().builds).toBe(1)
		})

		it("stops waiting after ten minutes when no claim can be written", async () => {
			const left: Array<NodeJS.Timeout> = []
			const elsewhere = setInterval(() => left.push(setTimeout(() => undefined, 10_000)), 5)
			onTestFinished(() => {
				clearInterval(elsewhere)
				left.forEach((timer) => clearTimeout(timer))
			})
			fakeClock()
			const good = memoryLayerObjects()
			let reads = 0
			const { session, counts } = await setup(damaged, {
				...good.layerObjects,
				read: async (key) => {
					reads += 1
					// The first read is slow, as on a busy machine; nobody waits for a claim yet.
					await (reads === 1 ? realTime(300) : undefined)
					return good.layerObjects.read(key)
				},
				writeIf: () => Promise.reject(new Error("claims are refused")),
			})
			const since = Date.now()
			await expect(settled(session())).rejects.toThrow("claims are refused")
			expect(Date.now() - since).toBeGreaterThanOrEqual(10 * 60_000)
			expect(Date.now() - since).toBeLessThan(11 * 60_000)
			expect(counts().builds).toBe(0)
		})

		it.each([
			["the archive is whole, as on a full disk", { exitCode: 0, stdout: "", stderr: "" }],
			["the check ran out of memory", { exitCode: 1, stdout: "", stderr: "Allocation error" }],
			["the check was killed", { exitCode: 137, stdout: "", stderr: "" }],
		])("is kept when %s", async (_, tested) => {
			const { session, counts } = await setup(tested)
			await expect(session()).rejects.toThrow("Could not unpack the environment layer")
			expect(counts().builds).toBe(0)
		})
	})
	it("continues reading the original parts during a replacement build", async () => {
		const store = memoryStore()
		const manifest = { format: 1 as const, parts: 1, seconds: 0, bytes: 1 }
		const collect = async (parts: AsyncIterable<Uint8Array>) => {
			const result: Array<Uint8Array> = []
			for await (const part of parts) {
				result.push(part)
			}
			return result
		}
		await store.writePart("cache/", 0, Uint8Array.of(1))
		await store.writePart("cache/next/", 0, Uint8Array.of(2))
		expect(await collect(layerParts(store, "cache/", manifest))).toEqual([Uint8Array.of(1)])
		expect(await collect(layerParts(store, "cache/", { ...manifest, generation: "next" }))).toEqual(
			[Uint8Array.of(2)],
		)
	})
})
