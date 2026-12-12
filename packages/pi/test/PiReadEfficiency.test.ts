import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context"
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai"
import { ROOT_CONVERSATION_ID, defineExtension, defineTool } from "@earendil-works/pi-durable"
import type {
	AgentChange,
	Harness,
	SignalResult,
	SignalToken,
	Storage,
	TaskId,
	UserInput,
} from "@earendil-works/pi-durable"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import { obj, str } from "@earendil-works/pi-schema"
import * as Effect from "effect/Effect"
import { describe, expect, it, vi } from "vitest"

vi.mock("agents/lifecycle", () => {
	class LifecycleCapability {
		readonly name: string
		lifecycle!: {
			readonly ctx: { readonly storage: WorkerObjectState["storage"] }
			readonly jobs: {
				readonly get: (id: string) => { readonly time: number } | undefined
				readonly push: (job: { readonly id: string; readonly time: number }) => Promise<void>
			}
		}
		constructor(name: string) {
			this.name = name
		}
	}

	class Lifecycle {
		readonly #host: { readonly ctx: WorkerObjectState }
		readonly #jobs = new Map<string, { readonly id: string; readonly time: number }>()
		readonly #capabilities: Array<LifecycleCapability> = []

		constructor(host: { readonly ctx: WorkerObjectState }) {
			this.#host = host
		}

		use(capability: LifecycleCapability) {
			capability.lifecycle = {
				ctx: this.#host.ctx,
				jobs: {
					get: (id) => this.#jobs.get(id),
					push: async (job) => {
						this.#jobs.set(job.id, job)
					},
				},
			}
			this.#capabilities.push(capability)
			return this
		}

		async alarm() {
			return undefined
		}
	}

	return { Lifecycle, LifecycleCapability }
})

vi.mock("agents/harness/pi", () => {
	class PiHarness {
		readonly #factory: (args: {
			readonly storage: Storage
			readonly context: typeof BACKGROUND_CONTEXT
			readonly onWake: () => void
		}) => Promise<Harness>
		lifecycle!: { readonly ctx: { readonly storage: WorkerObjectState["storage"] } }
		#opened: Promise<Harness> | undefined

		constructor(options: {
			readonly harness: (args: {
				readonly storage: Storage
				readonly context: typeof BACKGROUND_CONTEXT
				readonly onWake: () => void
			}) => Promise<Harness>
		}) {
			this.#factory = options.harness
		}

		async pi(): Promise<Harness> {
			if (this.#opened === undefined) {
				this.#opened = (async () => {
					const storage = await openDurableObjectSqliteStorage(this.lifecycle.ctx.storage, {
						prefix: "pi_",
					})
					const opened = await this.#factory({
						storage,
						context: BACKGROUND_CONTEXT,
						onWake: () => undefined,
					})
					opened.resume()
					return opened
				})()
			}
			return this.#opened
		}

		async root(options?: { readonly agent?: AgentChange }) {
			const pi = await this.pi()
			const existing = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
			if (existing === undefined) {
				await pi.root(
					BACKGROUND_CONTEXT,
					options?.agent === undefined ? {} : { agent: options.agent },
				)
				return { created: true }
			}
			return { created: false }
		}

		async submit(
			input: UserInput,
			options?: {
				readonly operationId?: string
				readonly whenBusy?: "followUp" | "steer" | "reject"
				readonly onAbort?: "withdraw" | "keep"
			},
		) {
			const pi = await this.pi()
			const root = await pi.root(BACKGROUND_CONTEXT)
			await root.submit(
				{
					type: "input",
					content: input,
					whenBusy: options?.whenBusy ?? "followUp",
					onAbort: options?.onAbort ?? "keep",
					...(options?.operationId === undefined ? {} : { requestId: options.operationId }),
				},
				BACKGROUND_CONTEXT,
			)
		}

		async wait(operationId: string, options?: { readonly signal?: AbortSignal }) {
			const pi = await this.pi()
			const ctx =
				options?.signal === undefined
					? BACKGROUND_CONTEXT
					: withAbortSignal(options.signal, BACKGROUND_CONTEXT)
			const record = await pi.commit(
				(tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, operationId),
				ctx,
			)
			if (record === undefined) {
				return { status: "unanswered" as const, reason: "not_found" }
			}
			const submission = await pi.submission(record.id, ctx)
			if (submission === undefined) {
				return { status: "unanswered" as const, reason: "not_found" }
			}
			const settled = await submission.wait(ctx)
			return settled.status === "done"
				? { status: "done" as const }
				: { status: "unanswered" as const, reason: settled.reason }
		}

		async signal<T>(
			taskId: TaskId,
			token: SignalToken<T>,
			key: string,
			value: T,
		): Promise<SignalResult> {
			const pi = await this.pi()
			return pi.signal(taskId, token, key, value, BACKGROUND_CONTEXT)
		}

		async dispose(): Promise<void> {
			const opened = this.#opened
			this.#opened = undefined
			if (opened !== undefined) {
				const pi = await opened.catch(() => undefined)
				await pi?.close(BACKGROUND_CONTEXT)
			}
		}
	}

	return { PiHarness }
})
import { toolLimitLog } from "../src/Harness/ToolLimit.ts"
import { recoverPiDurableTurn, runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { makePiSession } from "../src/Pi/Session.ts"
import type { PiSessionOptions } from "../src/Pi/Session.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"
import type { StoredProviderAddress } from "../src/Providers/Credentials.ts"
import { MAX_TOOL_CALLS_PER_TURN } from "../src/Protocol/SessionFields.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const bindSqliteValue = (value: unknown): SQLInputValue => {
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
	}
	if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
		return new Uint8Array(value as ArrayBuffer)
	}
	return value as SQLInputValue
}

