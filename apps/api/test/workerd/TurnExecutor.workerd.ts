import { ModelUsage } from "@checkfu/sdk/Schemas"
import { CustomHarnessRequest } from "@checkfu/sdk/CustomHarness"
import type { CustomHarnessResponse } from "@checkfu/sdk/CustomHarness"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { once } from "node:events"
import { createServer } from "node:http"
import { text as requestText } from "node:stream/consumers"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { HarnessCallFailed } from "../../src/HarnessCall.ts"
import { HarnessTurnOutcome } from "../../src/Harness/TurnContract.ts"
import {
	seenInMessages,
	turnExecutorLifecycleContract,
	turnExecutorParkedToolContract,
	turnOf,
} from "../TurnExecutorContract.ts"
import type { TurnExecutorService } from "../../src/Harness/TurnExecutor.ts"
import type { ExecutorFactory, ModelMove, ModelScript, Seen } from "../TurnExecutorContract.ts"
import { codexToolOutputs, startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import {
	aliasOf,
	modelToolName,
	readVendorRequest,
	vendorToolAnswer,
} from "./HarnessProductMessages.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import type { TurnProbe } from "./TurnExecutorFixture.ts"
import { apiAt, startAlchemyDev } from "./WorkerdStack.ts"

const fixture = {
	config: "apps/api/test/workerd/TurnExecutorFixture.stack.ts",
	stack: "TurnExecutorFixture",
	worker: "TurnExecutorTestWorker",
}

const customModel = {
	harness: "custom",
	provider: "custom",
	modelId: "fixture-custom-model",
} as const
const codexModel = { harness: "codex", provider: "openai", modelId: "gpt-5.4" } as const
const claudeModel = {
	harness: "claude-code",
	provider: "anthropic",
	modelId: "claude-sonnet-4-6",
} as const

const models = [
	{ harness: "deepseek", provider: "deepseek", modelId: "deepseek-flash" },
	{ harness: "opencode", provider: "anthropic", modelId: "claude-sonnet-5-5" },
	codexModel,
	claudeModel,
	{ harness: "antigravity", provider: "openrouter", modelId: "deepseek/deepseek-v4.1-flash" },
	{ harness: "grok-build", provider: "openrouter", modelId: "deepseek/deepseek-v4.1-flash" },
	customModel,
] satisfies ReadonlyArray<ExecutorFactory["model"]>

interface ObservedScript {
	readonly answer: ModelScript
	calls: number
	holding: boolean
	released: boolean
}

const scripts = new Map<string, ObservedScript>()

const answer = (model: string, seen: Seen) => {
	const observer = scripts.get(model)
	if (observer === undefined) {
		throw new Error(`No turn contract script for model ${model}.`)
	}
	observer.calls += 1
	const move: ModelMove = observer.answer(seen)
	if ("hold" in move) {
		observer.holding = true
		return {
			held: () => {
				observer.released = true
			},
		}
	}
	return move
}

const openAIAnswer = (request: RecordedOpenAIRequest): FakeOpenAIAction => {
	const seen = seenInMessages(request.messages.map(({ role, text }) => ({ role, content: text })))
	// The App Server prepends its workspace context as a user message.
	const first = seen.dialogue[0]
	const hasEnvironmentContext =
		first?.role === "user" &&
		first.text.startsWith("<environment_context>") &&
		first.text.trimEnd().endsWith("</environment_context>")
	const dialogue = hasEnvironmentContext ? seen.dialogue.slice(1) : seen.dialogue
	const move = answer(request.model ?? "", {
		...seen,
		dialogue,
		toolResult: codexToolOutputs(request).at(-1) ?? null,
	})
	if ("held" in move) {
		void request.waitAborted.then(move.held)
		return { kind: "hold" }
	}
	if ("call" in move) {
		const name = request.toolNames.find((tool) => aliasOf(tool) === move.call.name)
		if (name === undefined) {
			throw new Error(`Codex did not advertise ${move.call.name}.`)
		}
		return { kind: "tool_call", name, callId: move.call.id, arguments: move.call.input }
	}
	return { kind: "reply", text: move.reply }
}

const messagesFor = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
		}),
	),
)

