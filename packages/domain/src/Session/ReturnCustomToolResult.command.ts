import * as Domain from "@alchemy.run/domain"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { MAX_MESSAGE_IMAGES } from "@checkfu/sdk/Schemas"
import { PendingToolAnswersChanged, TurnContinued } from "./PauseTurn.command.ts"
import { MessageImages, SessionStatusRunning } from "./SendUserMessage.command.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import { MAX_CUSTOM_TOOL_RESULT_LENGTH, ResourceId, SessionEventFields } from "./SessionTypes.ts"
import { ToolResultReturned } from "./ToolConfirmation.aggregate.ts"
import { ToolConfirmationId } from "./ToolConfirmation.id.ts"
import { ToolConfirmationNotPending } from "./ToolConfirmationNotPending.rejection.ts"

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

export class InvalidToolResultContent extends Domain.Rejection(
	"InvalidToolResultContent",
	{ session_id: SessionId },
	{ httpApiStatus: 400, description: "Expected custom tool result text and image blocks." },
) {}

export class UserCustomToolResult extends Domain.Event("user.custom_tool_result", {
	...SessionEventFields["user.custom_tool_result"],
	processed_at: Schema.DateTimeUtc,
}) {}

export class ReturnCustomToolResult extends Domain.Command("ReturnCustomToolResult", {
	input: {
		session_id: SessionId,
		confirmation_id: ToolConfirmationId,
		custom_tool_use_id: ResourceId,
		content_json: Schema.String.check(Schema.isMinLength(2)),
		is_error: Schema.Boolean,
	},
	events: [
		ToolResultReturned,
		UserCustomToolResult,
		PendingToolAnswersChanged,
		SessionStatusRunning,
		TurnContinued,
	],
	rejects: [
		SessionNotFound,
		SessionTerminated,
		ToolConfirmationNotPending,
		InvalidToolResultContent,
	],
}) {}
