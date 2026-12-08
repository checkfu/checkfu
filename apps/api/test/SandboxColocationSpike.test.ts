import * as Effect from "effect/Effect"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import type { ExecResult, Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { makeSavedDisk } from "../src/Workspace/SavedDisk.ts"
import type { DiskSql } from "../src/Workspace/SavedDisk.ts"
import { makeWorkspaceMachine } from "../src/Workspace/WorkspaceMachine.ts"
import type { StoredFiles, WorkspaceMachineEvent } from "../src/Workspace/WorkspaceMachine.ts"

const makeMemoryDisk = () => {
	const db = new DatabaseSync(":memory:")
	const sql: DiskSql = {
		exec: (query, ...bindings) => db.prepare(query).all(...bindings),
		atomically: (work) => {
			db.exec("BEGIN")
			try {
				work()
				db.exec("COMMIT")
			} catch (error) {
				db.exec("ROLLBACK")
				throw error
			}
		},
	}
	return { db, disk: makeSavedDisk(sql) }
}

const makeArchiveBytes = (size: number, seed: number): Uint8Array => {
	const bytes = new Uint8Array(size)
	for (let i = 0; i < size; i += 1) {
		bytes[i] = (i * 131 + seed) & 0xff
	}
	return bytes
}

async function* chunked(bytes: Uint8Array, chunkSize: number): AsyncGenerator<Uint8Array> {
	for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
		yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize))
	}
}

const collect = async (chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> => {
	const parts: Array<Uint8Array> = []
	let total = 0
	for await (const part of chunks) {
		parts.push(part)
		total += part.byteLength
	}
	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.byteLength
	}
	return out
}

