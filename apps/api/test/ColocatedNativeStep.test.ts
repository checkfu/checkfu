import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer as createHttpServer } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MEMORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import {
	NATIVE_ANTIGRAVITY_LAZY_HEADER,
	NATIVE_STEP_PROTOCOL,
	NATIVE_STEP_RECEIPT_HEADER,
} from "@checkfu/harnesses/native-protocol"
import type { NativeStepRequest } from "@checkfu/harnesses/native-protocol"
import { conversationName } from "@checkfu/harnesses/session-protocol"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Logger from "effect/Logger"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { SandboxError } from "../src/Sandbox/Sandboxes.ts"
import type { ExecResult, Sandbox, Sandboxes } from "../src/Sandbox/Sandboxes.ts"
import {
	abortColocatedNativeStepInsideSandbox,
	executeColocatedNativeStep,
	reattachColocatedNativeStep,
} from "../src/Workspace/ColocatedNativeStep.ts"
import { materializeSandboxMounts } from "../src/Workspace/MountMaterializer.ts"
import { makeTurnFence } from "../src/Workspace/WorkspaceFence.ts"
import type { FencedTurn } from "../src/Workspace/WorkspaceFence.ts"
import { HARNESS_HOME_DIR, NATIVE_HARNESS_STATE_DIR } from "../src/Workspace/G2Bootstrap.ts"
import { NATIVE_RELAY_ORIGIN, createWorkspaceFetch } from "../src/Workspace/MachineEgress.ts"
import type { Archive } from "../src/Workspace/RepoWorkspaceDisk.ts"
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

const allocateLoopbackPort = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const probe = createServer()
		probe.once("error", reject)
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address()
			const port = typeof address === "object" && address !== null ? address.port : 0
			probe.close((error) => {
				if (error !== undefined && error !== null) {
					reject(error)
					return
				}
				resolve(port)
			})
		})
	})

const runNodeProcess = (
	args: ReadonlyArray<string>,
	env: Readonly<Record<string, string>>,
): Promise<ExecResult> =>
	new Promise((resolve) => {
		execFile(
			process.execPath,
			[...args],
			{ env: { ...process.env, ...env } },
			(error, stdout, stderr) => {
				const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : 1
				resolve({ exitCode, stdout, stderr })
			},
		)
	})