interface FakeDoStateHandle {
	readonly state: WorkerObjectState
	readonly kvStore: Map<string, unknown>
	readonly kvGets: Map<string, number>
	readonly kvPuts: Map<string, number>
	readonly kvDeletes: Map<string, number>
	readonly totalKvGets: () => number
	readonly getsFor: (key: string) => number
	readonly resetKvCounters: () => void
	readonly deleteAllCount: () => number
	readonly close: () => void
}

const createFakeDurableObjectState = (
	name: string,
	initialKv: ReadonlyArray<readonly [string, unknown]> = [],
): FakeDoStateHandle => {
	const db = new DatabaseSync(":memory:")
	const kvStore = new Map<string, unknown>(
		initialKv.map(([key, value]) => [key, structuredClone(value)]),
	)
	const kvGets = new Map<string, number>()
	const kvPuts = new Map<string, number>()
	const kvDeletes = new Map<string, number>()
	const asyncStorage = new Map<string, unknown>()
	let alarm: number | null = null
	let deleteAllCalls = 0
	let txDepth = 0

	const bump = (map: Map<string, number>, key: string) => {
		map.set(key, (map.get(key) ?? 0) + 1)
	}

	const execSql = <T extends Record<string, unknown>>(
		query: string,
		...bindings: Array<unknown>
	) => {
		let rows: Array<T> = []
		const trimmed = query.trim()
		if (bindings.length === 0 && trimmed.includes(";")) {
			db.exec(query)
		} else {
			const statement = db.prepare(query)
			const params = bindings.map(bindSqliteValue)
			if (statement.columns().length > 0) {
				rows = statement.all(...params) as Array<T>
			} else {
				statement.run(...params)
			}
		}
		let index = 0
		const cursor = {
			columnNames: [] as Array<string>,
			rowsRead: rows.length,
			rowsWritten: 0,
			next: (): IteratorResult<T, undefined> => {
				const value = rows[index]
				if (value !== undefined) {
					index += 1
					return { done: false, value }
				}
				return { done: true, value: undefined }
			},
			toArray: () => rows.slice(index),
			one: () => {
				const value = rows[index]
				if (value === undefined) {
					throw new Error("Expected one SQLite row")
				}
				index += 1
				return value
			},
			close: () => {
				index = rows.length
			},
			raw: () => {
				let rawIndex = index
				const iter = {
					next: (): IteratorResult<Array<unknown>, undefined> => {
						const row = rows[rawIndex]
						if (row !== undefined) {
							rawIndex += 1
							return { done: false, value: Object.values(row) }
						}
						return { done: true, value: undefined }
					},
					[Symbol.iterator]() {
						return iter
					},
				}
				return iter
			},
			[Symbol.iterator]() {
				return cursor
			},
		}
		return cursor
	}

	const kv = {
		get: <T = unknown>(key: string): T | undefined => {
			bump(kvGets, key)
			const found = kvStore.get(key)
			return found === undefined ? undefined : (structuredClone(found) as T)
		},
		put: <T = unknown>(key: string, value: T): void => {
			bump(kvPuts, key)
			kvStore.set(key, structuredClone(value))
		},
		delete: (key: string): boolean => {
			bump(kvDeletes, key)
			return kvStore.delete(key)
		},
		list: <T = unknown>(options?: { readonly prefix?: string }) => {
			const prefix = options?.prefix ?? ""
			const matched: Array<[string, T]> = []
			for (const [key, value] of kvStore.entries()) {
				if (key.startsWith(prefix)) {
					matched.push([key, structuredClone(value) as T])
				}
			}
			return matched[Symbol.iterator]()
		},
	}

	const storage = {
		sql: {
			exec: execSql,
			databaseSize: 0,
		},
		kv,
		get: async <T = unknown>(key: string): Promise<T | undefined> => {
			const found = asyncStorage.get(key)
			return found === undefined ? undefined : (structuredClone(found) as T)
		},
		put: async (key: string, value: unknown): Promise<void> => {
			asyncStorage.set(key, structuredClone(value))
		},
		delete: async (key: string): Promise<boolean> => asyncStorage.delete(key),
		list: async () => new Map(asyncStorage),
		deleteAll: async (): Promise<void> => {
			deleteAllCalls += 1
			kvStore.clear()
			asyncStorage.clear()
			alarm = null
			const tables = db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
				.all() as Array<{ readonly name: string }>
			for (const table of tables) {
				db.exec(`DROP TABLE IF EXISTS "${table.name.replaceAll('"', '""')}"`)
			}
		},
		transaction: async <T>(closure: () => Promise<T>): Promise<T> => {
			const savepoint = `sp_${txDepth}`
			txDepth += 1
			db.exec(txDepth === 1 ? "BEGIN" : `SAVEPOINT ${savepoint}`)
			try {
				const result = await closure()
				db.exec(txDepth === 1 ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`)
				return result
			} catch (error) {
				db.exec(txDepth === 1 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${savepoint}`)
				throw error
			} finally {
				txDepth -= 1
			}
		},
		transactionSync: <T>(closure: () => T): T => {
			const savepoint = `sp_${txDepth}`
			txDepth += 1
			db.exec(txDepth === 1 ? "BEGIN" : `SAVEPOINT ${savepoint}`)
			try {
				const result = closure()
				db.exec(txDepth === 1 ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`)
				return result
			} catch (error) {
				db.exec(txDepth === 1 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${savepoint}`)
				throw error
			} finally {
				txDepth -= 1
			}
		},
		getAlarm: async () => alarm,
		setAlarm: async (scheduledTime: number | Date) => {
			alarm = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime()
		},
		deleteAlarm: async () => {
			alarm = null
		},
		sync: async () => undefined,
	}

	const state = {
		id: { name },
		storage,
		waitUntil: (promise: Promise<unknown>) => {
			void promise.catch(() => undefined)
		},
		blockConcurrencyWhile: <T>(callback: () => Promise<T>) => callback(),
		abort: (reason?: string) => {
			throw new Error(reason ?? "Durable Object aborted")
		},
	} as unknown as WorkerObjectState

	return {
		state,
		kvStore,
		kvGets,
		kvPuts,
		kvDeletes,
		totalKvGets: () => [...kvGets.values()].reduce((sum, count) => sum + count, 0),
		getsFor: (key: string) => kvGets.get(key) ?? 0,
		resetKvCounters: () => {
			kvGets.clear()
			kvPuts.clear()
			kvDeletes.clear()
		},
		deleteAllCount: () => deleteAllCalls,
		close: () => {
			db.close()
		},
	}
}

