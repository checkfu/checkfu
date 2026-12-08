import { MEMORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import { nativeStepReceiptToken } from "@checkfu/harnesses/native-protocol"
import type { NativeStepDispatch, NativeStepRequest } from "@checkfu/harnesses/native-protocol"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { SandboxError } from "../src/Sandbox/Sandboxes.ts"
import type { ExecResult, Sandbox, Sandboxes } from "../src/Sandbox/Sandboxes.ts"
import {
	dispatchNativeStep,
	executeColocatedNativeStep,
} from "../src/Workspace/ColocatedNativeStep.ts"
import type { Archive } from "../src/Workspace/SavedDisk.ts"
import type { SessionArtifacts } from "../src/Workspace/SessionArtifacts.ts"
import type { SessionMemory } from "../src/Workspace/SessionMemory.ts"
import { makeWorkspaceMachine } from "../src/Workspace/WorkspaceMachine.ts"
import type { StoredFiles } from "../src/Workspace/WorkspaceMachine.ts"
import { WORKING_DIRECTORY } from "../src/Workspace/WorkspacePolicy.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const decodeWorkspaceSnapshot = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
)

const toBytes = (value: string | Uint8Array): Uint8Array =>
	typeof value === "string" ? encoder.encode(value) : new Uint8Array(value)

const stagedUnder = (files: Map<string, Uint8Array>, directory: string): string =>
	[...files.entries()]
		.filter(([path]) => path.startsWith(`${directory}/`))
		.toSorted(([a], [b]) => a.localeCompare(b))
		.map(([, bytes]) => decoder.decode(bytes))
		.join("")

async function* chunksOf(chunks: ReadonlyArray<Uint8Array>): AsyncGenerator<Uint8Array> {
	for (const chunk of chunks) {
		yield chunk
	}
}

interface ContainerIncarnation {
	readonly incarnation: string
	readonly files: Map<string, Uint8Array>
}

const makeMultiIncarnationPlatform = () => {
	let current: ContainerIncarnation | undefined
	let openCount = 0
	const openedIncarnations: Array<string> = []
	const removedIncarnations: Array<string> = []

	const sandboxOn = (container: ContainerIncarnation): Sandbox => {
		const alive = <A>(work: () => A): Effect.Effect<A, SandboxError> =>
			Effect.suspend(() =>
				current === container
					? Effect.try({
							try: work,
							catch: (cause) => new SandboxError({ message: String(cause) }),
						})
					: Effect.fail(new SandboxError({ message: "The machine is not running." })),
			)

		return {
			incarnation: container.incarnation,
			exec: (command): Effect.Effect<ExecResult, SandboxError> =>
				alive(() => {
					if (typeof command === "string") {
						return { exitCode: 0, stdout: "", stderr: "" }
					}
					if (command[0] === "rm") {
						const target = command.at(-1) ?? ""
						for (const path of container.files.keys()) {
							if (path === target || path.startsWith(`${target}/`)) {
								container.files.delete(path)
							}
						}
						return { exitCode: 0, stdout: "", stderr: "" }
					}
					if (command[0] === "find") {
						const root = command[2] ?? ""
						const matched = [...container.files.keys()]
							.filter((path) => path.startsWith(`${root}/`))
							.toSorted()
						const stdout = matched.length === 0 ? "" : `${matched.join("\0")}\0`
						return { exitCode: 0, stdout, stderr: "" }
					}
					const [, , script = "", , ...args] = command
					if (script.includes("tar -c")) {
						const workspaceSnapshot: Record<string, string> = {}
						for (const [path, bytes] of container.files.entries()) {
							if (path.startsWith(`${WORKING_DIRECTORY}/`)) {
								workspaceSnapshot[path] = decoder.decode(bytes)
							}
						}
						container.files.set(
							`${args[1] ?? ""}/000000`,
							encoder.encode(JSON.stringify(workspaceSnapshot)),
						)
						return { exitCode: 0, stdout: "1\n", stderr: "" }
					}
					if (script.includes("tar -x")) {
						const [staging = "", format = ""] = args
						if (format === "zstd") {
							const raw = stagedUnder(container.files, staging)
							if (raw !== "") {
								const restored = decodeWorkspaceSnapshot(raw)
								for (const [path, content] of Object.entries(restored)) {
									container.files.set(path, encoder.encode(content))
								}
							}
						}
						return { exitCode: 0, stdout: "", stderr: "" }
					}
					return { exitCode: 0, stdout: "", stderr: "" }
				}),
			readFile: (path) =>
				alive(() => {
					const found = container.files.get(path)
					if (found === undefined) {
						throw new Error(`ENOENT: ${path}`)
					}
					return found
				}),
			readTextFile: (path) =>
				alive(() => {
					const found = container.files.get(path)
					if (found === undefined) {
						throw new Error(`ENOENT: ${path}`)
					}
					return decoder.decode(found)
				}),
			writeFile: (path, content) =>
				alive(() => {
					container.files.set(path, toBytes(content))
				}),
		}
	}

	const sandboxes: Sandboxes["Service"] = {
		open: () =>
			Effect.sync(() => {
				if (current === undefined) {
					openCount += 1
					const incarnation = `inc-${openCount}`
					openedIncarnations.push(incarnation)
					current = { incarnation, files: new Map() }
				}
				return sandboxOn(current)
			}),
		remove: () =>
			Effect.sync(() => {
				if (current !== undefined) {
					removedIncarnations.push(current.incarnation)
					current = undefined
				}
			}),
	}

	return { sandboxes, openedIncarnations, removedIncarnations }
}

