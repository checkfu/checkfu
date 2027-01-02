import { HarnessImages } from "../Protocol/ImageInput.ts"
import { TurnReplayCall } from "../Protocol/TurnReplay.ts"
export { NOT_RECORDED, REPLAYED, TurnReplayCall } from "../Protocol/TurnReplay.ts"
import { AgentEffort } from "../Protocol/ModelEffort.ts"
import { PublishedTurn } from "../Protocol/PublishedTurn.ts"
import {
	EnvironmentNetworking,
	MAX_THINKING_TEXT_LENGTH,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
} from "../Protocol/ProtocolSchemas.ts"
import { isAgentHarness } from "../Protocol/HarnessIds.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Protocol/Limits.ts"
import { AgentToolsText, McpServerBinding } from "../Protocol/Connectors.ts"
import { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { Subagents } from "../Protocol/Subagents.ts"
import { ModelStopReason, TurnInterrupted } from "../Protocol/TurnStops.ts"
import {
	ModelReplyBlockLengths,
	ModelUsage,
	PermissionRule,
	PermissionSource,
	ResourceId,
	ToolAnnotations,
	ToolEvent,
	ToolTitle,
	Unattended,
} from "../Protocol/SessionFields.ts"
import { CredentialReference } from "../Providers/Credentials.ts"
import { TurnOutput, TurnOutputContract } from "../Protocol/TurnOutput.ts"
import * as Schema from "effect/Schema"

const TURN_OPERATION_PREFIX = "turn:"

export const turnOperationId = (turn: number): string => `${TURN_OPERATION_PREFIX}${turn}`

/** The operations of the turns after `lastContextTurn` and before `turn`, whose answers never reached the context. */
export const unpublishedTurns = (lastContextTurn: number, turn: number): ReadonlyArray<string> =>
	Array.from({ length: Math.max(0, turn - lastContextTurn - 1) }, (_, i) =>
		turnOperationId(lastContextTurn + 1 + i),
	)

export const McpTurn = Schema.Struct({
	servers: Schema.Array(McpServerBinding),
	networking: Schema.NullOr(EnvironmentNetworking),
	caller: Schema.optionalKey(
		Schema.Struct({
			workspace_id: Schema.String,
			agent_id: Schema.String,
			actor: Schema.optionalKey(Schema.String),
		}),
	),
})
export type McpTurn = typeof McpTurn.Type

export { AgentEffort } from "../Protocol/ModelEffort.ts"

export const MCP_CONNECTION_FAILED = "mcp_connection_failed_error"
export const MCP_AUTHENTICATION_FAILED = "mcp_authentication_failed_error"
export const MAX_MCP_ERROR_MESSAGE_LENGTH = 1024

export const McpServerErrorType = Schema.Literals([
	MCP_CONNECTION_FAILED,
	MCP_AUTHENTICATION_FAILED,
])
export type McpServerErrorType = typeof McpServerErrorType.Type

/** An MCP server this turn tried and could not use. `attempt` identifies the try. */
export const McpServerError = Schema.Struct({
	mcp_server_name: Schema.String,
	type: McpServerErrorType,
	message: Schema.String.check(Schema.isMaxLength(MAX_MCP_ERROR_MESSAGE_LENGTH)),
	attempt: Schema.Finite,
})
export type McpServerError = typeof McpServerError.Type

export const McpServerErrors = Schema.Array(McpServerError)

export const mcpServerErrorKey = (error: McpServerError): string =>
	`${error.mcp_server_name}\n${error.attempt}`

const ModelRef = Schema.Struct({ provider: NonEmptyString, modelId: NonEmptyString })

/** A turn's move from a model whose provider failed to its next backup. Models are `provider/model`. */
export const ModelFallback = Schema.Struct({
	from: Schema.String,
	to: Schema.String,
	error_type: Schema.String,
})
export type ModelFallback = typeof ModelFallback.Type

/** The models a turn may run on, in order, and its moves along them, each with the segment it happened in. */
export const TurnModels = Schema.Struct({
	models: Schema.Array(ModelRef),
	moves: Schema.Array(Schema.Struct({ ...ModelFallback.fields, segment: PositiveInt })),
})
export type TurnModels = typeof TurnModels.Type

export { HARNESS_IMAGE_MEDIA_TYPES, HarnessImage, HarnessImages } from "../Protocol/ImageInput.ts"

/** The most bytes one user input or one custom tool result with images takes as JSON, text included. */
export const MAX_IMAGE_INPUT_BYTES = 1_500_000

/** The harness-side capability. The selected model must also accept images. */
export const harnessAcceptsImages = (
	harness: string,
	_source: "user_message" | "custom_tool_result",
): boolean => isAgentHarness(harness)

/** Use one operation ID per numbered turn and reuse it when retrying that turn. */
export const HarnessTurnRequest = Schema.Struct({
	harness: Schema.optionalKey(NonEmptyString),
	repliesOnly: Schema.optionalKey(Schema.Literal(true)),
	modelCredentialId: Schema.optionalKey(CredentialReference),
	operationId: Schema.String,
	turn: Schema.Finite,
	provider: Schema.String.check(Schema.isMinLength(1)),
	modelId: Schema.String,
	/** The models to move to, in order, when the provider of the one before fails. */
	fallbacks: Schema.optionalKey(Schema.Array(ModelRef)),
	effort: Schema.optionalKey(AgentEffort),
	system: Schema.NullOr(Schema.String),
	systemContext: Schema.optionalKey(Schema.String),
	unattended: Schema.optionalKey(Unattended),
	text: Schema.String,
	images: Schema.optionalKey(HarnessImages),
	unpublishedOperationIds: Schema.Array(Schema.String),
	published: Schema.optionalKey(Schema.Array(PublishedTurn)),
	mcp: Schema.optionalKey(McpTurn),
	browserProvider: Schema.optionalKey(Schema.Literal("cdp")),
	networking: Schema.optionalKey(Schema.NullOr(EnvironmentNetworking)),
	tools: Schema.optionalKey(AgentToolsText),
	builtins: Schema.optionalKey(BuiltinTools),
	subagents: Schema.optionalKey(Subagents),
	allowWebSearch: Schema.optionalKey(Schema.Boolean),
	/** The session can hand the person in its chat conversation a link to connect an account. */
	connectionRequests: Schema.optionalKey(Schema.Literal(true)),
	/** The JSON Schema the turn's final reply must match. */
	output: Schema.optionalKey(TurnOutputContract),
	/** A model stream that sends nothing for this long ends the turn's model request. */
	streamIdleTimeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
	/** When the turn's time runs out, in milliseconds since the epoch: a script ends before it. */
	scriptsEndAtMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
	/** The turn ends with a refusal after this many identical tool calls with the same result in a row. */
	maxIdenticalToolCalls: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(1))),
	/** The turn ends at this many tool calls, in place of the usual limit. */
	maxToolCalls: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
	/** Replays a recorded turn: every tool call is answered from these recorded calls, and no tool runs. */
	replay: Schema.optionalKey(Schema.Array(TurnReplayCall)),
})
export type HarnessTurnRequest = typeof HarnessTurnRequest.Type

