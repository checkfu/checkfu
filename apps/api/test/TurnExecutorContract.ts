import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { isDeepStrictEqual } from "node:util"
import * as Data from "effect/Data"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Scope from "effect/Scope"
import type { HarnessCallFailed } from "../src/HarnessCall.ts"
import type { TurnExecutorService } from "../src/Harness/TurnExecutor.ts"
import type { HarnessTurnOutcome, HarnessTurnRequest } from "@checkfu/pi/session-protocol"

class ContractBroken extends Data.TaggedError("ContractBroken")<{
	readonly message: string
}> {}

export type ModelMove =
	| { readonly reply: string }
	| {
			readonly call: {
				readonly id: string
				readonly name: string
				readonly input: Readonly<Record<string, string>>
			}
	  }
	| { readonly hold: true }

export interface Seen {
	readonly prompt: string
	readonly dialogue: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>
	readonly toolResult: string | null
}

type Message = { readonly role: string; readonly content: unknown }

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content
					.map((part: { readonly type?: string; readonly text?: string }) =>
						part.type === "text" ? (part.text ?? "") : "",
					)
					.join("")
			: ""

export const seenInMessages = (messages: ReadonlyArray<Message>): Seen => {
	const last = messages.at(-1)
	const dialogue = messages.flatMap<Seen["dialogue"][number]>(({ role, content }) =>
		role === "user" || role === "assistant" ? [{ role, text: textOf(content) }] : [],
	)
	const prompt = dialogue.findLast((message) => message.role === "user")
	return {
		dialogue,
		prompt: prompt?.text ?? "",
		toolResult: last?.role === "toolResult" ? textOf(last.content) : null,
	}
}

export type ModelScript = (seen: Seen) => ModelMove

export type LifecycleExecutor = Pick<TurnExecutorService, "runTurn" | "recoverTurn" | "abortTurn">

interface ExecutorUnderTest<Executor extends LifecycleExecutor> {
	readonly executor: Executor
	readonly modelCalls: () => number
	readonly holding: () => boolean
	readonly holdReleased: () => boolean
}

export interface ExecutorFactory<Executor extends LifecycleExecutor = TurnExecutorService> {
	readonly parkedUsage?: (providerRequests: number) => typeof scriptedToolUsage
	readonly resumedUsage?: typeof scriptedToolUsage
	readonly model: Pick<HarnessTurnRequest, "provider" | "modelId"> & {
		readonly harness: AgentHarness
	}
	readonly providerStartTimeout?: Duration.Input
	readonly make: (
		script: ModelScript,
	) => Effect.Effect<ExecutorUnderTest<Executor>, never, Scope.Scope>
}

export const scriptedToolUsage = { input: 3, output: 5 }

interface TurnExecutorClause<Executor extends LifecycleExecutor> {
	readonly id: string
	readonly name: string
	readonly check: (
		make: ExecutorFactory<Executor>,
		conversation: string,
	) => Effect.Effect<void, ContractBroken | HarnessCallFailed, Scope.Scope>
}

const holds = (condition: boolean, message: string): Effect.Effect<void, ContractBroken> =>
	condition ? Effect.void : Effect.fail(new ContractBroken({ message }))

const show = (value: unknown) => JSON.stringify(value)

// A turn's timing is reported by the run that measured it; recovering or rerunning it reports none again.
const withoutTiming = (outcome: HarnessTurnOutcome | null) => {
	if (outcome === null) {
		return null
	}
	const { timing: _reported, ...rest } = outcome
	return rest
}
const reportsNoTiming = (outcome: HarnessTurnOutcome | null) =>
	outcome === null || outcome.timing === undefined

const LOOKUP = {
	type: "custom",
	name: "lookup_order",
	description: "Looks an order up by its number.",
	input_schema: {
		type: "object",
		properties: { order: { type: "string" } },
		required: ["order"],
	},
}

export const turnOf = (
	model: ExecutorFactory["model"],
	turn: number,
	text: string,
	tools?: ReadonlyArray<unknown>,
): HarnessTurnRequest => ({
	...model,
	operationId: `turn:${turn}`,
	turn,
	system: null,
	text,
	unpublishedOperationIds: [],
	...(tools === undefined ? {} : { tools: JSON.stringify(tools) }),
})