const makeEmptyStoredFiles = (): StoredFiles => ({
	readdir: () => Promise.resolve([]),
	lstat: () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
	readlink: () => Promise.resolve(""),
	readFile: () =>
		Promise.resolve(
			new ReadableStream({
				start: (controller) => {
					controller.close()
				},
			}),
		),
})

const makeInMemorySessionMemory = (
	initial: ReadonlyArray<{
		readonly name: string
		readonly access: "read_write" | "read_only"
		readonly files: Readonly<Record<string, string>>
	}>,
) => {
	const stores = new Map<
		string,
		{ readonly access: "read_write" | "read_only"; readonly files: Map<string, string> }
	>()
	for (const store of initial) {
		stores.set(store.name, {
			access: store.access,
			files: new Map(Object.entries(store.files)),
		})
	}

	const memory: SessionMemory = {
		mounts: () =>
			Promise.resolve([...stores.entries()].map(([name, info]) => ({ name, access: info.access }))),
		list: (name) => {
			const store = stores.get(name)
			if (store === undefined) {
				return Promise.resolve([])
			}
			return Promise.resolve(
				[...store.files.entries()].map(([path, content]) => ({
					path,
					size: encoder.encode(content).byteLength,
					updated_at: "2026-12-08T00:00:00Z",
				})),
			)
		},
		stat: (name, path) => {
			const content = stores.get(name)?.files.get(path)
			if (content === undefined) {
				return Promise.resolve(null)
			}
			return Promise.resolve({
				path,
				size: encoder.encode(content).byteLength,
				updated_at: "2026-12-08T00:00:00Z",
			})
		},
		read: (name, path) => {
			const content = stores.get(name)?.files.get(path)
			if (content === undefined) {
				return Promise.resolve(null)
			}
			return Promise.resolve({
				path,
				content,
				size: encoder.encode(content).byteLength,
				updated_at: "2026-12-08T00:00:00Z",
			})
		},
		readRange: () => Promise.resolve(null),
		write: (name, path, content) => {
			const store = stores.get(name)
			if (store === undefined) {
				return Promise.resolve({ ok: false, code: "ENOENT", message: "store not found" })
			}
			if (store.access === "read_only") {
				return Promise.resolve({ ok: false, code: "EACCES", message: "read-only store" })
			}
			store.files.set(path, content)
			return Promise.resolve({
				ok: true,
				path,
				size: encoder.encode(content).byteLength,
				updated_at: "2026-12-08T00:00:00Z",
			})
		},
		remove: (name, path) => {
			const store = stores.get(name)
			if (store === undefined || !store.files.has(path)) {
				return Promise.resolve({ ok: false, code: "ENOENT", message: "not found" })
			}
			if (store.access === "read_only") {
				return Promise.resolve({ ok: false, code: "EACCES", message: "read-only store" })
			}
			store.files.delete(path)
			return Promise.resolve({ ok: true })
		},
	}

	return { memory, stores }
}