const nativeBlocks = Schema.decodeUnknownOption(
	Schema.Array(
		Schema.Struct({
			type: Schema.String,
			content: Schema.optionalKey(Schema.Unknown),
		}),
	),
)
const textBlocks = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ text: Schema.String })))
const nativeResult = (content: unknown): string | null => {
	const parts = nativeBlocks(content)
	const tool =
		parts._tag === "Some" ? parts.value.find(({ type }) => type === "tool_result") : undefined
	if (typeof tool?.content === "string") {
		return tool.content
	}
	const text = textBlocks(tool?.content)
	return text._tag === "Some" ? text.value.map((part) => part.text).join("\n") : null
}

const messages = () =>
	startScriptedMessagesServer(({ body, model, path }) => {
		if (path?.endsWith("/chat/completions")) {
			const request = readVendorRequest(body)
			if (request === undefined) {
				return { text: "Fixture auxiliary reply." }
			}
			const { task, history, completed_tool_calls } = request.prompt
			const move = answer(model, {
				prompt: task,
				dialogue: history,
				toolResult: completed_tool_calls.at(-1)?.result ?? null,
			})
			if (request.grok) {
				const observation = {
					task,
					discovered: request.discovered,
					historyLength: history.length,
					completedCalls: completed_tool_calls.length,
					reply: "call" in move ? move.call.name : "held" in move ? "hold" : "text",
				}
				process.stderr.write(`[scripted provider request] ${JSON.stringify(observation)}\n`)
			}
			if ("held" in move) {
				return move
			}
			if ("call" in move) {
				return vendorToolAnswer(request, {
					tool: move.call.name,
					id: move.call.id,
					input: move.call.input,
				})
			}
			return { text: move.reply }
		}
		const { messages } = messagesFor(body)
		const seen = seenInMessages(messages)
		const claude = model === claudeModel.modelId
		// The Claude SDK inserts reminders before the user's text in the same message.
		const prompt = claude
			? seen.prompt.replace(/^(?:<system-reminder>[\s\S]*?<\/system-reminder>\n*)+/u, "")
			: seen.prompt
		const move = answer(model, {
			...seen,
			prompt,
			toolResult: nativeResult(messages.at(-1)?.content),
		})
		if ("held" in move) {
			return move
		}
		if ("call" in move) {
			if (claude) {
				const tool = modelToolName(body, move.call.name, true)
				if (tool === undefined) {
					throw new Error(`Claude Code did not advertise ${move.call.name}.`)
				}
				return { tool, id: `toolu_${move.call.id}`, input: move.call.input }
			}
			return { tool: move.call.name, id: move.call.id, input: move.call.input }
		}
		return { text: move.reply }
	})

const decodeStep = Schema.decodeUnknownSync(Schema.fromJsonString(CustomHarnessRequest), {
	onExcessProperty: "error",
})

const customSteps = async () => {
	const token = "fixture-turn-executor-auth"
	const server = createServer((request, response) => {
		void (async () => {
			if (
				request.method !== "POST" ||
				request.url !== "/step" ||
				request.headers.authorization !== `Bearer ${token}`
			) {
				response.writeHead(401).end()
				return
			}
			const step = decodeStep(await requestText(request))
			const move = answer(step.model, {
				prompt: step.input,
				dialogue: step.history.flatMap(({ user, assistant }) => [
					{ role: "user", text: user },
					{ role: "assistant", text: assistant },
				]),
				toolResult: step.tool_results.at(-1)?.text ?? null,
			})
			if ("held" in move) {
				response.once("close", move.held)
				return
			}
			const result: CustomHarnessResponse =
				"call" in move
					? {
							version: 1,
							type: "tool_call",
							id: move.call.id,
							name: move.call.name,
							arguments: move.call.input,
						}
					: { version: 1, type: "reply", text: move.reply }
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
		})().catch(() => response.writeHead(400).end())
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("The scripted custom harness has no address.")
	}
	return {
		registration: { url: `http://127.0.0.1:${address.port}/step`, token },
		close: () => {
			server.closeAllConnections()
			return new Promise<void>((resolve) => {
				server.close(() => resolve())
			})
		},
	}
}

let provider: Awaited<ReturnType<typeof messages>>
let openAI: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let custom: Awaited<ReturnType<typeof customSteps>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>

beforeAll(async () => {
	provider = await messages()
	openAI = await startFakeOpenAIResponsesServer(openAIAnswer)
	custom = await customSteps()
	worker = await startAlchemyDev(openAI.baseUrl, "http://127.0.0.1:1", undefined, {
		anthropicBaseUrl: provider.baseUrl,
		deepSeekBaseUrl: provider.baseUrl,
		openRouterBaseUrl: provider.baseUrl,
		customHarness: custom.registration,
		fixture,
	})
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await Promise.all([provider?.close(), openAI?.close(), custom?.close()])
	}
}, 60_000)