const replies = (outcome: HarnessTurnOutcome, text: string) =>
	holds(
		outcome.ok === true &&
			outcome.reply.text === text &&
			outcome.reply.stop_reason.type === "end_turn",
		`expected a finished turn replying ${show(text)}, got ${show(outcome)}`,
	)

const echo: ModelScript = ({ prompt, toolResult }) =>
	toolResult === null ? { reply: `you said ${prompt}` } : { reply: `saw ${toolResult}` }

const callsLookup: ModelScript = ({ toolResult }) =>
	toolResult === null
		? { call: { id: "call_lookup", name: LOOKUP.name, input: { order: "7" } } }
		: { reply: `saw ${toolResult}` }

const paused = (outcome: HarnessTurnOutcome) =>
	Effect.gen(function* () {
		if (outcome.ok !== "paused") {
			return yield* new ContractBroken({ message: `expected a paused turn, got ${show(outcome)}` })
		}
		return outcome.calls
	})

const until = (observed: () => boolean): Effect.Effect<void> =>
	Effect.suspend(() =>
		observed() ? Effect.void : Effect.andThen(Effect.sleep("20 millis"), until(observed)),
	)

const within = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
	duration: Duration.Input,
	message: string,
): Effect.Effect<A, E | ContractBroken, R> =>
	Effect.timeoutOrElse(effect, {
		duration,
		orElse: () => Effect.fail(new ContractBroken({ message })),
	})