const makeToolCallReply = (
	model: Model<Api>,
	thinking: string | null,
	calls: ReadonlyArray<{
		readonly id: string
		readonly name: string
		readonly arguments: Readonly<Record<string, string>>
	}>,
): AssistantMessage => {
	const content: Array<AssistantMessage["content"][number]> = []
	if (thinking !== null) {
		content.push({ type: "thinking", thinking })
	}
	for (const call of calls) {
		content.push({
			type: "toolCall",
			id: call.id,
			name: call.name,
			arguments: { ...call.arguments },
		})
	}
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 100,
	}
}

const makeErrorReply = (model: Model<Api>, errorMessage: string): AssistantMessage => ({
	role: "assistant",
	content: [],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "error",
	errorMessage,
	timestamp: 200,
})

const createSessionProviders = (
	models: ReturnType<typeof makeScriptedPiModels>,
	onCreateModels?: (storedCount: number) => void,
): PiSessionOptions["providers"] => ({
	forSession: () =>
		Effect.succeed({
			createModels: (operation) => {
				onCreateModels?.(operation?.storedProviders?.length ?? 0)
				return models
			},
			pricingFor: () => ({ type: "unknown", reason: "price_unavailable" }) as const,
			checkCredentials: () => ({ ok: true }) as const,
		}),
})

