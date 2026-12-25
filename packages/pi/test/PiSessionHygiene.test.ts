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

import { makeModelUsageRecorder } from "../src/Pi/ModelUsageCalls.ts"
import { makePiSession } from "../src/Pi/Session.ts"
import { makeTestObjectState } from "./helpers/DurableObjectState.ts"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { withProviderStatus } from "../src/Providers/ProviderFailures.ts"
import type { WorkerObjectState } from "../src/Protocol/Cloudflare.ts"
import {
	extractSystemText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

describe("PiSession turn setup", () => {
	it("offers a subagents turn the subagent session tools and their roster, and no in-turn subagent tool", async () => {
		const fakeDo = makeTestObjectState("sess_subagent_tools")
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
		const fakeDo = makeTestObjectState("sess_replies_only_enter")
		const models = makeScriptedPiModels(async (model) =>
			makeAssistantReply(model, null, "ok", 4, 2),
		)
		const enterTurns: Array<number> = []
		const usageBeginTurns: Array<number> = []
		const settledRequests: Array<string> = []
		fakeDo.state.storage.kv.put("pi-pending-model-receipt", {
			session_id: "sess_1",
			request_id: "cut-off-on-v0.0.1",
			usage_known: false,
			cost: { type: "unknown", micro_usd: null },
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
					settle: async ({ request_id }) => {
						settledRequests.push(request_id)
					},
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
			expect(settledRequests[0]).toBe("cut-off-on-v0.0.1")
			expect(fakeDo.state.storage.kv.get("pi-pending-model-receipt")).toBeUndefined()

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

	it.each(["waits for the session to answer", "waits to close an earlier request"])(
		"stops at once when its turn is stopped while it %s",
		async (waiting) => {
			const fakeDo = makeTestObjectState("sess_unreachable")
			let asked = 0
			const models = makeScriptedPiModels(async (model) => {
				asked++
				return makeAssistantReply(model, null, "ok", 4, 2)
			})
			let reach: () => void = () => undefined
			const reached = new Promise<void>((resolve) => {
				reach = resolve
			})
			const lost = new Error("The Durable Object was reset.")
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
						enter: async () => true,
						call: async () => ({ content: [], isError: false }),
						saveToolResultFiles: async () => true,
						writeScriptOutput: async () => undefined,
					}),
					codeMode: () => ({ execute: async () => undefined }),
					usage: makeModelUsageRecorder({
						begin: async (_input, signal) => {
							if (waiting === "waits for the session to answer") {
								reach()
								await new Promise((_resolve, reject) => {
									signal?.addEventListener("abort", () => {
										reject(lost)
									})
								})
							}
							throw lost
						},
						settle: () => {
							reach()
							return Effect.runPromise(Effect.never)
						},
					}),
				}),
			)

			try {
				const turn = Effect.runPromise(
					session.runTurn({
						operationId: "turn:1",
						unpublishedOperationIds: [],
						turn: 1,
						provider: "openai",
						modelId: "gpt-4o-mini",
						system: null,
						text: "hello",
					}),
				)
				await reached
				await Effect.runPromise(session.abortTurn("turn:1"))
				expect(await turn).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
				expect(asked).toBe(0)
			} finally {
				fakeDo.close()
			}
		},
	)

	it("ends as a stop, not as a failure, when the session says that the turn is over", async () => {
		const fakeDo = makeTestObjectState("sess_turn_over")
		let asked = 0
		const models = makeScriptedPiModels(async (model) => {
			asked++
			return makeAssistantReply(model, null, "ok", 4, 2)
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
					declarations: async () => [],
					enter: async () => true,
					call: async () => ({ content: [], isError: false }),
					saveToolResultFiles: async () => true,
					writeScriptOutput: async () => undefined,
				}),
				codeMode: () => ({ execute: async () => undefined }),
				usage: makeModelUsageRecorder({
					begin: () => Promise.resolve({ ok: false as const, turn_ended: true as const }),
					settle: () => Promise.resolve({ ok: true as const }),
				}),
			}),
		)
		try {
			const outcome = await Effect.runPromise(
				session.runTurn({
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "hello",
				}),
			)
			expect(outcome).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
			expect(asked).toBe(0)
		} finally {
			fakeDo.close()
		}
	})

	it("moves a turn to its backup model when the first provider stays down, and starts the next turn on the first", async () => {
		const fakeDo = makeTestObjectState("sess_model_fallback")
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

	it.each([
		{
			name: "a saved credential",
			saved: true,
			refused: "openai",
			origin:
				'The request used the saved provider credential pcred_mine; replace its key with "checkfu provider-credentials update" or POST /v1/provider_credentials/pcred_mine.',
		},
		{
			name: "the deployment's key",
			saved: false,
			refused: "openai",
			origin:
				"The request used the deployment's own key or settings for this provider, which the deployment's operator has to replace.",
		},
		{
			name: "the deployment's key of a backup model, with a saved credential for the first",
			saved: true,
			refused: "anthropic",
			origin:
				"The request used the deployment's own key or settings for this provider, which the deployment's operator has to replace.",
		},
	])(
		"says which key a provider refused: $name",
		async ({ saved, refused, origin }) => {
			const fakeDo = makeTestObjectState(`sess_refused_key_${saved}_${refused}`)
			const models = makeScriptedPiModels(async (model) => {
				const status = model.provider === refused ? 401 : 529
				const message: AssistantMessage = {
					...makeAssistantReply(model, null, "", 0, 0),
					content: [],
					stopReason: "error",
					errorMessage: `${status} ${status === 401 ? "invalid x-api-key" : "Overloaded"}`,
				}
				withProviderStatus(message, status)
				return message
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
					modelCredentials: { find: async () => ({}), fetch: () => fetch },
					workspace: () => ({
						declarations: async () => [],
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
				const outcome = await Effect.runPromise(
					session.runTurn({
						operationId: "turn:1",
						unpublishedOperationIds: [],
						turn: 1,
						provider: "openai",
						modelId: "gpt-4o-mini",
						...(saved ? { modelCredentialId: "pcred_mine" } : {}),
						...(refused === "openai"
							? {}
							: { fallbacks: [{ provider: "anthropic", modelId: "claude-sonnet-5-5" }] }),
						system: null,
						text: "Hello.",
					}),
				)
				expect(outcome).toMatchObject({
					ok: false,
					error: {
						error_type: "model_authentication_error",
						message: `${refused === "openai" ? "OpenAI" : "Anthropic"} returned 401: invalid x-api-key. ${origin}`,
					},
				})
			} finally {
				fakeDo.close()
			}
		},
		20_000,
	)

	it.each([
		{
			name: "asks the same model once more",
			capped: false,
			silent: 1,
			fallbacks: [],
			asked: ["gpt-4o-mini", "gpt-4o-mini"],
			outcome: { ok: true, reply: { text: "from gpt-4o-mini" } },
		},
		{
			name: "fails when the second request is silent too",
			capped: false,
			silent: 2,
			fallbacks: [],
			asked: ["gpt-4o-mini", "gpt-4o-mini"],
			outcome: {
				ok: false,
				error: {
					error_type: "model_stream_idle",
					message: expect.stringContaining("(2 attempts)"),
				},
			},
		},
		{
			name: "moves to the backup model",
			capped: false,
			silent: 1,
			fallbacks: [{ provider: "openai", modelId: "gpt-4.1" }],
			asked: ["gpt-4o-mini", "gpt-4.1"],
			outcome: {
				ok: true,
				reply: { text: "from gpt-4.1" },
				model_fallbacks: [
					{ from: "openai/gpt-4o-mini", to: "openai/gpt-4.1", error_type: "model_stream_idle" },
				],
			},
		},
		{
			name: "sends nothing more under a spend cap",
			capped: true,
			silent: 1,
			fallbacks: [],
			asked: ["gpt-4o-mini"],
			outcome: { ok: false, error: { error_type: "model_stream_idle" } },
		},
		{
			name: "sends nothing more under a spend cap, even with a backup model",
			capped: true,
			silent: 1,
			fallbacks: [{ provider: "openai", modelId: "gpt-4.1" }],
			asked: ["gpt-4o-mini"],
			outcome: { ok: false, error: { error_type: "model_stream_idle" } },
		},
	])(
		"when a model sends nothing, $name",
		async ({ capped, silent, fallbacks, asked, outcome }) => {
			const fakeDo = makeTestObjectState(
				`sess_silent_${silent}_${fallbacks.length}_${String(capped)}`,
			)
			const requests: Array<string> = []
			const begun: Array<string> = []
			const settled: Array<string> = []
			const models = makeScriptedPiModels((model) => {
				requests.push(model.id)
				return requests.length > silent
					? Promise.resolve(makeAssistantReply(model, null, `from ${model.id}`, 4, 2))
					: Effect.runPromise(Effect.never)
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
						declarations: async () => [],
						enter: async () => true,
						call: async () => ({ content: [], isError: false }),
						saveToolResultFiles: async () => true,
						writeScriptOutput: async () => undefined,
					}),
					codeMode: () => ({ execute: async () => undefined }),
					usage: {
						begin: async (input) => {
							begun.push(input.request_id)
							return capped ? "capped" : undefined
						},
						settle: async (input) => {
							settled.push(input.request_id)
							return undefined
						},
					},
				}),
			)
			try {
				expect(
					await Effect.runPromise(
						session.runTurn({
							operationId: "turn:1",
							unpublishedOperationIds: [],
							turn: 1,
							provider: "openai",
							modelId: "gpt-4o-mini",
							...(fallbacks.length === 0 ? {} : { fallbacks }),
							streamIdleTimeoutSeconds: 1,
							system: null,
							text: "Hello.",
						}),
					),
				).toMatchObject(outcome)
				expect(requests).toEqual(asked)
				expect(settled).toEqual(begun)
				expect(begun).toHaveLength(asked.length)
			} finally {
				fakeDo.close()
			}
		},
		20_000,
	)

	it.each([
		["sends it once under a spend cap", true, 1],
		["asks once more without one", false, 2],
	])(
		"when the summary of a compact gets no answer, %s",
		async (_, capped, asked) => {
			const fakeDo = makeTestObjectState(`sess_silent_summary_${String(capped)}`)
			let summaries = 0
			const models = makeScriptedPiModels((model, context) => {
				if (JSON.stringify(context.messages).includes("Keep the color.")) {
					summaries += 1
					return Effect.runPromise(Effect.never)
				}
				return Promise.resolve(makeAssistantReply(model, null, "Noted.", 4, 2))
			})
			const begun: Array<string> = []
			const settled: Array<string> = []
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
						enter: async () => true,
						call: async () => ({ content: [], isError: false }),
						saveToolResultFiles: async () => true,
						writeScriptOutput: async () => undefined,
					}),
					codeMode: () => ({ execute: async () => undefined }),
					usage: {
						begin: async (input) => {
							begun.push(input.request_id)
							return capped ? "capped" : undefined
						},
						settle: async (input) => {
							settled.push(input.request_id)
							return undefined
						},
					},
				}),
			)
			try {
				for (let turn = 1; turn <= 7; turn += 1) {
					await Effect.runPromise(
						session.runTurn({
							operationId: `turn:${turn}`,
							unpublishedOperationIds: [],
							turn,
							provider: "openai",
							modelId: "gpt-4o-mini",
							streamIdleTimeoutSeconds: 1,
							system: null,
							text: "filler words ".repeat(1200),
						}),
					)
				}
				const turns = begun.length
				const change = await Effect.runPromiseExit(
					session.changeContext({ _tag: "Compact", instructions: "Keep the color." }),
				)
				expect(change._tag).toBe("Failure")
				expect(summaries).toBe(asked)
				expect(begun.slice(turns)).toHaveLength(asked)
				expect(begun.slice(turns).every((id) => id.startsWith("compact_idle_"))).toBe(true)
				expect(settled).toEqual(begun)
			} finally {
				fakeDo.close()
			}
		},
		30_000,
	)

	it.each([
		["a tool that runs", "bash", { n: 1 }],
		["a tool that does not exist", "missing", { n: 1 }],
		["arguments the tool does not take", "bash", { n: "one" }],
	])(
		"ends a turn at the limit its request names, and the next turn at its own (%s)",
		async (_, name, args) => {
			const fakeDo = makeTestObjectState(`sess_tool_limit_${name}_${typeof args.n}`)
			let made = 0
			const session = await Effect.runPromise(
				makePiSession({
					state: fakeDo.state,
					providers: {
						forSession: () =>
							Effect.succeed({
								createModels: () =>
									makeScriptedPiModels(async (model) =>
										++made > 8
											? makeAssistantReply(model, null, "Done.", 1, 1)
											: {
													...makeAssistantReply(model, null, "", 1, 1),
													content: [
														{
															type: "toolCall",
															id: `call_${made}`,
															name,
															arguments: args,
														},
													],
													stopReason: "toolUse",
												},
									),
								pricingFor: () => ({ type: "unknown", reason: "price_unavailable" }) as const,
								checkCredentials: () => ({ ok: true }) as const,
							}),
					},
					workspace: () => ({
						declarations: async () => [
							{
								name: "bash",
								description: "Runs a command.",
								parameters: {
									type: "object" as const,
									properties: { n: { type: "number" as const } },
								},
							},
						],
						enter: async () => true,
						call: async () => ({ content: [{ type: "text", text: "a.txt" }], isError: false }),
						saveToolResultFiles: async () => true,
						writeScriptOutput: async () => undefined,
					}),
					codeMode: () => ({ execute: async () => undefined }),
					usage: { begin: async () => undefined, settle: async () => undefined },
				}),
			)
			const runTurn = (turn: number, maxToolCalls?: number) =>
				Effect.runPromise(
					session.runTurn({
						operationId: `turn:${turn}`,
						unpublishedOperationIds: [],
						turn,
						provider: "openai",
						modelId: "gpt-4o-mini",
						system: null,
						text: "Go on.",
						...(maxToolCalls === undefined ? {} : { maxToolCalls }),
					}),
				)
			try {
				expect(await runTurn(1, 3)).toMatchObject({
					ok: true,
					reply: {
						text: expect.stringContaining("limit of 3 tool calls"),
						stop_reason: { type: "tool_limit" },
					},
				})
				expect(await runTurn(2)).toMatchObject({ ok: true, reply: { text: "Done." } })
			} finally {
				fakeDo.close()
			}
		},
		20_000,
	)
})
