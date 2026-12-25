import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ExecResult, Sandbox } from "../src/Sandbox/Sandboxes.ts"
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
	const memoryStore = () => {
		const objects = new Map<string, Uint8Array>()
		return layerStoreOf({
			read: (key) => Promise.resolve(objects.get(key) ?? null),
			write: (key, bytes) => {
				objects.set(key, bytes)
				return Promise.resolve()
			},
			remove: (key) => {
				objects.delete(key)
				return Promise.resolve()
			},
		})
	}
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
