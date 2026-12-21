import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context"
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import type {
	AgentChange,
	Harness,
	SignalResult,
	SignalToken,
	Storage,
	TaskId,
	ToolRegistration,
	UserInput,
} from "@earendil-works/pi-durable"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import * as Effect from "effect/Effect"
import { beforeEach, describe, expect, it, vi } from "vitest"

interface BrowserRunCall {
	readonly binding: unknown
	readonly options: unknown
}

const mockState = vi.hoisted(() => ({
	browserRunCalls: [] as Array<BrowserRunCall>,
	browserCtorCalls: [] as Array<unknown>,
	browserRunError: undefined as unknown,
	browserCloseCalls: 0,
	browserLiveViewCalls: 0,
	browserCloseError: undefined as unknown,
	browserCloseSyncError: undefined as unknown,
	harnessDisposeCalls: 0,
	harnessDisposeError: undefined as unknown,
	installedBrowserTool: undefined as ToolRegistration | undefined,
}))

vi.mock("agents/browser", () => {
	class DurableBrowserSessionStore {
		readonly storage: unknown
		constructor(storage: unknown) {
			this.storage = storage
		}
	}

	const browserRun = (binding: unknown, options?: unknown) => {
		mockState.browserRunCalls.push({ binding, options })
		if (mockState.browserRunError !== undefined) {
			throw mockState.browserRunError
		}
		return { kind: "browser-run", binding, options }
	}

	class Browser {
		readonly options: unknown
		constructor(options: unknown) {
			this.options = options
			mockState.browserCtorCalls.push(options)
		}

		close() {
			mockState.browserCloseCalls += 1
			if (mockState.browserCloseSyncError !== undefined) {
				const error = mockState.browserCloseSyncError
				mockState.browserCloseSyncError = undefined
				throw error
			}
			if (mockState.browserCloseError !== undefined) {
				const error = mockState.browserCloseError
				mockState.browserCloseError = undefined
				return Promise.reject(error)
			}
			return Promise.resolve(true)
		}

		liveView() {
			mockState.browserLiveViewCalls += 1
			return Promise.resolve({
				sessionId: "br_sess_1",
				expiresInMs: 300_000,
				targets: [
					{
						targetId: "tab_1",
						url: "https://live.example/tab_1",
						pageUrl: "https://allowed.example/",
						title: "Allowed",
						type: "page",
					},
				],
			})
		}
	}

	return { Browser, DurableBrowserSessionStore, browserRun }
})

vi.mock("agents/browser/pi", () => ({
	browserTool: (options: {
		readonly browser: unknown
		readonly loader: unknown
	}): ToolRegistration => {
		const tool: ToolRegistration = {
			name: "browser",
			description: "Drive browser",
			parameters: { type: "object", properties: {} },
			callers: ["model"],
			replay: "unsafe",
			execute: async () => ({
				output: [{ type: "text", text: JSON.stringify({ browserOptions: options.browser }) }],
			}),
		}
		mockState.installedBrowserTool = tool
		return tool
	},
}))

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
			mockState.harnessDisposeCalls += 1
			const opened = this.#opened
			this.#opened = undefined
			if (opened !== undefined) {
				const pi = await opened.catch(() => undefined)
				await pi?.close(BACKGROUND_CONTEXT)
			}
			if (mockState.harnessDisposeError !== undefined) {
				const error = mockState.harnessDisposeError
				mockState.harnessDisposeError = undefined
				throw error
			}
		}
	}

	return { PiHarness }
})

import { makePiSession } from "../src/Pi/Session.ts"
import type { PiBrowserBindings } from "../src/Pi/PiBrowser.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"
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

