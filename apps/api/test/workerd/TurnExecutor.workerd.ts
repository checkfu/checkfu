import { ModelUsage } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { HarnessCallFailed } from "../../src/HarnessCall.ts"
import { HarnessTurnOutcome } from "@checkfu/pi/session-protocol"
import {
	seenInMessages,
	turnExecutorLifecycleContract,
	turnExecutorParkedToolContract,
	turnOf,
} from "../TurnExecutorContract.ts"
import type { TurnExecutorService } from "../../src/Harness/TurnExecutor.ts"
import type { ExecutorFactory, ModelMove, ModelScript, Seen } from "../TurnExecutorContract.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import type { TurnProbe } from "./TurnExecutorFixture.ts"
import { apiAt, startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const fixture = {
	config: "apps/api/test/workerd/TurnExecutorFixture.stack.ts",
	stack: "TurnExecutorFixture",
	worker: "TurnExecutorTestWorker",
}

const piOpenAIModel = { harness: "pi", provider: "openai", modelId: TEST_MODEL } as const
const piAnthropicModel = {
	harness: "pi",
	provider: "anthropic",
	modelId: "claude-sonnet-4-6",
} as const

const models = [piOpenAIModel, piAnthropicModel] satisfies ReadonlyArray<ExecutorFactory["model"]>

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
	const move = answer(request.model ?? "", {
		...seen,
		toolResult: request.toolOutputs.at(-1) ?? null,
	})
	if ("held" in move) {
		void request.waitAborted.then(move.held)
		return { kind: "hold" }
	}
	if ("call" in move) {
		if (!request.toolNames.includes(move.call.name)) {
			throw new Error(`Pi did not advertise ${move.call.name}.`)
		}
		return {
			kind: "tool_call",
			name: move.call.name,
			callId: move.call.id,
			arguments: move.call.input,
		}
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

const contentBlocks = Schema.decodeUnknownOption(
	Schema.Array(
		Schema.Struct({
			type: Schema.String,
			content: Schema.optionalKey(Schema.Unknown),
		}),
	),
)
const textBlocks = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ text: Schema.String })))
const toolResultText = (content: unknown): string | null => {
	const parts = contentBlocks(content)
	const tool =
		parts._tag === "Some" ? parts.value.find(({ type }) => type === "tool_result") : undefined
	if (typeof tool?.content === "string") {
		return tool.content
	}
	const text = textBlocks(tool?.content)
	return text._tag === "Some" ? text.value.map((part) => part.text).join("\n") : null
}

const messages = () =>
	startScriptedMessagesServer(({ body, model }) => {
		const { messages } = messagesFor(body)
		const seen = seenInMessages(messages)
		const move = answer(model, {
			...seen,
			toolResult: toolResultText(messages.at(-1)?.content),
		})
		if ("held" in move) {
			return move
		}
		if ("call" in move) {
			return { tool: move.call.name, id: move.call.id, input: move.call.input }
		}
		return { text: move.reply }
	})

let provider: Awaited<ReturnType<typeof messages>>
let openAI: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>

beforeAll(async () => {
	provider = await messages()
	openAI = await startFakeOpenAIResponsesServer(openAIAnswer)
	worker = await startAlchemyDev(openAI.baseUrl, "http://127.0.0.1:1", undefined, {
		anthropicBaseUrl: provider.baseUrl,
		fixture,
	})
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await Promise.all([provider?.close(), openAI?.close()])
	}
}, 60_000)

const { apiFetch } = apiAt(() => worker.baseUrl)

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
				runtime: Schema.optionalKey(Schema.Literal("pi")),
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
	steerTurn: () => Effect.succeed("idle" as const),
	abortTurn: (conversation, operation, harness) =>
		Effect.asVoid(execute({ kind: "abort", conversation, operation, harness }, decodeAborted)),
	eraseConversation: () => Effect.die(new Error("This suite does not erase conversations")),
	forkConversation: () => Effect.die(new Error("This suite does not fork conversations")),
	changeContext: () => Effect.die(new Error("This suite does not change contexts")),
	toolEvents: () => Effect.die(new Error("This suite does not read tool events")),
	pauseUsage: (conversation, operation, pause, harness, segment) =>
		execute(
			{
				kind: "pauseUsage",
				conversation,
				operation,
				pause,
				harness,
				segment,
			},
			decodeUsage,
		),
	answerCall: (conversation, toolUseId, answer, harness) =>
		execute({ kind: "answer", conversation, toolUseId, answer, harness }, decodeDelivery),
}

const usageByProvider = new Map([
	["openai", { input: 12, output: 6 }],
	["anthropic", { input: 19, output: 7 }],
])

const backend = (model: ExecutorFactory["model"]): ExecutorFactory => ({
	model,
	providerStartTimeout: "30 seconds",
	parkedUsage: () => usageByProvider.get(model.provider) ?? { input: 12, output: 6 },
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
	describe(`${model.harness} (${model.provider}) turn executor in Workerd`, () => {
		for (const check of [...turnExecutorLifecycleContract, ...turnExecutorParkedToolContract]) {
			it(check.name, { tags: ["acceptance"], timeout: 60_000 }, () =>
				Effect.runPromise(
					Effect.scoped(
						check.check(
							backend(model),
							`sess_contract-${model.harness}-${model.provider}-${check.id}`,
						),
					),
				),
			)
		}
	})
}

it(
	"recovers a fenced turn and preserves a completed receipt when the Agent pin is unavailable",
	{ tags: ["acceptance"], timeout: 60_000 },
	() =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { executor, modelCalls } = yield* backend(piOpenAIModel).make(({ prompt }) => ({
						reply: prompt,
					}))
					const operation = turnOf(piOpenAIModel, 1, "available reply")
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
					// The run that measured the turn reported its timing; the recovered receipt reports none again.
					const { timing: _reported, ...receipt } = completed
					expect(yield* executor.recoverTurn(after, operation.operationId, null)).toEqual(receipt)
					expect(modelCalls()).toBe(1)
				}),
			),
		),
)