describe("toolLimitLog KV read caching", () => {
	it("caches reached() lookups per operation, updates on mark(), and invalidates on clear()", () => {
		const map = new Map<string, unknown>([["harness-tool-limit:op-preexisting", true]])
		const gets = new Map<string, number>()
		const kv = {
			get: <T = unknown>(key: string): T | undefined => {
				gets.set(key, (gets.get(key) ?? 0) + 1)
				return map.get(key) as T | undefined
			},
			put: (key: string, value: unknown) => {
				map.set(key, value)
			},
			delete: (key: string) => map.delete(key),
		}

		const log = toolLimitLog(kv)

		// Repeated cold misses hit kv.get only once.
		expect(log.reached("op-1")).toBe(false)
		expect(log.reached("op-1")).toBe(false)
		expect(log.reached("op-1")).toBe(false)
		expect(gets.get("harness-tool-limit:op-1")).toBe(1)

		// mark() updates KV and cache without extra reads.
		log.mark("op-1")
		expect(log.reached("op-1")).toBe(true)
		expect(log.reached("op-1")).toBe(true)
		expect(gets.get("harness-tool-limit:op-1")).toBe(1)

		// delete() removes from KV and invalidates the cached entry immediately.
		expect(log.delete("op-1")).toBe(true)
		expect(map.has("harness-tool-limit:op-1")).toBe(false)
		expect(log.reached("op-1")).toBe(false)
		expect(gets.get("harness-tool-limit:op-1")).toBe(2)

		// Cold hit on pre-existing KV value hits kv.get only once.
		expect(log.reached("op-preexisting")).toBe(true)
		expect(log.reached("op-preexisting")).toBe(true)
		expect(gets.get("harness-tool-limit:op-preexisting")).toBe(1)

		// Clearing invalidates cached entries so erased KV state is observed cleanly.
		log.mark("op-1")
		expect(log.reached("op-1")).toBe(true)
		map.clear()
		log.clear()
		expect(log.reached("op-1")).toBe(false)
		expect(log.reached("op-preexisting")).toBe(false)
		expect(gets.get("harness-tool-limit:op-1")).toBe(3)
		expect(gets.get("harness-tool-limit:op-preexisting")).toBe(2)
	})
})