const UPDATED_AT = 1_700_000_000_000
const sha256Of = (content: string): string =>
	createHash("sha256").update(content, "utf8").digest("hex")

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
						const roots = [args[0] ?? WORKING_DIRECTORY, ...args.slice(3)].filter(
							(root) => root.length > 0,
						)
						const workspaceSnapshot: Record<string, string> = {}
						for (const [path, bytes] of container.files.entries()) {
							if (roots.some((root) => path.startsWith(`${root}/`))) {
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

const canonicalPath = (path: string): string => (path.startsWith("/") ? path : `/${path}`)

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
			files: new Map(
				Object.entries(store.files).map(([path, content]) => [canonicalPath(path), content]),
			),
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
					updated_at: UPDATED_AT,
				})),
			)
		},
		stat: (name, path) => {
			const content = stores.get(name)?.files.get(path)
			if (content === undefined) {
				return Promise.resolve(null)
			}
			return Promise.resolve({
				size: encoder.encode(content).byteLength,
				updated_at: UPDATED_AT,
			})
		},
		read: (name, path) => {
			const content = stores.get(name)?.files.get(path)
			if (content === undefined) {
				return Promise.resolve(null)
			}
			return Promise.resolve({
				content,
				content_sha256: sha256Of(content),
				updated_at: UPDATED_AT,
			})
		},
		readRange: () => Promise.resolve(null),
		write: (name, path, content, exclusive) => {
			const store = stores.get(name)
			if (store === undefined) {
				return Promise.resolve({ ok: false, code: "ENOENT", message: "store not found" })
			}
			if (store.access === "read_only") {
				return Promise.resolve({ ok: false, code: "EROFS", message: "read-only store" })
			}
			if (exclusive && store.files.has(path)) {
				return Promise.resolve({ ok: false, code: "EEXIST", message: `${path} already exists.` })
			}
			store.files.set(path, content)
			return Promise.resolve({
				ok: true,
				content_sha256: sha256Of(content),
				receipt: null,
			})
		},
		replace: (name, path, content, expected) => {
			const store = stores.get(name)
			if (store === undefined) {
				return Promise.resolve({ ok: false, code: "ENOENT", message: "store not found" })
			}
			if (store.access === "read_only") {
				return Promise.resolve({ ok: false, code: "EROFS", message: "read-only store" })
			}
			const existing = store.files.get(path)
			if (existing === undefined || sha256Of(existing) !== expected) {
				return Promise.resolve({
					ok: false,
					code: "EEXIST",
					message: `${path} changed concurrently before write-back.`,
				})
			}
			store.files.set(path, content)
			return Promise.resolve({
				ok: true,
				content_sha256: sha256Of(content),
				receipt: null,
			})
		},
		remove: (name, path, expected) => {
			const store = stores.get(name)
			if (store === undefined || !store.files.has(path)) {
				return Promise.resolve({ ok: false, code: "ENOENT", message: "not found" })
			}
			if (store.access === "read_only") {
				return Promise.resolve({ ok: false, code: "EROFS", message: "read-only store" })
			}
			const existing = store.files.get(path) ?? ""
			if (expected !== null && sha256Of(existing) !== expected) {
				return Promise.resolve({
					ok: false,
					code: "EEXIST",
					message: `${path} changed concurrently before delete.`,
				})
			}
			store.files.delete(path)
			return Promise.resolve({ ok: true, content_sha256: sha256Of(existing), receipt: null })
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
			extraDirectories: [NATIVE_HARNESS_STATE_DIR],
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
							`${HARNESS_HOME_DIR}/.claude/skills/audit/SKILL.md`,
						)
						const artifact = yield* activeSandbox.readTextFile("/mnt/artifacts/report/summary.json")
						const seed = yield* activeSandbox.readTextFile(`${MEMORY_MOUNT_ROOT}/notes/seed.md`)
						expect(upload).toBe("upload-payload-42")
						expect(skill).toContain("Verify files.")
						expect(artifact).toBe('{"ready":true}')
						expect(seed).toBe("initial-memory")

						yield* activeSandbox.writeFile(`${WORKING_DIRECTORY}/work.txt`, `seen:${upload}`)
						yield* activeSandbox.writeFile(
							`${NATIVE_HARNESS_STATE_DIR}/codex/thread.json`,
							'{"threadId":"thr_persisted_1"}',
						)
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
		expect(stores.get("notes")?.files.get("/persisted.md")).toBe("saved:initial-memory")
		expect(stores.get("rules")?.files.get("/policy.md")).toBe("immutable-policy")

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
						const restoredState = yield* activeSandbox.readTextFile(
							`${NATIVE_HARNESS_STATE_DIR}/codex/thread.json`,
						)
						const persistedNote = yield* activeSandbox.readTextFile(
							`${MEMORY_MOUNT_ROOT}/notes/persisted.md`,
						)
						const policy = yield* activeSandbox.readTextFile(`${MEMORY_MOUNT_ROOT}/rules/policy.md`)
						expect(restoredWork).toBe("seen:upload-payload-42")
						expect(restoredState).toBe('{"threadId":"thr_persisted_1"}')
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

	it("preserves repliesOnly nativeTools=undefined and routes switched-harness relays to active conversation", async () => {
		const platform = makeMultiIncarnationPlatform()
		const artifacts = makeInMemoryArtifacts({})
		const { memory } = makeInMemorySessionMemory([])
		let observedStep: NativeStepRequest | undefined
		const sandbox = await Effect.runPromise(platform.sandboxes.open("sess_replies_only"))
		const { nativeTools: _omit, ...repliesOnlyStep } = makeStepRequest(1)
		await Effect.runPromise(
			executeColocatedNativeStep({
				sandbox,
				step: repliesOnlyStep,
				allowWebSearch: true,
				artifacts,
				memory,
				controlToken: "ctrl-token",
				runInSandbox: (_active, step) => {
					observedStep = step
					return Effect.succeed({ type: "reply", text: "plain-reply" })
				},
			}),
		)
		expect(observedStep?.nativeTools).toBeUndefined()
		expect(observedStep?.allowWebSearch).toBeUndefined()

		const relayed: Array<string> = []
		let activeConversation = "ses_123"
		const workspaceFetch = createWorkspaceFetch({
			sessionId: "ses_123",
			defaultConversation: () => activeConversation,
			egress: () => Promise.resolve(new Response("egress")),
			relay: (conversation) => {
				relayed.push(conversation)
				return Promise.resolve(new Response(conversation))
			},
		})
		const gen2 = conversationName("ses_123", 2)
		activeConversation = gen2
		const switched = await workspaceFetch(new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`))
		expect(switched.status).toBe(200)
		expect(await switched.text()).toBe(gen2)
		expect(relayed).toEqual([gen2])

		// A cross-session conversation value must never route outside this session.
		activeConversation = conversationName("ses_other", 2)
		const isolated = await workspaceFetch(new Request(`${NATIVE_RELAY_ORIGIN}/v1/messages`))
		expect(isolated.status).toBe(200)
		expect(await isolated.text()).toBe("ses_123")
		expect(relayed).toEqual([gen2, "ses_123"])
	})

	it("enforces baseline-hash CAS across normal and racing create, replace, and delete memory write-backs", async () => {
		const artifacts = makeInMemoryArtifacts({})
		const runCase = (
			initial: Readonly<Record<string, string>>,
			stepBody: (
				sandbox: Sandbox,
				stores: ReturnType<typeof makeInMemorySessionMemory>["stores"],
			) => Effect.Effect<void, SandboxError>,
		) => {
			const platform = makeMultiIncarnationPlatform()
			const { memory, stores } = makeInMemorySessionMemory([
				{ name: "shared", access: "read_write", files: initial },
			])
			return Effect.runPromise(
				Effect.gen(function* () {
					const sandbox = yield* platform.sandboxes.open("sess_cas")
					const outcome = yield* Effect.exit(
						executeColocatedNativeStep({
							sandbox,
							step: makeStepRequest(1),
							allowWebSearch: false,
							artifacts,
							memory,
							controlToken: "ctrl-token",
							runInSandbox: (activeSandbox) =>
								Effect.as(stepBody(activeSandbox, stores), {
									type: "reply" as const,
									text: "done",
								}),
						}),
					)
					return { outcome, files: stores.get("shared")?.files }
				}),
			)
		}

		// 1. Normal create
		const normalCreate = await runCase({}, (sandbox) =>
			sandbox.writeFile(`${MEMORY_MOUNT_ROOT}/shared/fresh.md`, "created-by-session-a"),
		)
		expect(Exit.isSuccess(normalCreate.outcome)).toBe(true)
		expect(normalCreate.files?.get("/fresh.md")).toBe("created-by-session-a")

		// 2. Normal replace
		const normalReplace = await runCase({ "doc.md": "v1" }, (sandbox) =>
			sandbox.writeFile(`${MEMORY_MOUNT_ROOT}/shared/doc.md`, "v2-by-session-a"),
		)
		expect(Exit.isSuccess(normalReplace.outcome)).toBe(true)
		expect(normalReplace.files?.get("/doc.md")).toBe("v2-by-session-a")

		// 3. Normal delete
		const normalDelete = await runCase({ "old.md": "bye" }, (sandbox) =>
			Effect.asVoid(sandbox.exec(["rm", "-f", "--", `${MEMORY_MOUNT_ROOT}/shared/old.md`])),
		)
		expect(Exit.isSuccess(normalDelete.outcome)).toBe(true)
		expect(normalDelete.files?.has("/old.md")).toBe(false)

		// 4. Racing create: another session creates fresh.md before write-back
		const racingCreate = await runCase({}, (sandbox, stores) =>
			Effect.gen(function* () {
				stores.get("shared")?.files.set("/fresh.md", "created-by-session-b")
				yield* sandbox.writeFile(`${MEMORY_MOUNT_ROOT}/shared/fresh.md`, "stale-create-from-a")
			}),
		)
		expect(Exit.isFailure(racingCreate.outcome)).toBe(true)
		expect(racingCreate.files?.get("/fresh.md")).toBe("created-by-session-b")

		// 5. Racing replace: another session edits doc.md after snapshot
		const racingReplace = await runCase({ "doc.md": "v1" }, (sandbox, stores) =>
			Effect.gen(function* () {
				stores.get("shared")?.files.set("/doc.md", "v2-by-session-b")
				yield* sandbox.writeFile(`${MEMORY_MOUNT_ROOT}/shared/doc.md`, "stale-edit-from-a")
			}),
		)
		expect(Exit.isFailure(racingReplace.outcome)).toBe(true)
		expect(racingReplace.files?.get("/doc.md")).toBe("v2-by-session-b")

		// 6. Racing delete: another session edits doc.md after snapshot before this session deletes it
		const racingDelete = await runCase({ "doc.md": "v1" }, (sandbox, stores) =>
			Effect.gen(function* () {
				stores.get("shared")?.files.set("/doc.md", "v2-by-session-b")
				yield* sandbox.exec(["rm", "-f", "--", `${MEMORY_MOUNT_ROOT}/shared/doc.md`])
			}),
		)
		expect(Exit.isFailure(racingDelete.outcome)).toBe(true)
		expect(racingDelete.files?.get("/doc.md")).toBe("v2-by-session-b")
	})

	it("bootstraps the loopback runner via env token, forwards receipts, and reuses the running listener", async () => {
		const scratch = await mkdtemp(join(tmpdir(), "checkfu-colocated-bridge-"))
		const port = await allocateLoopbackPort()
		const pidFile = join(scratch, "runner.pid")
		const bootCountFile = join(scratch, "boots.txt")
		const runnerEntry = join(scratch, "mock-runner.cjs")
		const controlToken = "colocated-secret-token"
		const receiptToken = "22222222-2222-4222-8222-222222222222"

		await writeFile(
			runnerEntry,
			[
				'const fs = require("node:fs");',
				'const http = require("node:http");',
				`const port = ${port};`,
				`const pidFile = ${JSON.stringify(pidFile)};`,
				`const bootCountFile = ${JSON.stringify(bootCountFile)};`,
				`const receiptHeader = ${JSON.stringify(NATIVE_STEP_RECEIPT_HEADER)};`,
				`const lazyHeader = ${JSON.stringify(NATIVE_ANTIGRAVITY_LAZY_HEADER)};`,
				`const protocol = ${NATIVE_STEP_PROTOCOL};`,
				'const expected = "Bearer " + (process.env.CHECKFU_NATIVE_CONTROL_TOKEN || "");',
				'fs.writeFileSync(pidFile, String(process.pid), "utf8");',
				String.raw`fs.appendFileSync(bootCountFile, "boot\n", "utf8");`,
				"const server = http.createServer((req, res) => {",
				'  if (req.headers.authorization !== expected) { res.writeHead(401); res.end("unauthorized"); return; }',
				'  if (req.method === "GET" && req.url === "/capabilities") {',
				'    res.writeHead(200, { "content-type": "application/json" });',
				"    res.end(JSON.stringify({ protocol: [protocol, protocol], features: [] }));",
				"    return;",
				"  }",
				'  if (req.method === "POST" && req.url === "/step") {',
				"    const chunks = [];",
				"    req.on('data', (c) => chunks.push(c));",
				"    req.on('end', () => {",
				'      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));',
				"      const receipt = req.headers[receiptHeader] || 'none';",
				"      const lazy = req.headers[lazyHeader] || '0';",
				"      const envSummary = JSON.stringify(body.env || null);",
				'      res.writeHead(200, { "content-type": "application/json" });',
				"      res.end(JSON.stringify({ protocol, type: 'reply', text: `turn=${body.turn}:web=${body.allowWebSearch}:receipt=${receipt}:lazy=${lazy}:env=${envSummary}` }));",
				"    });",
				"    return;",
				"  }",
				"  res.writeHead(404); res.end();",
				"});",
				'server.listen(port, "127.0.0.1");',
			].join("\n"),
			"utf8",
		)

		const nodeCalls: Array<{
			readonly argv: ReadonlyArray<string>
			readonly user: string | undefined
			readonly env: Readonly<Record<string, string>> | undefined
		}> = []
		const sandboxFiles = new Map<string, Uint8Array>()
		const realBridgeSandbox: Sandbox = {
			incarnation: "inc-bridge",
			exec: (command, execOptions) =>
				Effect.tryPromise({
					try: async () => {
						const argv = typeof command === "string" ? ["sh", "-c", command] : [...command]
						if (argv[0] === "node") {
							nodeCalls.push({ argv, user: execOptions?.user, env: execOptions?.env })
							return await runNodeProcess(argv.slice(1), execOptions?.env ?? {})
						}
						if (argv[0] === "rm") {
							const target = argv.at(-1) ?? ""
							sandboxFiles.delete(target)
							await rm(target, { force: true }).catch(() => undefined)
							return { exitCode: 0, stdout: "", stderr: "" }
						}
						if (argv[0] === "find") {
							return { exitCode: 0, stdout: "", stderr: "" }
						}
						return { exitCode: 0, stdout: "", stderr: "" }
					},
					catch: (cause) => new SandboxError({ message: String(cause) }),
				}),
			readFile: (path) =>
				Effect.tryPromise({
					try: async () => sandboxFiles.get(path) ?? new Uint8Array(await readFile(path)),
					catch: (cause) => new SandboxError({ message: String(cause) }),
				}),
			readTextFile: (path) =>
				Effect.tryPromise({
					try: async () => {
						const buffered = sandboxFiles.get(path)
						return buffered === undefined ? await readFile(path, "utf8") : decoder.decode(buffered)
					},
					catch: (cause) => new SandboxError({ message: String(cause) }),
				}),
			writeFile: (path, content) =>
				Effect.tryPromise({
					try: async () => {
						sandboxFiles.set(path, toBytes(content))
						if (path.startsWith(scratch)) {
							await writeFile(path, content)
						}
					},
					catch: (cause) => new SandboxError({ message: String(cause) }),
				}),
		}

		const emptyArtifacts = makeInMemoryArtifacts({})
		const { memory } = makeInMemorySessionMemory([])

		try {
			const first = await Effect.runPromise(
				executeColocatedNativeStep({
					sandbox: realBridgeSandbox,
					step: makeStepRequest(1),
					allowWebSearch: false,
					artifacts: emptyArtifacts,
					memory,
					controlToken,
					receiptToken,
					env: { MY_VAULT_KEY: "placeholder-1", REVOKED_KEY: "drop-on-turn-2" },
					runnerPort: port,
					runnerEntry,
					requestDir: scratch,
				}),
			)
			expect(first.result).toEqual({
				type: "reply",
				text: `turn=1:web=false:receipt=${receiptToken}:lazy=0:env=${JSON.stringify({
					GIT_AUTHOR_NAME: "Checkfu",
					GIT_AUTHOR_EMAIL: "agent@checkfu.com",
					GIT_COMMITTER_NAME: "Checkfu",
					GIT_COMMITTER_EMAIL: "agent@checkfu.com",
					MY_VAULT_KEY: "placeholder-1",
					REVOKED_KEY: "drop-on-turn-2",
				})}`,
			})
			expect(nodeCalls[0]?.user).toBe("harness")
			expect(nodeCalls[0]?.env?.["HOME"]).toBe(HARNESS_HOME_DIR)
			expect(nodeCalls[0]?.env?.["CHECKFU_NATIVE_STATE_DIR"]).toBe(NATIVE_HARNESS_STATE_DIR)
			expect(nodeCalls[0]?.env?.["CHECKFU_NATIVE_CONTROL_TOKEN"]).toBe(controlToken)
			expect(nodeCalls[0]?.env?.["MY_VAULT_KEY"]).toBeUndefined()
			expect(nodeCalls[0]?.env?.["REVOKED_KEY"]).toBeUndefined()
			expect(nodeCalls[0]?.env?.["CHECKFU_NATIVE_FORWARD_ENV"]).toBeUndefined()
			expect(nodeCalls[0]?.argv.join(" ")).not.toContain(controlToken)

			// Second step reuses the already-running server and reflects updated, added, and revoked env.
			const second = await Effect.runPromise(
				executeColocatedNativeStep({
					sandbox: realBridgeSandbox,
					step: makeStepRequest(2),
					allowWebSearch: true,
					artifacts: emptyArtifacts,
					memory,
					controlToken,
					env: { MY_VAULT_KEY: "placeholder-2", ADDED_KEY: "fresh-on-turn-2" },
					runnerPort: port,
					runnerEntry,
					requestDir: scratch,
				}),
			)
			expect(second.result).toEqual({
				type: "reply",
				text: `turn=2:web=true:receipt=none:lazy=0:env=${JSON.stringify({
					GIT_AUTHOR_NAME: "Checkfu",
					GIT_AUTHOR_EMAIL: "agent@checkfu.com",
					GIT_COMMITTER_NAME: "Checkfu",
					GIT_COMMITTER_EMAIL: "agent@checkfu.com",
					MY_VAULT_KEY: "placeholder-2",
					ADDED_KEY: "fresh-on-turn-2",
				})}`,
			})

			// Third step on the same warm server sees full revocation when workspace env is emptied.
			const third = await Effect.runPromise(
				executeColocatedNativeStep({
					sandbox: realBridgeSandbox,
					step: makeStepRequest(3),
					allowWebSearch: true,
					artifacts: emptyArtifacts,
					memory,
					controlToken,
					env: {},
					runnerPort: port,
					runnerEntry,
					requestDir: scratch,
				}),
			)
			expect(third.result).toEqual({
				type: "reply",
				text: `turn=3:web=true:receipt=none:lazy=0:env=${JSON.stringify({
					GIT_AUTHOR_NAME: "Checkfu",
					GIT_AUTHOR_EMAIL: "agent@checkfu.com",
					GIT_COMMITTER_NAME: "Checkfu",
					GIT_COMMITTER_EMAIL: "agent@checkfu.com",
				})}`,
			})
			const boots = (await readFile(bootCountFile, "utf8")).trim().split("\n")
			expect(boots).toHaveLength(1)

			// Missing runner entrypoint on an unused port fails with an actionable SandboxError.
			const unusedPort = await allocateLoopbackPort()
			await expect(
				Effect.runPromise(
					executeColocatedNativeStep({
						sandbox: realBridgeSandbox,
						step: makeStepRequest(4),
						allowWebSearch: false,
						artifacts: emptyArtifacts,
						memory,
						controlToken,
						runnerPort: unusedPort,
						runnerEntry: join(scratch, "does-not-exist.ts"),
						requestDir: scratch,
					}),
				),
			).rejects.toThrow(/is not installed in this sandbox image/)
		} finally {
			const pidText = await readFile(pidFile, "utf8").catch(() => "")
			const pid = Number.parseInt(pidText.trim(), 10)
			if (!Number.isNaN(pid) && pid > 0) {
				try {
					process.kill(pid, "SIGTERM")
				} catch {
					// Already exited
				}
			}
			await rm(scratch, { recursive: true, force: true })
		}
	})

	it("continues colocated native steps after container replacement without throwing a replacement notice", async () => {
		const platform = makeMultiIncarnationPlatform()
		const store = new Map<string, unknown>()
		let savedArchive: Archive | undefined
		const openMachine = () =>
			makeWorkspaceMachine({
				sandboxes: platform.sandboxes,
				key: "sess_replace_native",
				store: {
					get: <A>(key: string) => store.get(key) as A | undefined,
					put: (key, value) => {
						store.set(key, structuredClone(value))
					},
					delete: (key) => {
						store.delete(key)
					},
				},
				disk: {
					read: () => savedArchive,
					replace: async (archive) => {
						const chunks: Array<Uint8Array> = []
						for await (const chunk of archive.chunks) {
							chunks.push(chunk)
						}
						savedArchive = { chunks: chunksOf(chunks), compressed: archive.compressed }
					},
				},
				directory: WORKING_DIRECTORY,
				extraDirectories: [NATIVE_HARNESS_STATE_DIR],
				stored: makeEmptyStoredFiles(),
				settled: async () => {},
				touched: () => {},
			})

		const firstMachine = openMachine()
		const firstIncarnation = await firstMachine.inMachine(
			(sandbox) => Effect.succeed(sandbox.incarnation),
			undefined,
			{ internal: true },
		)
		expect(firstIncarnation).toBe("inc-1")

		// Simulate an ungraceful Worker restart + container replacement: container is gone while
		// durable storage still records inc-1, so the next attach transitions with notice: true.
		await Effect.runPromise(platform.sandboxes.remove("sess_replace_native"))
		const restartedMachine = openMachine()

		// A colocated native step runs setUp before entering inMachine with { internal: true }
		// so neither trips the user-facing REPLACEMENT_NOTICE error nor deadlocks with checkpoint().
		await restartedMachine.setUp()
		const secondIncarnation = await restartedMachine.inMachine(
			(sandbox) => Effect.succeed(sandbox.incarnation),
			undefined,
			{ internal: true },
		)
		expect(secondIncarnation).toBe("inc-2")

		// Concurrent checkpoint() while a colocated step runs must settle cleanly without deadlocking.
		let releaseStep!: () => void
		let enteredStep!: () => void
		const stepEntered = new Promise<void>((resolve) => {
			enteredStep = resolve
		})
		const stepGate = new Promise<void>((resolve) => {
			releaseStep = resolve
		})
		const stepPromise = (async () => {
			await restartedMachine.setUp()
			return restartedMachine.inMachine(
				(sandbox) =>
					Effect.promise(async () => {
						enteredStep()
						await stepGate
						return sandbox.incarnation
					}),
				undefined,
				{ internal: true },
			)
		})()
		await stepEntered
		const checkpointPromise = restartedMachine.checkpoint()
		releaseStep()
		expect(await stepPromise).toBe("inc-2")
		await checkpointPromise

		// Verify the replacement notice was genuinely armed (a non-internal call still surfaces it).
		await expect(
			restartedMachine.inMachine((sandbox) => Effect.succeed(sandbox.incarnation)),
		).rejects.toThrow(/machine was replaced/)
	})

	it("keeps arbitrary runner stderr secrets out of logs and SandboxError on startup and step failure", async () => {
		const scratch = await mkdtemp(join(tmpdir(), "checkfu-colocated-redaction-"))
		const crashingEntry = join(scratch, "crashing-runner.cjs")
		const failingEntry = join(scratch, "failing-runner.cjs")
		const pidFile = join(scratch, "failing.pid")
		const controlToken = "colocated-control-sentinel"
		const sentinels = [
			"Basic c2VjcmV0OnBhc3M=",
			"x-api-key: sk-nonbearer-sentinel-999",
			"private-user-workspace-content-777",
		]
		await writeFile(
			crashingEntry,
			`process.stderr.write(${JSON.stringify(sentinels.join(" | "))}); process.exit(1);\n`,
			"utf8",
		)
		const failingPort = await allocateLoopbackPort()
		await writeFile(
			failingEntry,
			[
				'const fs = require("node:fs");',
				'const http = require("node:http");',
				`const port = ${failingPort};`,
				`const pidFile = ${JSON.stringify(pidFile)};`,
				`const secret = ${JSON.stringify(sentinels.join(" | "))};`,
				`const protocol = ${NATIVE_STEP_PROTOCOL};`,
				'fs.writeFileSync(pidFile, String(process.pid), "utf8");',
				"const server = http.createServer((req, res) => {",
				'  if (req.method === "GET" && req.url === "/capabilities") {',
				'    res.writeHead(200, { "content-type": "application/json" });',
				"    res.end(JSON.stringify({ protocol: [protocol, protocol], features: [] }));",
				"    return;",
				"  }",
				'  if (req.method === "POST" && req.url === "/step") {',
				String.raw`    process.stderr.write(secret + '\n');`,
				'    res.writeHead(500, { "x-checkfu-native-failure": "engine_failure" });',
				"    res.end();",
				"    return;",
				"  }",
				"  res.writeHead(404); res.end();",
				"});",
				'server.listen(port, "127.0.0.1");',
			].join("\n"),
			"utf8",
		)

		const sandboxFiles = new Map<string, Uint8Array>()
		const bridgeSandbox: Sandbox = {
			incarnation: "inc-redaction",
			exec: (command, execOptions) =>
				Effect.tryPromise({
					try: async () => {
						const argv = typeof command === "string" ? ["sh", "-c", command] : [...command]
						if (argv[0] === "node") {
							return await runNodeProcess(argv.slice(1), execOptions?.env ?? {})
						}
						if (argv[0] === "rm") {
							const target = argv.at(-1) ?? ""
							sandboxFiles.delete(target)
							await rm(target, { force: true }).catch(() => undefined)
							return { exitCode: 0, stdout: "", stderr: "" }
						}
						return { exitCode: 0, stdout: "", stderr: "" }
					},
					catch: (cause) => new SandboxError({ message: String(cause) }),
				}),
			readFile: (path) =>
				Effect.tryPromise({
					try: async () => sandboxFiles.get(path) ?? new Uint8Array(await readFile(path)),
					catch: (cause) => new SandboxError({ message: String(cause) }),
				}),
			readTextFile: (path) =>
				Effect.tryPromise({
					try: async () => {
						const buffered = sandboxFiles.get(path)
						return buffered === undefined ? await readFile(path, "utf8") : decoder.decode(buffered)
					},
					catch: (cause) => new SandboxError({ message: String(cause) }),
				}),
			writeFile: (path, content) =>
				Effect.tryPromise({
					try: async () => {
						sandboxFiles.set(path, toBytes(content))
						if (path.startsWith(scratch)) {
							await writeFile(path, content)
						}
					},
					catch: (cause) => new SandboxError({ message: String(cause) }),
				}),
		}

		const logged: Array<string> = []
		const captureLogger = Logger.make(({ message }) => {
			logged.push(JSON.stringify(message))
		})
		const emptyArtifacts = makeInMemoryArtifacts({})
		const { memory } = makeInMemorySessionMemory([])

		try {
			const crashPort = await allocateLoopbackPort()
			const crashExit = await Effect.runPromiseExit(
				executeColocatedNativeStep({
					sandbox: bridgeSandbox,
					step: makeStepRequest(1),
					allowWebSearch: false,
					artifacts: emptyArtifacts,
					memory,
					controlToken,
					runnerPort: crashPort,
					runnerEntry: crashingEntry,
					requestDir: scratch,
				}).pipe(Effect.provide(Logger.layer([captureLogger]))),
			)
			expect(Exit.isFailure(crashExit)).toBe(true)
			const crashText = `${String(crashExit)} ${logged.join(" ")}`
			expect(crashText).toContain("capabilities status 0")
			for (const sentinel of sentinels) {
				expect(crashText).not.toContain(sentinel)
			}

			const stepExit = await Effect.runPromiseExit(
				executeColocatedNativeStep({
					sandbox: bridgeSandbox,
					step: makeStepRequest(2),
					allowWebSearch: false,
					artifacts: emptyArtifacts,
					memory,
					controlToken,
					runnerPort: failingPort,
					runnerEntry: failingEntry,
					requestDir: scratch,
				}).pipe(Effect.provide(Logger.layer([captureLogger]))),
			)
			expect(Exit.isFailure(stepExit)).toBe(true)
			const stepText = `${String(stepExit)} ${logged.join(" ")}`
			expect(stepText).toContain("status 500 (engine_failure)")
			for (const sentinel of sentinels) {
				expect(stepText).not.toContain(sentinel)
			}
		} finally {
			const pidText = await readFile(pidFile, "utf8").catch(() => "")
			const pid = Number.parseInt(pidText.trim(), 10)
			if (!Number.isNaN(pid) && pid > 0) {
				try {
					process.kill(pid, "SIGTERM")
				} catch {
					// Already exited
				}
			}
			await rm(scratch, { recursive: true, force: true })
		}
	})

	it("cleans removed mounts and stale harness skill dirs between colocated native steps and reports snapshots on materialization and sync-back", async () => {
		const platform = makeMultiIncarnationPlatform()
		const sandbox = await Effect.runPromise(platform.sandboxes.open("ses_clean"))
		const { memory } = makeInMemorySessionMemory([
			{ name: "notes", access: "read_write", files: { "/a.md": "v1" } },
		])
		const artifactsWithSkill = makeInMemoryArtifacts({
			"/mnt/skills/deploy": { "SKILL.md": "# Deploy\n" },
			"/mnt/session/uploads": { "old.txt": "old" },
		})
		const observedSnapshots: Array<number> = []

		await Effect.runPromise(
			executeColocatedNativeStep({
				sandbox,
				step: makeStepRequest(1),
				allowWebSearch: false,
				artifacts: artifactsWithSkill,
				memory,
				controlToken: "tok",
				onSnapshot: (snapshot) => {
					observedSnapshots.push(snapshot.memoryStores.length)
				},
				runInSandbox: (sb) =>
					Effect.gen(function* () {
						yield* sb.writeFile(`${MEMORY_MOUNT_ROOT}/notes/a.md`, "v2")
						return { type: "reply", text: "done" }
					}),
			}),
		)
		expect(observedSnapshots).toEqual([1, 1])
		expect(
			await Effect.runPromise(
				sandbox.readTextFile(`${HARNESS_HOME_DIR}/.claude/skills/deploy/SKILL.md`),
			),
		).toBe("# Deploy\n")
		expect(await Effect.runPromise(sandbox.readTextFile("/mnt/session/uploads/old.txt"))).toBe(
			"old",
		)

		// Next step removes all skills/uploads/memory and switches harness -> stale mounts & skill dirs must be cleaned.
		const emptyArtifacts = makeInMemoryArtifacts({})
		const { memory: emptyMemory } = makeInMemorySessionMemory([])
		const codexStep: NativeStepRequest = {
			harness: "codex",
			nativeTools: true,
			workspaceDir: WORKING_DIRECTORY,
			turn: 2,
			model: "gpt-5.4",
			instructions: "Work in /workspace.",
			input: "Turn 2",
			relayToken: "relay-token",
			history: [],
			tools: [],
			results: [],
		}
		await Effect.runPromise(
			executeColocatedNativeStep({
				sandbox,
				step: codexStep,
				allowWebSearch: false,
				artifacts: emptyArtifacts,
				memory: emptyMemory,
				controlToken: "tok",
				runInSandbox: () => Effect.succeed({ type: "reply", text: "done-2" }),
			}),
		)
		await expect(
			Effect.runPromise(sandbox.readTextFile(`${HARNESS_HOME_DIR}/.claude/skills/deploy/SKILL.md`)),
		).rejects.toThrow("ENOENT")
		await expect(
			Effect.runPromise(sandbox.readTextFile("/mnt/skills/deploy/SKILL.md")),
		).rejects.toThrow("ENOENT")
		await expect(
			Effect.runPromise(sandbox.readTextFile("/mnt/session/uploads/old.txt")),
		).rejects.toThrow("ENOENT")
		await expect(
			Effect.runPromise(sandbox.readTextFile(`${MEMORY_MOUNT_ROOT}/notes/a.md`)),
		).rejects.toThrow("ENOENT")
	})

	it("WorkspaceFence.joinTask reattaches to a live detached native-step task and returns joined=false when absent", async () => {
		let stored: FencedTurn | undefined
		const fence = makeTurnFence<string>({
			get: () => stored,
			put: (next) => {
				stored = next
			},
		})
		const missing = await fence.joinTask(
			{ turn: 1 },
			"native-step:11111111-1111-4111-8111-111111111111",
			new AbortController().signal,
			{ detachOnCallerAbort: true },
		)
		expect(missing).toEqual({ joined: false })

		const finish = Promise.withResolvers<string>()
		let taskSignalAborted = false
		const caller1 = new AbortController()
		const run1 = fence.runTask(
			{ turn: 1 },
			"native-step:11111111-1111-4111-8111-111111111111",
			caller1.signal,
			(signal) => {
				signal.addEventListener("abort", () => {
					taskSignalAborted = true
				})
				return finish.promise
			},
			{ detachOnCallerAbort: true },
		)
		caller1.abort()
		expect(await run1).toBeUndefined()
		expect(taskSignalAborted).toBe(false)

		const join2 = fence.joinTask(
			{ turn: 1 },
			"native-step:11111111-1111-4111-8111-111111111111",
			new AbortController().signal,
			{ detachOnCallerAbort: true },
		)
		finish.resolve("reattached-reply")
		expect(await join2).toEqual({ joined: true, value: "reattached-reply" })
	})

	it("WorkspaceMachine.inRunningMachine skips cold boot when local and reports running=false after container replacement", async () => {
		const platform = makeMultiIncarnationPlatform()
		const kv = new Map<string, unknown>()
		let openCalls = 0
		const countedSandboxes: Sandboxes["Service"] = {
			open: (key) => {
				openCalls += 1
				return platform.sandboxes.open(key)
			},
			remove: (key) => platform.sandboxes.remove(key),
		}
		const machine = makeWorkspaceMachine({
			sandboxes: countedSandboxes,
			key: "sess_in_running",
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
				read: () => undefined,
				replace: async () => undefined,
			},
			directory: WORKING_DIRECTORY,
			stored: makeEmptyStoredFiles(),
			settled: () => Promise.resolve(),
			touched: () => undefined,
		})

		// Local phase: must NOT open a container!
		const beforeStart = await machine.inRunningMachine(() => Effect.succeed("nope"))
		expect(beforeStart).toEqual({ running: false })
		expect(openCalls).toBe(0)

		// Boot container -> inRunningMachine succeeds on same incarnation.
		await machine.inMachine(() => Effect.void, undefined, { internal: true })
		const warm = await machine.inRunningMachine((sb) => Effect.succeed(sb.incarnation))
		expect(warm.running).toBe(true)

		// Simulate container replacement underneath a cold DO restart: inRunningMachine reports running=false without running callback.
		await Effect.runPromise(platform.sandboxes.remove("sess_in_running"))
		const freshMachine = makeWorkspaceMachine({
			sandboxes: countedSandboxes,
			key: "sess_in_running",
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
				read: () => undefined,
				replace: async () => undefined,
			},
			directory: WORKING_DIRECTORY,
			stored: makeEmptyStoredFiles(),
			settled: () => Promise.resolve(),
			touched: () => undefined,
		})
		let ranCallback = false
		const afterReplace = await freshMachine.inRunningMachine(() =>
			Effect.sync(() => {
				ranCallback = true
				return "should-not-run"
			}),
		)
		expect(afterReplace).toEqual({ running: false })
		expect(ranCallback).toBe(false)
	})

	it("reattachColocatedNativeStep polls 202->200, syncs memory from persisted snapshot, handles missing 404/no-server, and aborts by stepId", async () => {
		const stepId = "22222222-2222-4222-8222-222222222222"
		const controlToken = "reattach-ctrl-token"
		const abortedPaths: Array<string> = []
		let pollCount = 0
		let advertiseReattach = true
		const server = createHttpServer((req, res) => {
			if (req.headers.authorization !== `Bearer ${controlToken}`) {
				res.writeHead(401).end()
				return
			}
			const url = new URL(req.url ?? "/", "http://127.0.0.1")
			if (req.method === "GET" && url.pathname === "/capabilities") {
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						protocol: [NATIVE_STEP_PROTOCOL, NATIVE_STEP_PROTOCOL],
						features: advertiseReattach ? ["step-reattach"] : [],
					}),
				)
				return
			}
			if (req.method === "GET" && url.pathname === `/step/${stepId}`) {
				pollCount += 1
				if (pollCount === 1) {
					res.writeHead(202, { "content-type": "application/json" }).end('{"status":"running"}')
					return
				}
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						protocol: NATIVE_STEP_PROTOCOL,
						type: "reply",
						text: "reattached-cold-ok",
					}),
				)
				return
			}
			if (req.method === "GET" && url.pathname.startsWith("/step/")) {
				res.writeHead(404, { "x-checkfu-native-reattach": "missing" }).end()
				return
			}
			if (req.method === "POST" && url.pathname === "/abort") {
				abortedPaths.push(req.url ?? "")
				res.writeHead(204).end()
				return
			}
			res.writeHead(404).end()
		})
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", () => resolve())
		})
		const addr = server.address()
		const port = typeof addr === "object" && addr !== null ? addr.port : 0

		const platform = makeMultiIncarnationPlatform()
		const baseSandbox = await Effect.runPromise(platform.sandboxes.open("ses_reattach"))
		// Wrap sandbox.exec to run node scripts directly with real child_process for bridge script verification.
		const sandbox: Sandbox = {
			...baseSandbox,
			exec: (command, options) => {
				if (Array.isArray(command) && command[0] === "node" && command[1] === "-e") {
					return Effect.tryPromise({
						try: () => runNodeProcess(command.slice(1), options?.env ?? {}),
						catch: (cause) => new SandboxError({ message: String(cause) }),
					})
				}
				return baseSandbox.exec(command, options)
			},
		}

		try {
			const { memory, stores } = makeInMemorySessionMemory([
				{ name: "notes", access: "read_write", files: { "/log.md": "before" } },
			])
			const snapshot = await Effect.runPromise(
				materializeSandboxMounts(sandbox, {
					memoryStores: [
						{
							name: "notes",
							access: "read_write",
							files: [{ relativePath: "log.md", content: "before" }],
						},
					],
				}),
			)
			// Simulate the running container step mutating /mnt/memory before completing.
			await Effect.runPromise(
				sandbox.writeFile(`${MEMORY_MOUNT_ROOT}/notes/log.md`, "after-reattach"),
			)

			const outcome = await Effect.runPromise(
				reattachColocatedNativeStep({
					sandbox,
					stepId,
					memory,
					controlToken,
					snapshot,
					runnerPort: port,
					waitMs: 500,
				}),
			)
			expect(outcome.status).toBe("completed")
			if (outcome.status === "completed") {
				expect(outcome.result).toEqual({ type: "reply", text: "reattached-cold-ok" })
				expect(outcome.memorySync?.written).toEqual(["notes/log.md"])
			}
			expect(pollCount).toBe(2)
			expect(stores.get("notes")?.files.get("/log.md")).toBe("after-reattach")

			// Missing stepId -> 404 -> { status: "missing" }
			const missingStep = await Effect.runPromise(
				reattachColocatedNativeStep({
					sandbox,
					stepId: "33333333-3333-4333-8333-333333333333",
					memory,
					controlToken,
					runnerPort: port,
					waitMs: 500,
				}),
			)
			expect(missingStep).toEqual({ status: "missing" })

			// Legacy container without step-reattach capability -> { status: "missing" }
			advertiseReattach = false
			const legacyMissing = await Effect.runPromise(
				reattachColocatedNativeStep({
					sandbox,
					stepId,
					memory,
					controlToken,
					runnerPort: port,
					waitMs: 500,
				}),
			)
			expect(legacyMissing).toEqual({ status: "missing" })

			// Abort targets the specific stepId query param.
			await Effect.runPromise(
				abortColocatedNativeStepInsideSandbox(sandbox, controlToken, {
					stepId,
					runnerPort: port,
				}),
			)
			expect(abortedPaths).toEqual([`/abort?stepId=${encodeURIComponent(stepId)}`])

			// Unreachable runner port -> { status: "missing" } without booting anything.
			const closedPort = await allocateLoopbackPort()
			const unreachable = await Effect.runPromise(
				reattachColocatedNativeStep({
					sandbox,
					stepId,
					memory,
					controlToken,
					runnerPort: closedPort,
					waitMs: 500,
				}),
			)
			expect(unreachable).toEqual({ status: "missing" })
		} finally {
			await new Promise<void>((resolve) => {
				server.close(() => resolve())
			})
		}
	})
})