const makeInMemoryArtifacts = (
	entries: Readonly<Record<string, Readonly<Record<string, string>>>>,
): SessionArtifacts => ({
	mounts: () => Promise.resolve(Object.keys(entries)),
	files: (mountPath) =>
		Promise.resolve(
			Object.entries(entries[mountPath] ?? {}).map(([path, content]) => ({
				path,
				size: encoder.encode(content).byteLength,
			})),
		),
	read: (mountPath, path, offset, length) => {
		const content = entries[mountPath]?.[path]
		if (content === undefined) {
			return Promise.resolve(null)
		}
		return Promise.resolve(encoder.encode(content).subarray(offset, offset + length))
	},
})

const makeStepRequest = (turn: number): NativeStepRequest => ({
	harness: "claude-code",
	nativeSession: "11111111-1111-4111-8111-111111111111",
	nativeTools: true,
	workspaceDir: WORKING_DIRECTORY,
	turn,
	model: "claude-sonnet-4-5",
	instructions: "Work in /workspace and persist findings in /mnt/memory.",
	input: `Turn ${turn}`,
	relayToken: "relay-token",
	history: [],
	tools: [],
	results: [],
})

describe("Colocated native harness execution inside WorkspaceMachine", () => {
	it("materializes mounts, executes inside the same SandboxMachine, syncs memory back, and persists across container restarts", async () => {
		const platform = makeMultiIncarnationPlatform()
		const kv = new Map<string, unknown>()
		let savedArchive:
			| { readonly chunks: ReadonlyArray<Uint8Array>; readonly compressed: boolean }
			| undefined

		const machine = makeWorkspaceMachine({
			sandboxes: platform.sandboxes,
			key: "sess_colocated",
			store: {
				get: <T>(key: string) => kv.get(key) as T | undefined,
				put: (key, value) => {
					kv.set(key, value)
				},
				delete: (key) => {
					kv.delete(key)
				},
			},
			disk: {
				read: (): Archive | undefined => {
					if (savedArchive === undefined) {
						return undefined
					}
					return {
						compressed: savedArchive.compressed,
						chunks: chunksOf(savedArchive.chunks),
					}
				},
				replace: async (archive) => {
					const chunks: Array<Uint8Array> = []
					for await (const chunk of archive.chunks) {
						chunks.push(chunk)
					}
					savedArchive = { chunks, compressed: archive.compressed }
				},
			},
			directory: WORKING_DIRECTORY,
			stored: makeEmptyStoredFiles(),
			settled: () => Promise.resolve(),
			touched: () => undefined,
		})

		const artifacts = makeInMemoryArtifacts({
			"/mnt/skills/audit": {
				"SKILL.md": "---\nname: audit\n---\nVerify files.\n",
			},
			"/mnt/session/uploads": {
				"input.txt": "upload-payload-42",
			},
			"/mnt/artifacts/report": {
				"summary.json": '{"ready":true}',
			},
		})

		const { memory, stores } = makeInMemorySessionMemory([
			{
				name: "notes",
				access: "read_write",
				files: { "seed.md": "initial-memory" },
			},
			{
				name: "rules",
				access: "read_only",
				files: { "policy.md": "immutable-policy" },
			},
		])

		// Turn 1 (Incarnation 1): read materialized mounts inside the same SandboxMachine,
		// write to /workspace and writable /mnt/memory, and attempt tampering read_only memory.
		const turn1 = await machine.inMachine((sandbox) =>
			executeColocatedNativeStep({
				sandbox,
				step: makeStepRequest(1),
				allowWebSearch: false,
				artifacts,
				memory,
				controlToken: "ctrl-token",
				runInSandbox: (activeSandbox, enforcedStep) =>
					Effect.gen(function* () {
						expect(activeSandbox.incarnation).toBe("inc-1")
						expect(enforcedStep.nativeTools).toBe(true)
						expect(enforcedStep.allowWebSearch).toBe(false)

						const upload = yield* activeSandbox.readTextFile("/mnt/session/uploads/input.txt")
						const skill = yield* activeSandbox.readTextFile(
							"/home/agent/.claude/skills/audit/SKILL.md",
						)
						const artifact = yield* activeSandbox.readTextFile("/mnt/artifacts/report/summary.json")
						const seed = yield* activeSandbox.readTextFile(`${MEMORY_MOUNT_ROOT}/notes/seed.md`)
						expect(upload).toBe("upload-payload-42")
						expect(skill).toContain("Verify files.")
						expect(artifact).toBe('{"ready":true}')
						expect(seed).toBe("initial-memory")

						yield* activeSandbox.writeFile(`${WORKING_DIRECTORY}/work.txt`, `seen:${upload}`)
						yield* activeSandbox.writeFile(
							`${MEMORY_MOUNT_ROOT}/notes/persisted.md`,
							`saved:${seed}`,
						)
						yield* activeSandbox.writeFile(`${MEMORY_MOUNT_ROOT}/rules/policy.md`, "tampered")
						return { type: "reply", text: "turn-1-done" }
					}),
			}),
		)

		expect(turn1.result).toEqual({ type: "reply", text: "turn-1-done" })
		expect(turn1.memorySync.written).toEqual(["notes/persisted.md"])
		expect(turn1.memorySync.skippedReadOnly).toEqual(["rules"])
		expect(stores.get("notes")?.files.get("persisted.md")).toBe("saved:initial-memory")
		expect(stores.get("rules")?.files.get("policy.md")).toBe("immutable-policy")

		// Checkpoint & sleep destroys incarnation 1 completely (simulating container restart).
		await machine.checkpoint()
		const slept = await machine.sleep()
		expect(slept).toBe(true)
		expect(platform.removedIncarnations).toEqual(["inc-1"])

		// Turn 2 (Incarnation 2): fresh container starts, restores /workspace from SavedDisk,
		// re-materializes persisted memory from SessionMemory, and verifies both survived restart.
		const turn2 = await machine.inMachine((sandbox) =>
			executeColocatedNativeStep({
				sandbox,
				step: makeStepRequest(2),
				allowWebSearch: true,
				artifacts,
				memory,
				controlToken: "ctrl-token",
				runInSandbox: (activeSandbox, enforcedStep) =>
					Effect.gen(function* () {
						expect(activeSandbox.incarnation).toBe("inc-2")
						expect(enforcedStep.allowWebSearch).toBe(true)

						const restoredWork = yield* activeSandbox.readTextFile(`${WORKING_DIRECTORY}/work.txt`)
						const persistedNote = yield* activeSandbox.readTextFile(
							`${MEMORY_MOUNT_ROOT}/notes/persisted.md`,
						)
						const policy = yield* activeSandbox.readTextFile(`${MEMORY_MOUNT_ROOT}/rules/policy.md`)
						expect(restoredWork).toBe("seen:upload-payload-42")
						expect(persistedNote).toBe("saved:initial-memory")
						expect(policy).toBe("immutable-policy")
						return { type: "reply", text: "turn-2-verified" }
					}),
			}),
		)

		expect(platform.openedIncarnations).toEqual(["inc-1", "inc-2"])
		expect(turn2.result).toEqual({ type: "reply", text: "turn-2-verified" })
		expect(turn2.memorySync.written).toEqual([])
		expect(turn2.memorySync.unchanged).toBe(2)
	})

	it("routes native steps to colocated SessionWorkspace only when native harnesses and nativeTools are enabled", async () => {
		const colocatedCalls: Array<NativeStepDispatch> = []
		const legacyCalls: Array<NativeStepDispatch> = []
		const withReceipt: NativeStepDispatch = {
			...makeStepRequest(1),
			[nativeStepReceiptToken]: "receipt-abc",
		}

		const routedColocated = await dispatchNativeStep({
			g2NativeHarnesses: true,
			step: withReceipt,
			runColocated: (step) => {
				colocatedCalls.push(step)
				return Promise.resolve({ type: "reply", text: "colocated" })
			},
			runLegacy: (step) => {
				legacyCalls.push(step)
				return Promise.resolve({ type: "reply", text: "legacy" })
			},
		})
		expect(routedColocated).toEqual({ type: "reply", text: "colocated" })
		expect(colocatedCalls).toHaveLength(1)
		expect(colocatedCalls[0]?.[nativeStepReceiptToken]).toBe("receipt-abc")
		expect(legacyCalls).toHaveLength(0)

		const routedLegacyFlagOff = await dispatchNativeStep({
			g2NativeHarnesses: false,
			step: withReceipt,
			runColocated: (step) => {
				colocatedCalls.push(step)
				return Promise.resolve({ type: "reply", text: "colocated" })
			},
			runLegacy: (step) => {
				legacyCalls.push(step)
				return Promise.resolve({ type: "reply", text: "legacy" })
			},
		})
		expect(routedLegacyFlagOff).toEqual({ type: "reply", text: "legacy" })
		expect(colocatedCalls).toHaveLength(1)
		expect(legacyCalls).toHaveLength(1)
	})
})