describe("PiSession KV read efficiency and cache consistency", () => {
	it("reads admittedExecution, storedAddresses, agentTools, and toolLimit from KV at most once per cold read across turns with tools", async () => {
		const fakeDo = createFakeDurableObjectState("sess_kv_cache")
		let modelStep = 0
		const workspaceCalls: Array<{ readonly turn: number; readonly name: string }> = []
		const storedProviderCounts: Array<number> = []

		const models = makeScriptedPiModels(async (model) => {
			modelStep += 1
			if (modelStep === 1) {
				return makeAssistantReply(model, "plain thinking", "plain reply", 12, 4)
			}
			if (modelStep === 2) {
				return makeToolCallReply(model, "planning tool calls", [
					{ id: "call_1", name: "echo", arguments: { text: "alpha" } },
					{ id: "call_2", name: "echo", arguments: { text: "beta" } },
				])
			}
			return makeAssistantReply(model, "wrapping up", "tool turn complete", 20, 8)
		})

		const storedAddress: StoredProviderAddress = {
			base_url: "https://custom.example.com/v1",
			format: "openai-responses",
		}
		let currentStoredAddress: StoredProviderAddress = storedAddress

		const session = await Effect.runPromise(
			makePiSession({
				state: fakeDo.state,
				providers: createSessionProviders(models, (count) => {
					storedProviderCounts.push(count)
				}),
				workspace: () => ({
					declarations: async () => [
						{
							name: "echo",
							description: "Echo input text.",
							parameters: {
								type: "object",
								properties: { text: { type: "string" } },
								required: ["text"],
							},
						},
					],
					enter: async () => true,
					call: async (turn, call) => {
						workspaceCalls.push({ turn, name: call.name })
						return {
							content: [{ type: "text", text: `echo:${JSON.stringify(call.arguments)}` }],
							isError: false,
						}
					},
					saveToolResultFiles: async () => true,
					writeScriptOutput: async () => undefined,
				}),
				codeMode: () => ({
					execute: async () => undefined,
				}),
				usage: {
					begin: async () => undefined,
					settle: async () => undefined,
				},
				modelCredentials: {
					find: async () => ({ stored: currentStoredAddress }),
					fetch: () => fetch,
				},
			}),
		)

		try {
			const turn1 = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					modelCredentialId: "pcred_1",
					system: "Be concise.",
					text: "First turn",
					tools: "[]",
				}),
			)
			expect(turn1.ok).toBe(true)
			if (turn1.ok === true) {
				expect(turn1.reply.text).toBe("plain reply")
			}

			// Turn 2 updates stored provider address and executes two workspace tool calls.
			currentStoredAddress = {
				base_url: "https://custom-v2.example.com/v1",
				format: "openai-responses",
			}
			const turn2 = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:2",
					unpublishedOperationIds: [],
					turn: 2,
					provider: "openai",
					modelId: "gpt-4o-mini",
					modelCredentialId: "pcred_1",
					system: "Be concise.",
					text: "Second turn with tools",
					tools: "[]",
				}),
			)
			expect(turn2.ok).toBe(true)
			if (turn2.ok === true) {
				expect(turn2.reply.text).toBe("tool turn complete")
				expect(turn2.tool_events?.filter((event) => event.type === "tool_use")).toHaveLength(2)
				expect(turn2.tool_events?.filter((event) => event.type === "tool_result")).toHaveLength(2)
			}
			expect(workspaceCalls).toEqual([
				{ turn: 2, name: "echo" },
				{ turn: 2, name: "echo" },
			])

			// Each hot KV key must hit storage.kv.get at most once per cold read (0 if written first).
			expect(fakeDo.getsFor("workspace-execution")).toBe(0)
			expect(fakeDo.getsFor("stored-providers")).toBeLessThanOrEqual(1)
			expect(fakeDo.getsFor("agent-tools")).toBeLessThanOrEqual(1)
			expect(fakeDo.getsFor("harness-tool-limit:turn:1")).toBeLessThanOrEqual(1)
			expect(fakeDo.getsFor("harness-tool-limit:turn:2")).toBeLessThanOrEqual(1)

			// Stored provider updates remained visible across keepStoredProvider writes.
			expect(fakeDo.kvStore.get("stored-providers")).toEqual({
				openai: currentStoredAddress,
			})
			expect(storedProviderCounts.some((count) => count >= 1)).toBe(true)
		} finally {
			fakeDo.close()
		}
	})

	it("invalidates every in-memory KV cache on eraseConversation() and matches cold reopen semantics", async () => {
		const fakeDo = createFakeDurableObjectState("sess_kv_erase", [
			[
				"workspace-execution",
				{
					turn: 3,
					operationId: "turn:3",
					segment: 1,
				},
			],
			[
				"stored-providers",
				{
					acme: { base_url: "https://acme.example.com/v1", format: "openai-responses" },
				},
			],
			[
				"agent-tools",
				JSON.stringify([
					{
						type: "custom",
						name: "lookup_ticket",
						description: "Lookup ticket",
						input_schema: { type: "object", properties: {} },
					},
				]),
			],
			["harness-tool-limit:turn:3", true],
			["unattended", { approvals: "refuse", custom_tools: "refuse" }],
		])

		const models = makeScriptedPiModels(async (model) =>
			makeAssistantReply(model, null, "ok", 5, 2),
		)

		const session = await Effect.runPromise(
			makePiSession({
				state: fakeDo.state,
				providers: createSessionProviders(models),
				workspace: () => ({
					declarations: async () => [],
					enter: async () => true,
					call: async () => ({ content: [], isError: false }),
					saveToolResultFiles: async () => true,
					writeScriptOutput: async () => undefined,
				}),
				codeMode: () => ({
					execute: async () => undefined,
				}),
				usage: {
					begin: async () => undefined,
					settle: async () => undefined,
				},
			}),
		)

		try {
			// Run one turn to warm caches on cold-reopened state.
			const turn = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:4",
					unpublishedOperationIds: [],
					turn: 4,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "hello",
					tools: "[]",
				}),
			)
			expect(turn.ok).toBe(true)
			expect(fakeDo.getsFor("stored-providers")).toBe(1)
			expect(fakeDo.getsFor("agent-tools")).toBe(1)
			// Pre-existing agent-tools must not have been overwritten by turn 4's "[]".
			expect(fakeDo.kvStore.get("agent-tools")).toContain("lookup_ticket")

			// Advancing preview segment via recoverTurn updates workspace-execution in KV and cache cleanly.
			const recoveredSegment = await Effect.runPromise(session.recoverTurn("turn:4", 2))
			expect(recoveredSegment?.ok).toBe(true)
			expect(fakeDo.kvStore.get("workspace-execution")).toMatchObject({
				turn: 4,
				operationId: "turn:4",
				segment: 2,
			})
			expect(fakeDo.getsFor("workspace-execution")).toBe(0)

			// eraseConversation must wipe storage and invalidate all in-memory caches.
			await Effect.runPromise(session.eraseConversation())
			expect(fakeDo.deleteAllCount()).toBe(1)
			expect(fakeDo.kvStore.size).toBe(0)

			// Re-reading after erase (e.g. recoverTurn for old op) must hit KV fresh, not stale cache.
			fakeDo.resetKvCounters()
			const recovered = await Effect.runPromise(session.recoverTurn("turn:4"))
			expect(recovered).toBeNull()
			// New turn after erase sees cleared agent-tools and can persist a new tool definition.
			const nextTurn = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "after erase",
					tools: JSON.stringify([
						{
							type: "custom",
							name: "fresh_tool",
							description: "Fresh tool after erase",
							input_schema: { type: "object", properties: {} },
						},
					]),
				}),
			)
			expect(nextTurn.ok).toBe(true)
			expect(fakeDo.kvStore.get("agent-tools")).toContain("fresh_tool")
			expect(fakeDo.getsFor("agent-tools")).toBeLessThanOrEqual(1)
			expect(fakeDo.getsFor("stored-providers")).toBeLessThanOrEqual(1)
		} finally {
			fakeDo.close()
		}
	})
})

