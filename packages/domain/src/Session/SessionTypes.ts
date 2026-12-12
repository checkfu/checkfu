import { ToolInput, ToolResult } from "@checkfu/pi/session-protocol"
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
} from "@checkfu/pi/session-protocol"
import {
	ImageBlock,
	MAX_CUSTOM_TOOL_RESULT_LENGTH,
	MAX_MESSAGE_IMAGES,
	McpServerName,
	MessageText,
	ModelUsage,
	ResourceId,
	SessionEventFields,
	SessionModelSpendLimit,
	SessionSnapshot,
	ToolDisplay,
	ToolKind,
	ToolRejection,
} from "@checkfu/sdk/Schemas"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "@checkfu/sdk/Limits"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import type { SessionId } from "./Session.id.ts"
import { SessionOverridesText } from "./SessionRuntime.ts"

export { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN }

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

export const sessionModelSpendLimitFields = {
	model_spend_limit_micro_usd: Schema.optionalKey(SessionModelSpendLimit),
}

export const sessionModelSpendLimitOf = ({
	model_spend_limit_micro_usd,
}: {
	readonly model_spend_limit_micro_usd?: number
}) => (model_spend_limit_micro_usd === undefined ? {} : { model_spend_limit_micro_usd })

export const ModelSpendLimitChange = Schema.NullOr(SessionModelSpendLimit)
export const ModelSpendStopReason = Schema.Literals(["budget_reached", "budget_unavailable"])
export type ModelSpendStopReason = typeof ModelSpendStopReason.Type

export const isMessageLength = (length: number): boolean =>
	length >= 1 && length <= MAX_MESSAGE_TEXT_LENGTH

const MessageBlock = Schema.Struct({
	type: Schema.Literal("text"),
	text: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
})

const MultipleMessageBlocks = Schema.Array(MessageBlock).check(
	Schema.isMinLength(2),
	Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH + 1),
)

export const UserMessageContent = Schema.Union([
	Schema.Tuple([Schema.Struct({ ...MessageBlock.fields, text: MessageText })]),
	MultipleMessageBlocks,
]).check(
	Schema.makeFilter(
		(blocks) =>
			isMessageLength(blocks.reduce((length, block) => length + block.text.length + 1, -1)),
		{
			expected: `text blocks joined by newlines totaling 1 to ${MAX_MESSAGE_TEXT_LENGTH} characters`,
		},
	),
)
export type UserMessageContent = typeof UserMessageContent.Type

export const MessageLineText = Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH))

export const UserMessageBlocks = Schema.Array(MessageBlock).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH + 1),
	Schema.makeFilter(
		(blocks) =>
			blocks.reduce((length, block) => length + block.text.length + 1, -1) <=
			MAX_MESSAGE_TEXT_LENGTH,
		{
			expected: `text blocks joined by newlines totaling at most ${MAX_MESSAGE_TEXT_LENGTH} characters`,
		},
	),
)
export type UserMessageBlocks = typeof UserMessageBlocks.Type

export const messageContent = (text: string): UserMessageContent => [{ type: "text", text }]

export const MessageImage = Schema.Struct(Struct.omit(ImageBlock.fields, ["type"]))
export type MessageImage = typeof MessageImage.Type
export const MessageImages = Schema.Array(MessageImage).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MESSAGE_IMAGES),
)
export type MessageImages = typeof MessageImages.Type

type ResultBlock = (typeof SessionEventFields)["user.custom_tool_result"]["content"]["Type"][number]
type ResultText = Extract<ResultBlock, { readonly type: "text" }>
type ResultImage = Extract<ResultBlock, { readonly type: "image" }>
const isText = (block: ResultBlock): block is ResultText => block.type === "text"
const isImage = (block: ResultBlock): block is ResultImage => block.type === "image"

export const ToolResultContent = SessionEventFields["user.custom_tool_result"].content.check(
	Schema.isMaxLength(64),
	Schema.makeFilter(
		(blocks) =>
			blocks.filter(isText).reduce((length, { text }) => length + text.length + 1, -1) <=
			MAX_CUSTOM_TOOL_RESULT_LENGTH,
		{
			expected: `text blocks joined by newlines totaling at most ${MAX_CUSTOM_TOOL_RESULT_LENGTH} characters`,
		},
	),
	Schema.makeFilter((blocks) => blocks.filter(isImage).length <= MAX_MESSAGE_IMAGES, {
		expected: `at most ${MAX_MESSAGE_IMAGES} images`,
	}),
)
export type ToolResultContent = typeof ToolResultContent.Type

const ContentJson = Schema.fromJsonString(ToolResultContent)
const readContent = Schema.decodeUnknownOption(ContentJson)
const decodeContent = Schema.decodeSync(ContentJson)
export const encodeToolResult = Schema.encodeSync(ContentJson)
export const decodeToolResult = (json: string) => decodeContent(json)
export const toolResultText = (content: ToolResultContent): string =>
	content
		.filter(isText)
		.map(({ text }) => text)
		.join("\n")
const encodeImages = Schema.encodeSync(Schema.fromJsonString(MessageImages))
export const toolResultImages = (content: ToolResultContent): string => {
	const images = content.filter(isImage).map(({ file_id, media_type }) => ({ file_id, media_type }))
	return images.length === 0 ? "" : encodeImages(images)
}
export const isToolResultJson = (value: string): boolean => Option.isSome(readContent(value))

export const TurnId = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand("TurnId"))
export type TurnId = typeof TurnId.Type

export const turnKey = (session_id: SessionId, turn: number): TurnId =>
	TurnId.make(`${session_id}:turn:${turn}`)

export const segmentKey = (session_id: SessionId, turn: number, segment: number): TurnId =>
	segment === 1
		? turnKey(session_id, turn)
		: TurnId.make(`${session_id}:turn:${turn}:seg:${segment}`)

export const SessionPreviewState = Schema.Struct({
	request_id: Schema.NullOr(Schema.String),
	stopped_request_id: Schema.NullOr(Schema.String),
	finished_message_id: Schema.NullOr(Schema.String),
	finished_thinking_id: Schema.NullOr(Schema.String),
})
export type SessionPreviewState = typeof SessionPreviewState.Type

export const SessionViewSnapshot = Schema.Struct({
	...SessionSnapshot.fields,
	workspace_id: StoredWorkspaceId,
	overrides: Schema.optionalKey(SessionOverridesText),
	metadata: StoredResourceMetadata,
	preview: SessionPreviewState,
	turn_usage: ModelUsage,
	resources_added_at: Schema.optionalKey(Schema.Record(Schema.String, Schema.DateTimeUtc)),
})
export type SessionViewSnapshot = typeof SessionViewSnapshot.Type

export const emptySessionPreview: SessionPreviewState = {
	request_id: null,
	stopped_request_id: null,
	finished_message_id: null,
	finished_thinking_id: null,
}
