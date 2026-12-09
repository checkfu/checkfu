import { ToolInput, ToolResult } from "@checkfu/harnesses/session-protocol"
export {
	ModelReplyBlockLengths,
	MAX_TOOL_INPUT_JSON_LENGTH,
	MAX_ACTION_INPUT_JSON_LENGTH,
	MAX_TOOL_RESULT_TEXT_LENGTH,
	MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH,
	MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH,
	ToolInput,
	ActionInput,
	ToolResultText,
	ToolUse,
	ToolResult,
	ToolEvent,
	Unattended,
} from "@checkfu/harnesses/session-protocol"
import {
	McpServerName,
	ResourceId,
	ToolDisplay,
	ToolKind,
	ToolRejection,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "@checkfu/sdk/Limits"

export {
	CacheCreationUsage,
	DenyMessage,
	ErrorMessage,
	MAX_AGENT_SYSTEM_LENGTH,
	MAX_CUSTOM_TOOL_RESULT_LENGTH,
	ErrorType,
	MAX_ERROR_MESSAGE_LENGTH,
	MAX_ERROR_TYPE_LENGTH,
	MAX_IDENTIFIER_LENGTH,
	MAX_SESSION_INITIAL_EVENTS,
	MAX_THINKING_TEXT_LENGTH,
	MessageText,
	ModelUsage,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
	SessionEventFields,
	SessionStatus,
	ToolKind,
	ToolRejection,
	SessionTitle,
	StopReason,
	TextBlock,
	TextBlocks,
	ThinkingText,
	ToolConfirmationResult,
	addModelUsage,
} from "@checkfu/sdk/Schemas"

export const MAX_TOOL_USE_IDS_TEXT_LENGTH = 65_536
export const ToolUseIdsText = Schema.String.check(Schema.isMaxLength(MAX_TOOL_USE_IDS_TEXT_LENGTH))
const toolUseIdsJson = Schema.fromJsonString(Schema.Array(Schema.String))
export const encodeToolUseIds = Schema.encodeSync(toolUseIdsJson)
const readToolUseIds = Schema.decodeUnknownOption(toolUseIdsJson)
export const decodeToolUseIds = (text: string): ReadonlyArray<string> => {
	const read = readToolUseIds(text)
	return read._tag === "Some" ? read.value : []
}
export const NO_TOOL_USE_IDS = "[]"
export const addToolUseId = (text: string, id: string): string => {
	const ids = decodeToolUseIds(text)
	return ids.includes(id) ? text : encodeToolUseIds([...ids, id])
}
export const removeToolUseId = (text: string, id: string): string =>
	encodeToolUseIds(decodeToolUseIds(text).filter((kept) => kept !== id))

export const ToolKindFields = Schema.Struct({
	tool_kind: Schema.optionalKey(ToolKind),
})
export type ToolKindFields = typeof ToolKindFields.Type

export const ToolCall = Schema.Struct({
	tool_use_id: ResourceId,
	name: ResourceId,
	kind: ToolKindFields,
	input: ToolInput,
	input_truncated: Schema.optionalKey(Schema.Literal(true)),
	mcp_server_name: Schema.optionalKey(McpServerName),
	evaluated_permission: Schema.optionalKey(Schema.Literal("allow")),
	display: ToolDisplay,
	content: ToolResult.fields.content,
	is_error: Schema.Boolean,
	result_truncated: Schema.optionalKey(Schema.Literal(true)),
	rejected: Schema.optionalKey(ToolRejection),
	unconfirmed: Schema.optionalKey(Schema.Literal(true)),
	subagent_id: Schema.optionalKey(ResourceId),
})
export type ToolCall = typeof ToolCall.Type