describe("PiDurableEngine single-pass turnEntries scans", () => {
	const installEchoExtension = (registry: ReturnType<typeof createCheckfuRegistry>) => {
		registry.install(
			defineExtension({
				name: "test.echo",
				tools: [
					defineTool({
						name: "echo",
						description: "Echo text back",
						parameters: obj({ text: str() }),
						callers: ["model"],
						replay: "safe",
						execute: async (args) => ({
							output: [{ type: "text", text: `echoed:${args.text}` }],
						}),
					}),
				],
			}),
		)
	}

	const spyStorageReads = (storage: Storage) => {
		type ScanEntriesCall = {
			readonly conversationId: number
			readonly minEntryId: number | undefined
			readonly maxEntryId: number | undefined
			readonly order: "ascending" | "descending" | undefined
			readonly limit: number
		}
		const scanEntriesCalls: Array<ScanEntriesCall> = []
		const submissionByRequestCalls: Array<string> = []
		const originalScanEntries = storage.scanEntries.bind(storage)
		const originalSubmissionByRequest = storage.submissionByRequest.bind(storage)

		storage.scanEntries = (query, limit, cursor, context) => {
			scanEntriesCalls.push({
				conversationId: query.conversationId,
				minEntryId: query.minEntryId,
				maxEntryId: query.maxEntryId,
				order: query.order,
				limit,
			})
			return originalScanEntries(query, limit, cursor, context)
		}
		storage.submissionByRequest = (conversationId, requestId, context) => {
			submissionByRequestCalls.push(requestId)
			return originalSubmissionByRequest(conversationId, requestId, context)
		}

		return {
			scanEntriesCalls,
			submissionByRequestCalls,
			reset: () => {
				scanEntriesCalls.length = 0
				submissionByRequestCalls.length = 0
			},
		}
	}

	interface SpyResetHook {
		reset: () => void
	}

	it("scans root turnEntries in a single pass on completion and recovery while preserving reply, thinking, and tool events", async () => {
		let step = 0
		const registry = createCheckfuRegistry()
		installEchoExtension(registry)
		const hook: SpyResetHook = { reset: () => undefined }

		const models = makeScriptedPiModels(async (model) => {
			step += 1
			if (step === 1) {
				return makeToolCallReply(model, "First round thought.", [
					{ id: "tc_1", name: "echo", arguments: { text: "one" } },
					{ id: "tc_2", name: "echo", arguments: { text: "two" } },
				])
			}
			const reply = makeAssistantReply(model, "Final round thought.", "Both tools finished.", 15, 7)
			hook.reset()
			return reply
		})

		const backend = await createInMemoryPiDurableBackend(models, 1, registry, () => true, {
			model: (provider, modelId) => models.getModel(provider, modelId),
		})
		const spy = spyStorageReads(backend.storage)
		hook.reset = spy.reset

		try {
			const outcome = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "op:tool-turn",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: "Use echo.",
					text: "Run two echo calls",
				}),
			)
			expect(outcome.ok).toBe(true)
			if (outcome.ok === true) {
				expect(outcome.reply.text).toBe("Both tools finished.")
				expect(outcome.reply.thinking).toContain("First round thought.")
				expect(outcome.reply.thinking).toContain("Final round thought.")
				expect(outcome.tool_events?.map((event) => event.type)).toEqual([
					"tool_use",
					"tool_result",
					"tool_use",
					"tool_result",
				])
			}

			// Filter scans for the root conversation after final reply was emitted.
			const rootScans = spy.scanEntriesCalls.filter(
				(call) => call.conversationId === ROOT_CONVERSATION_ID,
			)
			const ascendingRangeScans = rootScans.filter(
				(call) => call.order === "ascending" && call.minEntryId !== undefined,
			)
			const headLookups = rootScans.filter(
				(call) =>
					call.minEntryId === undefined && call.maxEntryId === undefined && call.limit === 1,
			)
			const singleAnswerLookups = rootScans.filter(
				(call) =>
					call.minEntryId !== undefined && call.maxEntryId === call.minEntryId && call.limit === 1,
			)

			expect(ascendingRangeScans).toHaveLength(1)
			expect(headLookups).toHaveLength(0)
			expect(singleAnswerLookups).toHaveLength(0)
			expect(
				spy.submissionByRequestCalls.filter((id) => id === "op:tool-turn").length,
			).toBeLessThanOrEqual(1)

			// Recovering the already-settled turn must also perform a single pass.
			spy.reset()
			const recovered = await Effect.runPromise(recoverPiDurableTurn(backend, "op:tool-turn"))
			expect(recovered?.ok).toBe(true)
			if (recovered?.ok === true) {
				expect(recovered.reply.text).toBe("Both tools finished.")
				expect(recovered.reply.thinking).toContain("First round thought.")
				expect(recovered.reply.thinking).toContain("Final round thought.")
				expect(recovered.tool_events).toHaveLength(4)
			}
			const recoveryRootScans = spy.scanEntriesCalls.filter(
				(call) => call.conversationId === ROOT_CONVERSATION_ID,
			)
			expect(
				recoveryRootScans.filter(
					(call) => call.order === "ascending" && call.minEntryId !== undefined,
				),
			).toHaveLength(1)
			expect(
				recoveryRootScans.filter(
					(call) =>
						call.minEntryId === undefined && call.maxEntryId === undefined && call.limit === 1,
				),
			).toHaveLength(0)
			expect(
				recoveryRootScans.filter(
					(call) =>
						call.minEntryId !== undefined &&
						call.maxEntryId === call.minEntryId &&
						call.limit === 1,
				),
			).toHaveLength(0)
		} finally {
			await backend.close()
		}
	})

	it("scans root turnEntries once for tool events + failed assistant message on model_error", async () => {
		let step = 0
		const registry = createCheckfuRegistry()
		installEchoExtension(registry)
		const hook: SpyResetHook = { reset: () => undefined }

		const models = makeScriptedPiModels(async (model) => {
			step += 1
			if (step === 1) {
				return makeToolCallReply(model, "Attempting tool", [
					{ id: "tc_err", name: "echo", arguments: { text: "before-error" } },
				])
			}
			const reply = makeErrorReply(model, "provider exploded")
			hook.reset()
			return reply
		})

		const backend = await createInMemoryPiDurableBackend(models, 1, registry, () => true, {
			model: (provider, modelId) => models.getModel(provider, modelId),
		})
		const spy = spyStorageReads(backend.storage)
		hook.reset = spy.reset

		try {
			const outcome = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "op:error-turn",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: "Use echo.",
					text: "Trigger model error after tool",
				}),
			)
			expect(outcome.ok).toBe(false)
			if (outcome.ok === false) {
				expect(outcome.error._tag).toBe("TurnFailed")
				expect(outcome.tool_events?.map((event) => event.type)).toEqual(["tool_use", "tool_result"])
			}

			const rootScans = spy.scanEntriesCalls.filter(
				(call) => call.conversationId === ROOT_CONVERSATION_ID,
			)
			const ascendingRangeScans = rootScans.filter(
				(call) => call.order === "ascending" && call.minEntryId !== undefined,
			)
			expect(ascendingRangeScans).toHaveLength(1)
			expect(
				rootScans.filter(
					(call) =>
						call.minEntryId === undefined && call.maxEntryId === undefined && call.limit === 1,
				),
			).toHaveLength(0)
		} finally {
			await backend.close()
		}
	})

	it("still collects final answer and all thinkingMessages in a single pass when tool event bounds complete early", async () => {
		let step = 0
		const registry = createCheckfuRegistry()
		installEchoExtension(registry)
		const hook: SpyResetHook = { reset: () => undefined }

		const models = makeScriptedPiModels(async (model) => {
			step += 1
			if (step === 1) {
				return makeToolCallReply(
					model,
					"Round 1 thought before hitting bound.",
					Array.from({ length: MAX_TOOL_CALLS_PER_TURN }, (_, index) => ({
						id: `tc_cap_${index}`,
						name: "echo",
						arguments: { text: `v${index}` },
					})),
				)
			}
			if (step === 2) {
				return makeToolCallReply(model, "Round 2 thought after bound completed.", [
					{ id: "tc_overflow", name: "echo", arguments: { text: "overflow" } },
				])
			}
			const reply = makeAssistantReply(
				model,
				"Final round thought after overflow.",
				"Finished despite tool cap.",
				20,
				9,
			)
			hook.reset()
			return reply
		})

		const backend = await createInMemoryPiDurableBackend(models, 1, registry, () => true, {
			model: (provider, modelId) => models.getModel(provider, modelId),
		})
		const spy = spyStorageReads(backend.storage)
		hook.reset = spy.reset

		try {
			const outcome = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "op:capped-turn",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: "Use echo.",
					text: "Exceed tool cap then answer",
				}),
			)
			expect(outcome.ok).toBe(true)
			if (outcome.ok === true) {
				expect(outcome.reply.text).toBe("Finished despite tool cap.")
				expect(outcome.reply.thinking).toContain("Round 1 thought before hitting bound.")
				expect(outcome.reply.thinking).toContain("Round 2 thought after bound completed.")
				expect(outcome.reply.thinking).toContain("Final round thought after overflow.")
				expect(outcome.tool_events?.filter((event) => event.type === "tool_use")).toHaveLength(
					MAX_TOOL_CALLS_PER_TURN,
				)
				expect(outcome.tool_events?.filter((event) => event.type === "tool_result")).toHaveLength(
					MAX_TOOL_CALLS_PER_TURN,
				)
			}

			// Verify only ONE ascending pass over the turn pages (no duplicate full scan).
			const rootScans = spy.scanEntriesCalls.filter(
				(call) => call.conversationId === ROOT_CONVERSATION_ID,
			)
			const headLookups = rootScans.filter(
				(call) =>
					call.minEntryId === undefined && call.maxEntryId === undefined && call.limit === 1,
			)
			const singleAnswerLookups = rootScans.filter(
				(call) =>
					call.minEntryId !== undefined && call.maxEntryId === call.minEntryId && call.limit === 1,
			)
			// Note: 64 tool calls + 1 user + 3 assistants + 65 tool results = ~69 entries => 9 pages in 1 pass (vs 18 pages in 2 passes).
			const ascendingRangeScans = rootScans.filter(
				(call) => call.order === "ascending" && call.minEntryId !== undefined,
			)
			expect(headLookups).toHaveLength(0)
			expect(singleAnswerLookups).toHaveLength(0)
			expect(ascendingRangeScans.length).toBeLessThanOrEqual(11)
		} finally {
			await backend.close()
		}
	})
})