export const turnExecutorLifecycleContract: ReadonlyArray<TurnExecutorClause<LifecycleExecutor>> = [
	{
		id: "finish",
		name: "a turn finishes with the model's reply",
		check: ({ make, model }, conversation) =>
			Effect.gen(function* () {
				const { executor } = yield* make(echo)
				yield* replies(
					yield* executor.runTurn(conversation, turnOf(model, 1, "hello")),
					"you said hello",
				)
			}),
	},
	{
		id: "recover",
		name: "a finished turn is recovered by its operation id, and an unknown one is not",
		check: ({ make, model }, conversation) =>
			Effect.gen(function* () {
				const { executor, modelCalls } = yield* make((seen) =>
					seen.prompt === "other" && seen.dialogue.some(({ text }) => text.includes("hello"))
						? { reply: "unexpected dialogue from another conversation" }
						: echo(seen),
				)
				const ran = yield* executor.runTurn(conversation, turnOf(model, 1, "hello"))
				yield* replies(ran, "you said hello")
				const beforeFirstRecovery = modelCalls()
				const recovered = yield* executor.recoverTurn(conversation, "turn:1", model.harness)
				yield* holds(
					isDeepStrictEqual(withoutTiming(recovered), withoutTiming(ran)) &&
						reportsNoTiming(recovered),
					`recovering turn:1 returned ${show(recovered)}, not what it ran: ${show(ran)}`,
				)
				const other = `${conversation}-other`
				yield* holds(
					(yield* executor.recoverTurn(other, "turn:1", model.harness)) === null,
					"another conversation recovered a turn it did not run",
				)
				yield* holds(
					modelCalls() === beforeFirstRecovery,
					"recovering the original operation sent another model request",
				)
				const otherOutcome = yield* executor.runTurn(other, turnOf(model, 1, "other"))
				yield* replies(otherOutcome, "you said other")
				const beforeScopedRecovery = modelCalls()
				yield* holds(
					isDeepStrictEqual(
						withoutTiming(yield* executor.recoverTurn(conversation, "turn:1", model.harness)),
						withoutTiming(ran),
					) &&
						isDeepStrictEqual(
							withoutTiming(yield* executor.recoverTurn(other, "turn:1", model.harness)),
							withoutTiming(otherOutcome),
						),
					"equal operation IDs returned the wrong conversation's outcome",
				)
				const unknown = yield* executor.recoverTurn(conversation, "turn:9", model.harness)
				yield* holds(unknown === null, `an unknown operation recovered as ${show(unknown)}`)
				yield* holds(
					modelCalls() === beforeScopedRecovery,
					"recovering completed or unknown operations sent another model request",
				)
			}),
	},
	{
		id: "replay",
		name: "running an operation again returns its outcome without asking the model again",
		check: ({ make, model }, conversation) =>
			Effect.gen(function* () {
				const { executor, modelCalls } = yield* make(echo)
				const first = yield* executor.runTurn(conversation, turnOf(model, 1, "hello"))
				yield* replies(first, "you said hello")
				const calls = modelCalls()
				const again = yield* executor.runTurn(conversation, turnOf(model, 1, "hello"))
				yield* holds(
					isDeepStrictEqual(withoutTiming(again), withoutTiming(first)) && reportsNoTiming(again),
					`the rerun returned ${show(again)}`,
				)
				yield* holds(
					modelCalls() === calls,
					`the rerun asked the model ${modelCalls() - calls} more time(s)`,
				)
			}),
	},
	{
		id: "conversation-history",
		name: "turns of one conversation see what earlier turns said",
		check: ({ make, model }, conversation) =>
			Effect.gen(function* () {
				const { executor } = yield* make(({ prompt, dialogue }) => {
					if (prompt === "one") {
						return { reply: "you said one" }
					}
					const [user, assistant] = dialogue
					return {
						reply: `earlier ${user?.role} said "${user?.text}" and ${assistant?.role} said "${assistant?.text}"`,
					}
				})
				yield* replies(
					yield* executor.runTurn(conversation, turnOf(model, 1, "one")),
					"you said one",
				)
				yield* replies(
					yield* executor.runTurn(conversation, turnOf(model, 2, "two")),
					'earlier user said "one" and assistant said "you said one"',
				)
				const first = yield* executor.recoverTurn(conversation, "turn:1", model.harness)
				yield* holds(
					first?.ok === true && first.reply.text === "you said one",
					`turn:1 no longer recovers as it finished: ${show(first)}`,
				)
			}),
	},
	{
		id: "interrupt",
		name: "aborting a running turn ends it as interrupted",
		check: ({ make, model, providerStartTimeout = "10 seconds" }, conversation) =>
			Effect.gen(function* () {
				const input = "wait"
				// Hold the main turn while auxiliary requests such as session titles finish normally.
				const under = yield* make(({ prompt }) =>
					prompt === input ? { hold: true } : { reply: "Fixture auxiliary reply." },
				)
				const running = yield* Effect.forkScoped(
					under.executor.runTurn(conversation, turnOf(model, 1, input)),
				)
				yield* within(
					until(under.holding),
					providerStartTimeout,
					"the primary provider request did not start",
				)
				yield* within(
					under.executor.abortTurn(conversation, "turn:1", model.harness),
					"10 seconds",
					"the executor did not acknowledge abort",
				)
				const outcome = yield* within(
					Fiber.join(running),
					"10 seconds",
					"the interrupted turn did not settle",
				)
				yield* holds(
					outcome.ok === false && outcome.error._tag === "TurnInterrupted",
					`expected the aborted turn to end interrupted, got ${show(outcome)}`,
				)
				yield* within(
					until(under.holdReleased),
					"10 seconds",
					"the primary provider connection stayed open",
				)
				const calls = under.modelCalls()
				const recovered = yield* under.executor.recoverTurn(conversation, "turn:1", model.harness)
				yield* holds(
					recovered?.ok === false && recovered.error._tag === "TurnInterrupted",
					`expected recovery to retain interruption, got ${show(recovered)}`,
				)
				yield* holds(
					under.modelCalls() === calls,
					`recovering the interruption sent ${under.modelCalls() - calls} additional model requests`,
				)
			}),
	},
]

export const turnExecutorParkedToolContract: ReadonlyArray<
	TurnExecutorClause<TurnExecutorService>