/** Where a fork leaves its source's conversation: after `turn`, the last turn the fork keeps. */
export const ConversationCut = Schema.Struct({
	turn: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	/** Operations up to `turn` whose answers the source never published. */
	unpublishedOperationIds: Schema.Array(Schema.String),
})
export type ConversationCut = typeof ConversationCut.Type

/** A change to a conversation's context between turns: a summary of its older part, or a fresh start. */
export const ContextChange = Schema.Union([
	Schema.TaggedStruct("Compact", {
		instructions: Schema.optionalKey(
			Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
		),
		/** The caller reads `SummaryFailed`. A Session object still on the previous release does not, and leaves this out. */
		explains: Schema.optionalKey(Schema.Literal(true)),
	}),
	Schema.TaggedStruct("Reset", {
		summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH))),
	}),
])
export type ContextChange = typeof ContextChange.Type

/** The model wrote no summary: what to tell the person, and whether a program may repeat the compaction by itself. */
export const ContextSummaryFailed = Schema.TaggedStruct("SummaryFailed", {
	message: Schema.String,
	repeatable: Schema.Boolean,
})
export type ContextSummaryFailed = typeof ContextSummaryFailed.Type

/**
 * `unchanged`: a compaction found nothing old enough to summarize, or a reset dropped its summary; `no_context`: the conversation never ran a turn;
 * `running`: a turn runs, so its end decides what a summary may hold;
 * `budget_reached` and `budget_unavailable`: spend refused the summary.
 */
export const ContextChangeResult = Schema.Union([
	Schema.Literals([
		"changed",
		"unchanged",
		"no_context",
		"running",
		"budget_reached",
		"budget_unavailable",
	]),
	ContextSummaryFailed,
])
export type ContextChangeResult = typeof ContextChangeResult.Type