const { apiFetch, apiJson } = apiAt(() => worker.baseUrl)

const execute = <A>(probe: TurnProbe, decode: (input: unknown) => A) =>
	Effect.tryPromise({
		try: async (signal) => {
			const response = await apiFetch("/turn", {
				method: "POST",
				body: probe,
				signal,
			})
			if (!response.ok) {
				await response.body?.cancel()
				throw new Error(`Turn executor Worker returned HTTP ${response.status}.`)
			}
			return decode(await response.json())
		},
		catch: (cause) => new HarnessCallFailed({ cause }),
	})

const decodeOutcome = Schema.decodeUnknownSync(HarnessTurnOutcome)
const [Reply, Failure, Pause] = HarnessTurnOutcome.members
const decodeRecovery = Schema.decodeUnknownSync(
	Schema.NullOr(
		Schema.Union([
			Reply,
			Failure,
			Pause.mapFields((fields) => ({
				...fields,
				runtime: Schema.optionalKey(Schema.Literals(["pi", "alternate"])),
			})),
		]),
	),
)
const decodeAborted = Schema.decodeUnknownSync(Schema.Literal(true))
const decodeUsage = Schema.decodeUnknownSync(ModelUsage)
const decodeDelivery = Schema.decodeUnknownSync(Schema.Literals(["delivered", "gone"]))

const executor: TurnExecutorService = {
	runTurn: (conversation, request) =>
		execute({ kind: "run", conversation, request }, decodeOutcome),
	recoverTurn: (conversation, operation, harness, segment) =>
		execute(
			{
				kind: "recover",
				conversation,
				operation,
				harness,
				...(segment === undefined ? {} : { segment }),
			},
			decodeRecovery,
		),
	abortTurn: (conversation, operation, harness) =>
		Effect.asVoid(execute({ kind: "abort", conversation, operation, harness }, decodeAborted)),
	pauseUsage: (conversation, operation, pause, harness, segment) =>
		execute(
			{
				kind: "pauseUsage",
				conversation,
				operation,
				pause,
				harness,
				...(segment === undefined ? {} : { segment }),
			},
			decodeUsage,
		),
	answerCall: (conversation, toolUseId, answer, harness) =>
		execute({ kind: "answer", conversation, toolUseId, answer, harness }, decodeDelivery),
}

const scriptedMessagesUsage = { input: 19, output: 7 }

const usageByHarness = new Map([
	["custom", { input: 0, output: 0 }],
	["codex", { input: 12, output: 6 }],
])

const backend = (model: ExecutorFactory["model"]): ExecutorFactory => ({
	model,
	providerStartTimeout: "30 seconds",
	...(model.harness === "grok-build"
		? {
				// The vendor discovers Checkfu's MCP tools before invoking the one requested.
				parkedModelCalls: 2,
				parkedUsage: {
					input: 2 * scriptedMessagesUsage.input,
					output: 2 * scriptedMessagesUsage.output,
				},
				resumedUsage: scriptedMessagesUsage,
			}
		: { parkedUsage: usageByHarness.get(model.harness) ?? scriptedMessagesUsage }),
	make: (answer) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const observed: ObservedScript = { answer, calls: 0, holding: false, released: false }
				scripts.set(model.modelId, observed)
				return {
					executor,
					modelCalls: () => observed.calls,
					holding: () => observed.holding,
					holdReleased: () => observed.released,
				}
			}),
			() => Effect.sync(() => scripts.delete(model.modelId)),
		),
})