describe("Spike S1: SavedDisk checkpoint latency and warm WorkspaceMachine checkpointing", () => {
	it("round-trips 10 KiB, 1 MiB, and 8 MiB checkpoint archives atomically in SavedDisk", async () => {
		const { disk } = makeMemoryDisk()
		const sizes = [10 * 1024, 1024 * 1024, 8 * 1024 * 1024] as const

		for (const [index, size] of sizes.entries()) {
			const payload = makeArchiveBytes(size, index + 1)
			const startedAt = performance.now()
			await disk.replace({
				chunks: chunked(payload, 512 * 1024),
				compressed: true,
			})
			const writeMs = performance.now() - startedAt
			const readStartedAt = performance.now()
			const restored = disk.read()
			expect(restored).toBeDefined()
			expect(restored?.compressed).toBe(true)
			const bytes = await collect(restored!.chunks)
			const readMs = performance.now() - readStartedAt
			expect(bytes.byteLength).toBe(size)
			expect(bytes[0]).toBe(payload[0])
			expect(bytes[size - 1]).toBe(payload[size - 1])
			expect(writeMs).toBeLessThan(5000)
			expect(readMs).toBeLessThan(5000)
		}
	})

	it("checkpoints a warm SandboxMachine without stopping processes and restores after replacement", async () => {
		const { disk } = makeMemoryDisk()
		const kv = new Map<string, unknown>()
		const events: Array<WorkspaceMachineEvent> = []
		const encoder = new TextEncoder()
		const decoder = new TextDecoder()

		let incarnation = 0
		let active:
			| {
					readonly incarnation: string
					content: string
					readonly staged: Map<string, Uint8Array>
			  }
			| undefined
		let removed = 0
		let stoppedCommands = 0

		const done = (stdout = "", exitCode = 0): ExecResult => ({ exitCode, stdout, stderr: "" })
		const sandboxOf = (instance: NonNullable<typeof active>): Sandbox => {
			const alive = <A>(work: () => A): Effect.Effect<A> =>
				Effect.suspend(() =>
					active === instance
						? Effect.sync(work)
						: Effect.die(new Error("The machine is not running.")),
				)
			return {
				incarnation: instance.incarnation,
				exec: (command) =>
					alive(() => {
						if (typeof command === "string") {
							return done()
						}
						if (command[0] === "rm") {
							const target = command.at(-1) ?? ""
							for (const path of instance.staged.keys()) {
								if (path === target || path.startsWith(`${target}/`)) {
									instance.staged.delete(path)
								}
							}
							return done()
						}
						const [, , script = "", , ...args] = command
						if (script.includes("tar -x")) {
							const staging = args[0] ?? ""
							const format = args[1] ?? ""
							const parts = [...instance.staged.entries()]
								.filter(([path]) => path.startsWith(`${staging}/`))
								.toSorted(([a], [b]) => a.localeCompare(b))
								.map(([, bytes]) => decoder.decode(bytes))
							instance.content = format === "zstd" ? parts.join("") : "initial-workspace"
							return done()
						}
						if (script.includes("tar -c")) {
							if (script.includes("kill -TERM") || script.includes("STOP_COMMANDS")) {
								stoppedCommands += 1
							}
							instance.staged.set(`${args[1]}/000000`, encoder.encode(instance.content))
							return done("1\n")
						}
						// Simulate an agent writing to /workspace during a turn.
						instance.content = "edited-by-turn-1"
						return { exitCode: 0, stdout: "ok\n", stderr: "3 0" }
					}),
				readFile: (path) => alive(() => instance.staged.get(path) ?? new Uint8Array()),
				readTextFile: (path) =>
					alive(() => decoder.decode(instance.staged.get(path) ?? new Uint8Array())),
				writeFile: (path, content) =>
					alive(() => {
						instance.staged.set(
							path,
							typeof content === "string" ? encoder.encode(content) : content,
						)
					}),
			}
		}

		const stored: StoredFiles = {
			readdir: () => Promise.resolve([]),
			lstat: () =>
				Promise.resolve({
					mode: 0o755,
					size: 0,
					mtime: 0,
					isDirectory: true,
					isSymbolicLink: false,
				}),
			readlink: () => Promise.resolve(""),
			readFile: () =>
				Promise.resolve(
					new ReadableStream({
						start: (controller) => {
							controller.close()
						},
					}),
				),
		}
		const machine = makeWorkspaceMachine({
			sandboxes: {
				open: () =>
					Effect.sync(() => {
						if (active === undefined) {
							incarnation += 1
							active = {
								incarnation: String(incarnation),
								content: "",
								staged: new Map(),
							}
						}
						return sandboxOf(active)
					}),
				remove: () =>
					Effect.sync(() => {
						removed += 1
						active = undefined
					}),
			},
			key: "sess-spike-s1",
			store: {
				get: <A>(key: string) => kv.get(key) as A | undefined,
				put: (key, value) => {
					kv.set(key, value)
				},
				delete: (key) => {
					kv.delete(key)
				},
			},
			disk,
			directory: "/workspace",
			extraDirectories: ["/mnt/session/outputs"],
			stored,
			settled: async () => undefined,
			touched: () => undefined,
			onEvent: (event) => {
				events.push(event)
			},
		})

		// Turn 1 mutates the container filesystem.
		const result = await machine.command(
			["sh", "-c", "echo hi"],
			{ cwd: "/workspace", seconds: 30 },
			undefined,
		)
		expect(result.isError).toBe(false)
		expect(active?.content).toBe("edited-by-turn-1")

		// End-of-turn checkpoint saves without killing processes or removing the container.
		await machine.checkpoint()
		expect(removed).toBe(0)
		expect(stoppedCommands).toBe(0)
		expect(active?.incarnation).toBe("1")
		expect(
			events.some(
				(e) => e.event === "workspace.save.succeeded" && e.fields["mode"] === "checkpoint",
			),
		).toBe(true)

		// Simulate sudden container replacement before idle sleep; next turn restores from checkpoint.
		active = undefined
		await machine.inMachine((sandbox) => Effect.sync(() => sandbox.incarnation), undefined, {
			internal: true,
		})
		expect(active).toBeDefined()
		expect((active as { readonly incarnation: string } | undefined)?.incarnation).toBe("2")
		expect((active as { readonly content: string } | undefined)?.content).toBe("edited-by-turn-1")
		expect(events.some((e) => e.event === "workspace.machine.restored")).toBe(true)
	})
})