const HarnessTurnReply = Schema.Struct({
	response_started_at: Schema.optionalKey(Schema.Int),
	thinking: Schema.NullOr(Schema.String.check(Schema.isMaxLength(MAX_THINKING_TEXT_LENGTH))),
	truncated: Schema.optionalKey(Schema.Literal(true)),
	text: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
	text_block_lengths: Schema.optionalKey(ModelReplyBlockLengths),
	...ModelUsage.fields,
	endpoint_reported_usage: Schema.optionalKey(ModelUsage),
	stop_reason: ModelStopReason,
	/** Operations of the messages sent to steer the turn that it ended without answering. */
	late_steers: Schema.optionalKey(Schema.Array(Schema.String)),
	/** The final reply checked against the turn's output schema. */
	output: Schema.optionalKey(TurnOutput),
})

const HarnessTurnFailed = Schema.TaggedStruct("TurnFailed", {
	error_type: Schema.String,
	message: Schema.String,
	terminal: Schema.Boolean,
	model_usage: Schema.optionalKey(ModelUsage),
})

export const HarnessParkedCall = Schema.Struct({
	tool_use_id: Schema.String,
	awaits: Schema.Literals(["confirmation", "result"]),
	name: Schema.String,
	mcp_server_name: Schema.String,
	tool_title: Schema.optionalKey(ToolTitle),
	tool_annotations: Schema.optionalKey(ToolAnnotations),
	permission_source: Schema.optionalKey(PermissionSource),
	permission_rule: Schema.optionalKey(PermissionRule),
	input: Schema.JsonObject,
	/** What a person's changed input is checked against. Absent for a call whose input cannot be changed. */
	input_schema: Schema.optionalKey(Schema.JsonObject),
	subagent_id: Schema.optionalKey(ResourceId),
})
export type HarnessParkedCall = typeof HarnessParkedCall.Type

/** Milliseconds from the turn's start to its first streamed delta and to its first tool call, each reported once. */
export const TurnTiming = Schema.Struct({
	first_token_ms: Schema.optionalKey(NonNegativeInt),
	first_tool_ms: Schema.optionalKey(NonNegativeInt),
})
export type TurnTiming = typeof TurnTiming.Type

const HarnessPausedTurn = Schema.Struct({
	ok: Schema.Literal("paused"),
	calls: Schema.Array(HarnessParkedCall),
	pause_usage: Schema.optionalKey(ModelUsage),
	tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
	mcp_errors: Schema.optionalKey(McpServerErrors),
	model_fallbacks: Schema.optionalKey(Schema.Array(ModelFallback)),
	timing: Schema.optionalKey(TurnTiming),
})

const HarnessSettledTurn = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		reply: HarnessTurnReply,
		tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
		mcp_errors: Schema.optionalKey(McpServerErrors),
		model_fallbacks: Schema.optionalKey(Schema.Array(ModelFallback)),
		mcp_tool_bytes: Schema.optionalKey(Schema.Int),
		timing: Schema.optionalKey(TurnTiming),
	}),
	Schema.Struct({
		ok: Schema.Literal(false),
		error: Schema.Union([HarnessTurnFailed, TurnInterrupted]),
		tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
		mcp_errors: Schema.optionalKey(McpServerErrors),
		model_fallbacks: Schema.optionalKey(Schema.Array(ModelFallback)),
		mcp_tool_bytes: Schema.optionalKey(Schema.Int),
		timing: Schema.optionalKey(TurnTiming),
	}),
])
export const HarnessTurnOutcome = Schema.Union([...HarnessSettledTurn.members, HarnessPausedTurn])
export type HarnessTurnOutcome = typeof HarnessTurnOutcome.Type

export const HarnessActionAnswer = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("confirmation"),
		allow: Schema.Boolean,
		deny_message: Schema.String,
		unanswered: Schema.optionalKey(Schema.Literal(true)),
		/** With `allow`: the input the call runs with, in place of the model's. */
		edited_input: Schema.optionalKey(Schema.JsonObject),
	}),
	Schema.Struct({
		type: Schema.Literal("result"),
		text: Schema.String,
		images: Schema.optionalKey(HarnessImages),
		is_error: Schema.Boolean,
	}),
])

/** The harness cannot take this answer as given, so it delivered nothing. */
export class HarnessAnswerRefused extends Schema.TaggedError<
	HarnessAnswerRefused,
	{ readonly brand: unique symbol }
>()("HarnessAnswerRefused", { error_type: Schema.String, message: Schema.String }) {}

export const HarnessRecoveredTurn = Schema.NullOr(HarnessTurnOutcome)
