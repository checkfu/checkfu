import {
	PublishedTurn,
	RunVerifyStep,
	TurnOutputContract,
	TurnReplayCall,
	truncateText,
} from "@checkfu/pi/session-protocol"
import type {
	ModelStopReason,
	RunVerification,
	TurnFailed,
	TurnInterrupted,
	TurnOutput,
} from "@checkfu/pi/session-protocol"
export { ModelStopReason, TurnFailed, TurnInterrupted } from "@checkfu/pi/session-protocol"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { SessionRuntime } from "./SessionRuntime.ts"
import { SessionId } from "./Session.id.ts"
import { SessionResources } from "./SessionResource.ts"
import type { RepositoryToken, SessionResourceId } from "./SessionResource.ts"
import {
	MAX_ERROR_MESSAGE_LENGTH,
	MAX_ERROR_TYPE_LENGTH,
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_THINKING_TEXT_LENGTH,
	MessageImage,
	MessageLineText,
	ModelUsage,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
	Unattended,
} from "./SessionTypes.ts"
import type { ModelReplyBlockLengths } from "./SessionTypes.ts"

export const DEFAULT_TURN_TIMEOUT_MS = 3_600_000

export const TurnPaused = Schema.TaggedStruct("TurnPaused", {
	model_usage: ModelUsage,
})
export type TurnPaused = typeof TurnPaused.Type

export const HARNESS_UNAVAILABLE = "harness_unavailable"
export const HARNESS_UNAVAILABLE_MESSAGE = "The agent runtime could not be reached."
export const TURN_TIMEOUT = "model_request_timeout"
export const TURN_TIMEOUT_MESSAGE = "Model request timed out."
export const HarnessUnavailable = Schema.TaggedStruct("HarnessUnavailable", {})
export type HarnessUnavailable = typeof HarnessUnavailable.Type

export const HarnessTurnInput = Schema.Struct({
	session_id: SessionId,
	agent_id: ResourceId,
	agent_version: PositiveInt,
	environment_id: ResourceId,
	resources: SessionResources,
	turn: PositiveInt,
	/** Set on the session's first turn when the turn numbers before it were skipped. */
	first_turn: Schema.optionalKey(Schema.Literal(true)),
	input: Schema.Array(MessageLineText),
	/** The person the turn is for, as the message that started it named them. */
	actor: Schema.optionalKey(Schema.String),
	images: Schema.optionalKey(Schema.Array(MessageImage)),
	system_context: Schema.optionalKey(Schema.String),
	unattended: Schema.optionalKey(Unattended),
	last_reply_turn: NonNegativeInt,
	last_context_turn: Schema.optionalKey(NonNegativeInt),
	segment: PositiveInt,
	runtime: Schema.optionalKey(SessionRuntime),
	published: Schema.optionalKey(Schema.Array(PublishedTurn)),
	fresh_dispatch: Schema.optionalKey(Schema.Literal(true)),
	output: Schema.optionalKey(TurnOutputContract),
	/** Run in the machine after the turn's final reply, before the turn ends. */
	verify: Schema.optionalKey(RunVerifyStep),
	/** Replays a recorded turn: its tool calls are answered from these, and no tool runs. */
	replay: Schema.optionalKey(Schema.Array(TurnReplayCall)),
})
export type HarnessTurnInput = typeof HarnessTurnInput.Type

/** Milliseconds from a turn's start to its model's first streamed delta and to its first tool call. */
export interface HarnessTurnTiming {
	readonly first_token_ms?: number
	readonly first_tool_ms?: number
}

export interface HarnessReply extends ModelUsage {
	readonly response_started_at?: number
	readonly thinking: string | null
	readonly text: string
	readonly text_block_lengths?: typeof ModelReplyBlockLengths.Type
	readonly stop_reason: ModelStopReason
	/** Operations of the messages sent to steer the turn that it ended without answering. */
	readonly late_steers?: ReadonlyArray<string>
	readonly truncated?: true
	readonly replies_only?: true
	readonly output?: TurnOutput
	readonly verification?: RunVerification
	readonly timing?: HarnessTurnTiming
}

export interface HarnessService {
	readonly runTurn: (
		args: HarnessTurnInput,
	) => Effect.Effect<HarnessReply, TurnFailed | TurnInterrupted | TurnPaused | HarnessUnavailable>
	readonly interrupt: (args: {
		readonly session_id: SessionId
		readonly turn: number
		readonly runtime?: SessionRuntime
	}) => Effect.Effect<void, HarnessUnavailable>
	readonly storeRepositoryToken: (args: {
		readonly session_id: SessionId
		readonly resource_id: SessionResourceId
		readonly authorization_token: RepositoryToken
		readonly replace: boolean
	}) => Effect.Effect<void, HarnessUnavailable>
	readonly discardWorkspace: (args: { readonly session_id: SessionId }) => Effect.Effect<void>
	readonly eraseSession: (args: {
		readonly session_id: SessionId
		readonly generation: number
	}) => Effect.Effect<void, HarnessUnavailable>
}