const createFakeDoState = (name: string) => {
	const db = new DatabaseSync(":memory:")
	const kvStore = new Map<string, unknown>()
	const asyncStore = new Map<string, unknown>()
	let txDepth = 0
	let deleteAlarmCalls = 0
	let deleteAllCalls = 0

	const execSql = <T extends Record<string, unknown>>(
		query: string,
		...bindings: Array<unknown>
	) => {
		let rows: Array<T> = []
		if (bindings.length === 0 && query.trim().includes(";")) {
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

	const storage = {
		sql: { exec: execSql, databaseSize: 0 },
		kv: {
			get: <T = unknown>(key: string): T | undefined => {
				const found = kvStore.get(key)
				return found === undefined ? undefined : (structuredClone(found) as T)
			},
			put: <T = unknown>(key: string, value: T): void => {
				kvStore.set(key, structuredClone(value))
			},
			delete: (key: string): boolean => kvStore.delete(key),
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
		},
		get: async <T = unknown>(key: string): Promise<T | undefined> =>
			asyncStore.has(key) ? (structuredClone(asyncStore.get(key)) as T) : undefined,
		put: async (key: string, value: unknown): Promise<void> => {
			asyncStore.set(key, structuredClone(value))
		},
		delete: async (key: string): Promise<boolean> => asyncStore.delete(key),
		list: async (options?: { readonly prefix?: string }) => {
			const prefix = options?.prefix ?? ""
			const matched = new Map<string, unknown>()
			for (const [key, value] of asyncStore.entries()) {
				if (key.startsWith(prefix)) {
					matched.set(key, structuredClone(value))
				}
			}
			return matched
		},
		deleteAll: async () => {
			deleteAllCalls += 1
			kvStore.clear()
			asyncStore.clear()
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
		getAlarm: async () => null,
		setAlarm: async () => undefined,
		deleteAlarm: async () => {
			deleteAlarmCalls += 1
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
		asyncStore,
		deleteAlarmCalls: () => deleteAlarmCalls,
		deleteAllCalls: () => deleteAllCalls,
		close: () => db.close(),
	}
}

const fakeBrowserBindings = (): PiBrowserBindings => ({
	browser: {
		fetch: async () => new Response("{}"),
	},
	loader: {
		get: () => {
			throw new Error("unused loader")
		},
	} as unknown as PiBrowserBindings["loader"],
})

const browserToolsJson = JSON.stringify([{ type: "browser_toolset" }])

const buildSession = (
	fakeDo: ReturnType<typeof createFakeDoState>,
	options?: {
		readonly browser?: PiBrowserBindings
		readonly onMcpDispose?: () => Promise<void>
		readonly modelReply?: Parameters<typeof makeScriptedPiModels>[0]
	},
) => {
	const models = makeScriptedPiModels(
		options?.modelReply ?? (async (model) => makeAssistantReply(model, null, "ok", 4, 2)),
	)
	return Effect.runPromise(
		makePiSession({
			state: fakeDo.state,
			providers: {
				forSession: () =>
					Effect.succeed({
						createModels: () => models,
						pricingFor: () => ({ type: "unknown", reason: "price_unavailable" }) as const,
						checkCredentials: () => ({ ok: true }) as const,
					}),
			},
			...(options?.browser === undefined ? {} : { browser: options.browser }),
			workspace: () => ({
				declarations: async () => [],
				enter: async () => true,
				call: async (_, call) => ({
					content: call.name === "browser" ? [{ type: "text", text: "Example title" }] : [],
					isError: false,
				}),
				saveToolResultFiles: async () => true,
				writeScriptOutput: async () => undefined,
			}),
			codeMode: () => ({ execute: async () => undefined }),
			usage: { begin: async () => undefined, settle: async () => undefined },
			...(options?.onMcpDispose === undefined
				? {}
				: {
						createMcp: async () => ({
							publish: () => false,
							discover: async () => undefined,
							undiscovered: () => false,
							extensions: () => [],
							toolOf: () => undefined,
							mcpErrors: () => [],
							dispose: options.onMcpDispose,
						}),
					}),
		}),
	)
}

beforeEach(() => {
	mockState.browserRunCalls = []
	mockState.browserCtorCalls = []
	mockState.browserRunError = undefined
	mockState.browserCloseCalls = 0
	mockState.browserLiveViewCalls = 0
	mockState.browserCloseError = undefined
	mockState.browserCloseSyncError = undefined
	mockState.harnessDisposeCalls = 0
	mockState.harnessDisposeError = undefined
	mockState.installedBrowserTool = undefined
})

describe("PiSession lazy browser guardrails and eraseConversation cleanup", () => {
	it("constructs browserRun lazily with guardrails.allowedDomains on limited networking and persists guardrails across DO restarts", async () => {
		const fakeDo = createFakeDoState("sess_browser_limited")
		const bindings = fakeBrowserBindings()
		const session = await buildSession(fakeDo, { browser: bindings })

		try {
			// Must NOT construct Browser eagerly at DO startup before a browser turn arrives.
			expect(mockState.browserRunCalls).toHaveLength(0)
			expect(mockState.browserCtorCalls).toHaveLength(0)

			const turn = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "browse allowed.example",
					tools: browserToolsJson,
					networking: {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: true,
						allowed_hosts: [
							"Allowed.Example.",
							"localhost",
							"sub.localhost",
							"127.0.0.1",
							"0177.0.0.1",
							"169.254.169.254",
							"10.0.0.1",
							"[::1]",
							"metadata.google.internal",
							"printer.local",
							"*.evil.example",
							"https://evil.example",
							"api.allowed.example:8443",
						],
					},
				}),
			)
			expect(turn.ok).toBe(true)
			expect(mockState.browserRunCalls).toEqual([
				{
					binding: bindings.browser,
					options: {
						guardrails: {
							allowedDomains: ["allowed.example"],
						},
					},
				},
			])

			// Simulate DO restart/eviction and recoverTurn (no runTurn / publishMcp):
			// persisted KV guardrails must still apply when the harness reopens.
			mockState.browserRunCalls = []
			const restarted = await buildSession(fakeDo, { browser: bindings })
			const recovered = await Effect.runPromise(restarted.recoverTurn("turn:1"))
			expect(recovered?.ok).toBe(true)
			expect(mockState.browserRunCalls).toEqual([
				{
					binding: bindings.browser,
					options: {
						guardrails: {
							allowedDomains: ["allowed.example"],
						},
					},
				},
			])
		} finally {
			fakeDo.close()
		}
	})

	it.each(["browser", "request_browser_handoff"])(
		"uses the runner for CDP and refuses handoff without pausing: %s",
		async (name) => {
			const fakeDo = createFakeDoState("sess_cdp")
			let result = ""
			const session = await buildSession(fakeDo, {
				modelReply: async (model, context) => {
					const last = context.messages.at(-1)
					if (last?.role === "toolResult") {
						result = last.content.map((part) => (part.type === "text" ? part.text : "")).join("")
						return makeAssistantReply(model, null, "done", 2, 1)
					}
					return {
						...makeAssistantReply(model, null, "", 2, 1),
						content: [
							{
								type: "toolCall" as const,
								id: "call_remote",
								name,
								arguments:
									name === "browser"
										? { url: "https://example.com", expression: "document.title" }
										: { instructions: "Sign in" },
							},
						],
						stopReason: "toolUse" as const,
					}
				},
			})
			try {
				const turn = await Effect.runPromise(
					session.runTurn({
						operationId: "turn:1",
						unpublishedOperationIds: [],
						turn: 1,
						provider: "openai",
						modelId: "gpt-4o-mini",
						system: null,
						text: "Open a page",
						tools: browserToolsJson,
						networking: { type: "unrestricted" },
						browserProvider: "cdp",
					}),
				)
				expect(turn.ok).toBe(true)
				expect(result).toContain(
					name === "browser" ? "Example title" : "Human handoff is unavailable",
				)
				expect(mockState.browserRunCalls).toHaveLength(0)
			} finally {
				fakeDo.close()
			}
		},
	)
	it("fails closed when limited networking has empty or non-public allowed_hosts and never constructs an unrestricted browser", async () => {
		const fakeDo = createFakeDoState("sess_browser_fail_closed")
		const bindings = fakeBrowserBindings()
		let sawToolResult = false
		let browserToolError = false
		let browserToolText = ""

		const session = await buildSession(fakeDo, {
			browser: bindings,
			modelReply: async (model, context) => {
				const last = context.messages.at(-1)
				if (last?.role === "toolResult") {
					sawToolResult = true
					browserToolError = last.isError
					browserToolText = last.content
						.map((part) => (part.type === "text" ? part.text : ""))
						.join("")
					return makeAssistantReply(model, null, "blocked", 2, 1)
				}
				return {
					...makeAssistantReply(model, null, "", 2, 1),
					content: [
						{
							type: "toolCall" as const,
							id: "call_browser_1",
							name: "browser",
							arguments: { code: "async () => 1" },
						},
					],
					stopReason: "toolUse" as const,
				}
			},
		})

		try {
			const turn = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "try browsing with empty allowed_hosts",
					tools: browserToolsJson,
					networking: {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: [],
					},
				}),
			)
			expect(turn.ok).toBe(true)
			expect(mockState.browserRunCalls).toHaveLength(0)
			expect(mockState.browserCtorCalls).toHaveLength(0)
			expect(sawToolResult).toBe(true)
			expect(browserToolError).toBe(true)
			expect(browserToolText).toContain("allowed_hosts")

			// Private/local hosts only must also fail closed.
			const turn2 = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:2",
					unpublishedOperationIds: [],
					turn: 2,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "try browsing with localhost only",
					tools: browserToolsJson,
					networking: {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: ["localhost", "127.0.0.1", "169.254.169.254"],
					},
				}),
			)
			expect(turn2.ok).toBe(true)
			expect(mockState.browserRunCalls).toHaveLength(0)
			expect(mockState.browserCtorCalls).toHaveLength(0)
		} finally {
			fakeDo.close()
		}
	})

	it("runs the turn without a browser when the browser fails to open, and opens it once it can", async () => {
		const fakeDo = createFakeDoState("sess_browser_unopened")
		const bindings = fakeBrowserBindings()
		const session = await buildSession(fakeDo, { browser: bindings })
		const turn = (number: number) =>
			Effect.runPromise(
				session.runTurn({
					operationId: `turn:${number}`,
					unpublishedOperationIds: [],
					turn: number,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "browse",
					tools: browserToolsJson,
					// a changed policy makes the session install its tools again
					networking:
						number === 1
							? { type: "unrestricted" }
							: {
									type: "limited",
									allow_mcp_servers: false,
									allow_package_managers: false,
									allowed_hosts: ["allowed.example"],
								},
				}),
			)

		try {
			mockState.browserRunError = new Error("Module not found")
			expect((await turn(1)).ok).toBe(true)
			expect(mockState.browserRunCalls).toHaveLength(1)
			expect(mockState.browserCtorCalls).toHaveLength(0)
			expect(mockState.installedBrowserTool).toBeUndefined()

			mockState.browserRunError = undefined
			expect((await turn(2)).ok).toBe(true)
			expect(mockState.browserCtorCalls).toHaveLength(1)
			expect(mockState.installedBrowserTool?.name).toBe("browser")
		} finally {
			fakeDo.close()
		}
	})

	it("closes the prior browser session when networking tightens between turns", async () => {
		const fakeDo = createFakeDoState("sess_browser_tighten")
		const bindings = fakeBrowserBindings()
		const session = await buildSession(fakeDo, { browser: bindings })

		try {
			const turn1 = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "unrestricted first",
					tools: browserToolsJson,
					networking: { type: "unrestricted" },
				}),
			)
			expect(turn1.ok).toBe(true)
			expect(mockState.browserRunCalls).toEqual([{ binding: bindings.browser, options: undefined }])
			expect(mockState.browserCloseCalls).toBe(0)

			const turn2 = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:2",
					unpublishedOperationIds: [],
					turn: 2,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "limited second",
					tools: browserToolsJson,
					networking: {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: ["strict.example"],
					},
				}),
			)
			expect(turn2.ok).toBe(true)
			expect(mockState.browserCloseCalls).toBe(1)
			expect(mockState.browserRunCalls).toEqual([
				{ binding: bindings.browser, options: undefined },
				{
					binding: bindings.browser,
					options: { guardrails: { allowedDomains: ["strict.example"] } },
				},
			])
		} finally {
			fakeDo.close()
		}
	})

	it("still wipes alarms, storage, MCP, and KV caches in eraseConversation even if browser.close() or harness.dispose() fails", async () => {
		const fakeDo = createFakeDoState("sess_erase_resilient")
		const bindings = fakeBrowserBindings()
		const mcpDispose = vi.fn(async () => undefined)
		const session = await buildSession(fakeDo, {
			browser: bindings,
			onMcpDispose: mcpDispose,
		})

		try {
			const turn = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "warm browser and mcp",
					tools: browserToolsJson,
					mcp: { servers: [], networking: { type: "unrestricted" } },
					networking: { type: "unrestricted" },
				}),
			)
			expect(turn.ok).toBe(true)

			// Force BOTH browser.close() and harness.dispose() to fail!
			mockState.browserCloseError = new Error("browser run close failed")
			mockState.harnessDisposeError = new Error("harness dispose failed")

			await Effect.runPromise(session.eraseConversation())

			expect(mockState.browserCloseCalls).toBe(1)
			expect(mockState.harnessDisposeCalls).toBe(1)
			expect(mcpDispose).toHaveBeenCalledTimes(1)
			expect(fakeDo.deleteAlarmCalls()).toBe(1)
			expect(fakeDo.deleteAllCalls()).toBe(1)
			expect(fakeDo.kvStore.size).toBe(0)

			// Synchronous throw from browser.close() must also never skip deleteAll().
			const turn2 = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:2",
					unpublishedOperationIds: [],
					turn: 2,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "rewarm",
					tools: browserToolsJson,
					networking: { type: "unrestricted" },
				}),
			)
			expect(turn2.ok).toBe(true)
			mockState.browserCloseSyncError = new Error("sync browser close throw")

			await Effect.runPromise(session.eraseConversation())
			expect(fakeDo.deleteAlarmCalls()).toBe(2)
			expect(fakeDo.deleteAllCalls()).toBe(2)
			expect(fakeDo.kvStore.size).toBe(0)
		} finally {
			fakeDo.close()
		}
	})

	it("closes a persisted Browser Run session on cold-restarted eraseConversation and reads liveView without a warm turn", async () => {
		const fakeDo = createFakeDoState("sess_browser_cold_ops")
		const bindings = fakeBrowserBindings()
		fakeDo.kvStore.set("browser-networking", {
			type: "limited",
			allowed_domains: ["allowed.example"],
		})
		fakeDo.asyncStore.set("browser-session:browser:session:default", {
			sessionId: "br_sess_1",
			createdAt: 1,
			updatedAt: 1,
		})
		const restarted = await buildSession(fakeDo, { browser: bindings })

		try {
			const view = await Effect.runPromise(restarted.browserLiveView())
			expect(view.tabs).toHaveLength(1)
			expect(mockState.browserLiveViewCalls).toBe(1)
			expect(mockState.browserRunCalls).toEqual([
				{
					binding: bindings.browser,
					options: { guardrails: { allowedDomains: ["allowed.example"] } },
				},
			])

			// Simulate a second cold restart where eraseConversation runs before any turn or liveView.
			mockState.browserCloseCalls = 0
			mockState.browserRunCalls = []
			const coldForErase = await buildSession(fakeDo, { browser: bindings })
			await Effect.runPromise(coldForErase.eraseConversation())
			expect(mockState.browserCloseCalls).toBe(1)
			expect(fakeDo.deleteAlarmCalls()).toBe(1)
			expect(fakeDo.deleteAllCalls()).toBe(1)
		} finally {
			fakeDo.close()
		}
	})
})