> = [
	{
		id: "tool-continuation",
		name: "a call to a custom tool parks the turn until the caller answers with its result",
		check: (
			{ make, model, parkedUsage = () => scriptedToolUsage, resumedUsage = parkedUsage(1) },
			conversation,
		) =>
			Effect.gen(function* () {
				const { executor, modelCalls } = yield* make(callsLookup)
				const request = turnOf(model, 1, "look up order 7", [LOOKUP])
				const calls = yield* paused(yield* executor.runTurn(conversation, request))
				const call = calls[0]
				yield* holds(
					calls.length === 1 &&
						call?.awaits === "result" &&
						call.name === LOOKUP.name &&
						call.input["order"] === "7",
					`expected one parked lookup_order call for order 7, got ${show(calls)}`,
				)
				const beforeResume = modelCalls()
				yield* holds(beforeResume > 0, "the tool pause had no observed provider request")
				const expected = parkedUsage(beforeResume)
				const usage = yield* executor.pauseUsage(
					conversation,
					"turn:1",
					call?.tool_use_id ?? "",
					model.harness,
					1,
				)
				yield* holds(
					usage.input_tokens === expected.input && usage.output_tokens === expected.output,
					`the pause reported usage ${show(usage)}, expected ${show(expected)} from ${beforeResume} provider requests`,
				)
				const replay = yield* executor.recoverTurn(conversation, "turn:1", model.harness, 1)
				yield* holds(
					replay?.ok === "paused" &&
						replay.pause_usage?.input_tokens === expected.input &&
						replay.pause_usage.output_tokens === expected.output,
					`recovering the same Session span lost usage ${show(replay)}`,
				)
				yield* holds(modelCalls() === beforeResume, "replaying a pause sent another model request")
				const delivered = yield* executor.answerCall(
					conversation,
					call?.tool_use_id ?? "",
					{
						type: "result",
						text: "order 7 shipped",
						is_error: false,
					},
					model.harness,
				)
				yield* holds(delivered === "delivered", `answering the parked call returned ${delivered}`)
				const resumed = yield* executor.recoverTurn(conversation, "turn:1", model.harness, 2)
				if (resumed === null) {
					return yield* new ContractBroken({ message: "the successor could not recover its turn" })
				}
				yield* replies(resumed, "saw order 7 shipped")
				yield* holds(
					resumed.ok === true &&
						resumed.reply.input_tokens === resumedUsage.input &&
						resumed.reply.output_tokens === resumedUsage.output,
					`the successor counted usage outside its span ${show(resumed)}`,
				)
				yield* holds(
					modelCalls() === beforeResume + 1,
					"continuation did not make exactly one additional model request",
				)
				yield* holds(
					(yield* executor.recoverTurn(conversation, "turn:1", model.harness, 1))?.ok === "paused",
					"recovering the completed predecessor lost its sealed pause",
				)
			}),
	},
	{
		id: "tool-conversation-scope",
		name: "a call can only be answered in the conversation where it is parked",
		check: ({ make, model }, conversation) =>
			Effect.gen(function* () {
				const { executor, modelCalls } = yield* make(callsLookup)
				const request = turnOf(model, 1, "look up order 7", [LOOKUP])
				const [call] = yield* paused(yield* executor.runTurn(conversation, request))
				if (call === undefined) {
					return yield* new ContractBroken({
						message: "the source conversation did not park its call",
					})
				}
				const beforeRefusal = modelCalls()
				const answered = yield* executor.answerCall(
					`${conversation}-other`,
					call.tool_use_id,
					{ type: "result", text: "wrong conversation", is_error: false },
					model.harness,
				)
				yield* holds(
					answered === "gone",
					`answering a call from another conversation returned ${answered}`,
				)
				const retained = yield* executor.recoverTurn(
					conversation,
					request.operationId,
					model.harness,
				)
				yield* holds(
					retained?.ok === "paused" && isDeepStrictEqual(retained.calls, [call]),
					`the source call did not remain parked: ${show(retained)}`,
				)
				yield* holds(modelCalls() === beforeRefusal, "the refused answer triggered a model request")
				const delivered = yield* executor.answerCall(
					conversation,
					call.tool_use_id,
					{ type: "result", text: "order 7 shipped", is_error: false },
					model.harness,
				)
				yield* holds(
					delivered === "delivered",
					`answering the source conversation returned ${delivered}`,
				)
				yield* replies(yield* executor.runTurn(conversation, request), "saw order 7 shipped")
			}),
	},
]