export class Harness extends Context.Service<Harness, HarnessService>()("@checkfu/domain/Harness") {
	static readonly toLayer = <E, R>(impl: Effect.Effect<HarnessService, E, R>) =>
		Layer.effect(Harness, impl)
}

const clampText = (value: string, maxLength: number, fallback: string): string => {
	if (value.length === 0) {
		return fallback
	}
	return truncateText(value, maxLength)
}

export const usageOf = (reply: ModelUsage): ModelUsage =>
	Struct.pick(reply, Struct.keys(ModelUsage.fields))

const EMPTY_REPLY_ERROR: TurnFailed = {
	_tag: "TurnFailed",
	error_type: "empty_model_reply",
	message: "Model provider returned an empty reply.",
	terminal: false,
}

export const clampHarnessReply = (reply: HarnessReply): Effect.Effect<HarnessReply, TurnFailed> => {
	if (reply.text.length === 0) {
		return Effect.fail({
			...EMPTY_REPLY_ERROR,
			model_usage: usageOf(reply),
		})
	}
	const truncated = reply.text.length > MAX_MESSAGE_TEXT_LENGTH
	return Effect.succeed({
		...reply,
		...(truncated ? { truncated: true as const } : {}),
		thinking:
			reply.thinking === null || reply.thinking.length === 0
				? null
				: reply.thinking.length > MAX_THINKING_TEXT_LENGTH
					? truncateText(reply.thinking, MAX_THINKING_TEXT_LENGTH)
					: reply.thinking,
		text: truncated ? truncateText(reply.text, MAX_MESSAGE_TEXT_LENGTH) : reply.text,
	})
}

export const clampTurnFailure = (err: TurnFailed): TurnFailed => ({
	...err,
	error_type: clampText(err.error_type, MAX_ERROR_TYPE_LENGTH, "provider_error"),
	message: clampText(err.message, MAX_ERROR_MESSAGE_LENGTH, "Model provider failed."),
})

const INTERNAL_PROVIDER_ERROR: TurnFailed = {
	_tag: "TurnFailed",
	error_type: "provider_internal_error",
	message: "Model provider failed unexpectedly.",
	terminal: false,
}

export const boundedHarness = <R = never>(
	impl: Effect.Effect<
		{
			readonly runTurn: (
				args: HarnessTurnInput,
			) => Effect.Effect<
				HarnessReply,
				TurnFailed | TurnInterrupted | TurnPaused | HarnessUnavailable
			>
			readonly interrupt: (args: {
				readonly session_id: SessionId
				readonly turn: number
				readonly runtime?: SessionRuntime
			}) => Effect.Effect<void, HarnessUnavailable>
			readonly storeRepositoryToken: (args: {
				readonly session_id: SessionId
				readonly resource_id: SessionResourceId
				readonly authorization_token: RepositoryToken
				readonly replace: boolean
			}) => Effect.Effect<void, HarnessUnavailable>
			readonly discardWorkspace: (args: { readonly session_id: SessionId }) => Effect.Effect<void>
			readonly eraseSession: (args: {
				readonly session_id: SessionId
				readonly generation: number
			}) => Effect.Effect<void, HarnessUnavailable>
		},
		never,
		R
	>,
) =>
	Harness.toLayer(
		Effect.map(impl, (adapter) => ({
			runTurn: (args) =>
				Effect.exit(Effect.suspend(() => adapter.runTurn(args))).pipe(
					Effect.flatMap((exit) =>
						Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
							? Effect.die("the provider interrupted itself")
							: exit,
					),
					Effect.catchDefect((defect) =>
						Effect.andThen(
							Effect.logError("Harness failed unexpectedly", defect),
							Effect.fail(INTERNAL_PROVIDER_ERROR),
						),
					),
					Effect.mapError((error) =>
						error._tag === "TurnFailed" ? clampTurnFailure(error) : error,
					),
					Effect.flatMap(clampHarnessReply),
				),
			interrupt: adapter.interrupt,
			storeRepositoryToken: adapter.storeRepositoryToken,
			discardWorkspace: adapter.discardWorkspace,
			eraseSession: adapter.eraseSession,
		})),
	)
