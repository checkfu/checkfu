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
	UserInput,
} from "@earendil-works/pi-durable"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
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

import { makePiSession } from "../src/Pi/Session.ts"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { withProviderStatus } from "../src/Providers/ProviderFailures.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"
import {
	extractSystemText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

const bindSqliteValue = (value: unknown): SQLInputValue => {
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
	}
	if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
		return new Uint8Array(value as ArrayBuffer)
	}
	return value as SQLInputValue
}

const createMinimalDoState = (name: string) => {
	const db = new DatabaseSync(":memory:")
	const kvStore = new Map<string, unknown>()
	let txDepth = 0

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
		get: async () => undefined,
		put: async () => undefined,
		delete: async () => false,
		list: async () => new Map(),
		deleteAll: async () => {
			kvStore.clear()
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
		deleteAlarm: async () => undefined,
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

	return { state, close: () => db.close() }
}

describe("PiSession turn setup", () => {
	it("offers a subagents turn the subagent session tools and their roster, and no in-turn subagent tool", async () => {
		const fakeDo = createMinimalDoState("sess_subagent_tools")
		const offered: Array<ReadonlyArray<string>> = []
		const prompts: Array<string> = []
		const models = makeScriptedPiModels(async (model, context) => {
			offered.push(
				context.messages.flatMap((message) =>
					message.role === "system" ? (message.toolsAdded ?? []).map(({ name }) => name) : [],
				),
			)
			prompts.push(extractSystemText(context))
			return makeAssistantReply(model, null, "ok", 4, 2)
		})
		const declared = ["subagent_start", "subagent_wait"].map((name) => ({
			name,
			description: `The ${name} tool.`,
			parameters: { type: "object" as const, properties: {} },
		}))

		const session = await Effect.runPromise(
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
				workspace: () => ({
					declarations: async () => declared,
					enter: async () => true,
					call: async () => ({ content: [], isError: false }),
					saveToolResultFiles: async () => true,
					writeScriptOutput: async () => undefined,
				}),
				codeMode: () => ({ execute: async () => undefined }),
				usage: { begin: async () => undefined, settle: async () => undefined },
			}),
		)

		try {
			const turn = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Delegate.",
					subagents: { maxConcurrent: 2 },
				}),
			)
			expect(turn.ok).toBe(true)
			expect(offered[0]).toContain("subagent_start")
			expect(offered[0]).toContain("subagent_wait")
			expect(offered[0]).not.toContain("subagent")
			expect(prompts[0]).toContain("subagent_start starts a subagent as a session of its own")
		} finally {
			fakeDo.close()
		}
	})

	it("skips workspace.enter on repliesOnly turns while still recording ADMITTED_EXECUTION", async () => {
		const fakeDo = createMinimalDoState("sess_replies_only_enter")
		const models = makeScriptedPiModels(async (model) =>
			makeAssistantReply(model, null, "ok", 4, 2),
		)
		const enterTurns: Array<number> = []
		const usageBeginTurns: Array<number> = []

		const session = await Effect.runPromise(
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
				workspace: () => ({
					declarations: async () => [],
					enter: async (turn) => {
						enterTurns.push(turn)
						return true
					},
					call: async () => ({ content: [], isError: false }),
					saveToolResultFiles: async () => true,
					writeScriptOutput: async () => undefined,
				}),
				codeMode: () => ({ execute: async () => undefined }),
				usage: {
					begin: async (input) => {
						usageBeginTurns.push(input.turn)
					},
					settle: async () => undefined,
				},
			}),
		)

		try {
			const turn1 = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					repliesOnly: true,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "hello replies_only",
				}),
			)
			expect(turn1.ok).toBe(true)
			expect(enterTurns).toEqual([])
			expect(fakeDo.state.storage.kv.get("workspace-execution")).toEqual({
				turn: 1,
				operationId: "turn:1",
				segment: 1,
			})
			expect(usageBeginTurns).toEqual([1])

			const turn2 = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:2",
					unpublishedOperationIds: [],
					turn: 2,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "hello workspace",
				}),
			)
			expect(turn2.ok).toBe(true)
			expect(enterTurns).toEqual([2])
			expect(fakeDo.state.storage.kv.get("workspace-execution")).toEqual({
				turn: 2,
				operationId: "turn:2",
				segment: 1,
			})
		} finally {
			fakeDo.close()
		}
	})

	it("moves a turn to its backup model when the first provider stays down, and starts the next turn on the first", async () => {
		const fakeDo = createMinimalDoState("sess_model_fallback")
		let down = true
		const asked: Array<string> = []
		const priced: Array<string> = []
		const models = makeScriptedPiModels(async (model, context) => {
			asked.push(model.id)
			if (down && model.id === "gpt-4o-mini") {
				const failed: AssistantMessage = {
					...makeAssistantReply(model, null, "", 0, 0),
					content: [],
					stopReason: "error",
					errorMessage: "529 Overloaded",
				}
				withProviderStatus(failed, 529)
				return failed
			}
			const last = context.messages.at(-1)
			return last?.role === "user" && down
				? {
						...makeAssistantReply(model, null, "", 4, 2),
						content: [
							{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
						],
						stopReason: "toolUse",
					}
				: makeAssistantReply(model, null, `from ${model.id}`, 4, 2)
		})
		const session = await Effect.runPromise(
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
				workspace: () => ({
					declarations: async () => [
						{
							name: "bash",
							description: "Runs a command.",
							parameters: { type: "object" as const, properties: {} },
						},
					],
					enter: async () => true,
					call: async () => ({ content: [{ type: "text", text: "a.txt" }], isError: false }),
					saveToolResultFiles: async () => true,
					writeScriptOutput: async () => undefined,
				}),
				codeMode: () => ({ execute: async () => undefined }),
				usage: {
					begin: async (input) => {
						priced.push(input.model)
					},
					settle: async () => undefined,
				},
			}),
		)
		const runTurn = (turn: number) =>
			Effect.runPromise(
				session.runTurn({
					operationId: `turn:${turn}`,
					unpublishedOperationIds: [],
					turn,
					provider: "openai",
					modelId: "gpt-4o-mini",
					fallbacks: [{ provider: "openai", modelId: "gpt-4.1" }],
					system: null,
					text: "List the files.",
				}),
			)
		try {
			const moved = await runTurn(1)
			expect(moved).toMatchObject({
				ok: true,
				reply: { text: "from gpt-4.1" },
				model_fallbacks: [
					{
						from: "openai/gpt-4o-mini",
						to: "openai/gpt-4.1",
						error_type: "model_overloaded_error",
					},
				],
			})
			// Two retries, then the rest of the turn on the backup without asking the first model again.
			expect(asked).toEqual(["gpt-4o-mini", "gpt-4o-mini", "gpt-4o-mini", "gpt-4.1", "gpt-4.1"])
			expect(priced).toEqual(asked)

			down = false
			const next = await runTurn(2)
			expect(next).toMatchObject({ ok: true, reply: { text: "from gpt-4o-mini" } })
			expect(next).not.toHaveProperty("model_fallbacks")
		} finally {
			fakeDo.close()
		}
	}, 20_000)
})