for (const model of models) {
	describe(`${model.harness} turn executor in Workerd`, () => {
		for (const check of [...turnExecutorLifecycleContract, ...turnExecutorParkedToolContract]) {
			it(
				check.name,
				{ tags: ["acceptance", `${model.harness}-turn-executor`], timeout: 60_000 },
				({ task }) => {
					Object.assign(task.meta, { contractClause: check.id })
					return Effect.runPromise(
						Effect.scoped(
							check.check(backend(model), `sess_contract-${model.harness}-${check.id}`),
						),
					)
				},
			)
		}
	})
}

for (const mode of ["cold", "warm", "idle-close", "cold-catalog", "persistent-catalog"] as const) {
	it(
		`repairs OpenCode receipt and lifecycle work on physical alarms (${mode})`,
		{ tags: ["acceptance", "opencode-receipt-alarm"], timeout: 60_000 },
		async () => {
			const path = `/opencode-receipt/${mode}`
			const started = await apiJson(path, { method: "POST" })
			expect(started.status).toBe(200)
			const snapshot = async () => {
				const result = await apiJson<{
					readonly alarms: number
					readonly jobs: ReadonlyArray<string>
					readonly nextAlarm: number | null
				}>(path)
				expect(result.status).toBe(200)
				return result.body
			}
			const settlements =
				mode === "idle-close"
					? []
					: [
							{ receipt: started.body, fromJob: false },
							{ receipt: started.body, fromJob: true },
						]
			if (mode === "cold-catalog" || mode === "persistent-catalog") {
				await expect
					.poll(
						async () => {
							const state = await snapshot()
							return {
								...state,
								fallbackScheduled: state.nextAlarm !== null && state.nextAlarm > Date.now(),
								wakeScheduled: state.jobs.includes("opencode-wake:ses_root"),
							}
						},
						{ timeout: 12_000 },
					)
					.toMatchObject({
						catalogBeforeSettlement: false,
						errors: [],
						fallbackScheduled: true,
						pending: false,
						modelStarts: 0,
						settlements,
						toolDiscoveries: 1,
						wakeScheduled: true,
					})
				if (mode === "persistent-catalog") {
					return
				}
			}
			await expect
				.poll(
					async () => {
						const state = await snapshot()
						expect(state.alarms).toBeGreaterThan(0)
						expect(state.jobs).not.toContain("checkfu-opencode-receipt-recovery")
						return state
					},
					{ timeout: mode === "cold-catalog" ? 45_000 : 15_000 },
				)
				.toMatchObject({
					errors: [],
					...(mode === "cold-catalog" ? {} : { jobs: [] }),
					pending: false,
					modelStarts: 0,
					toolDiscoveries: mode === "cold-catalog" ? 2 : 0,
					settlements,
				})
		},
	)
}

it(
	"recovers a fenced turn and preserves a completed receipt when the Agent pin is unavailable",
	{ tags: ["acceptance", "turn-executor-pin-outage"], timeout: 60_000 },
	() =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { executor, modelCalls } = yield* backend(customModel).make(({ prompt }) => ({
						reply: prompt,
					}))
					const operation = turnOf(customModel, 1, "available reply")
					const before = "sess_contract-before-submission"
					const after = "sess_contract-after-completion"
					const interrupted = { ok: false, error: { _tag: "TurnInterrupted" } }
					expect(yield* executor.recoverTurn(before, operation.operationId, null)).toBeNull()
					yield* executor.abortTurn(before, operation.operationId, null)
					expect(yield* executor.recoverTurn(before, operation.operationId, null)).toEqual(
						interrupted,
					)
					expect(yield* executor.runTurn(before, operation)).toEqual(interrupted)
					expect(modelCalls()).toBe(0)

					const completed = yield* executor.runTurn(after, operation)
					expect(completed).toMatchObject({ ok: true, reply: { text: "available reply" } })
					yield* executor.abortTurn(after, operation.operationId, null)
					expect(yield* executor.recoverTurn(after, operation.operationId, null)).toEqual(completed)
					expect(modelCalls()).toBe(1)
				}),
			),
		),
)
