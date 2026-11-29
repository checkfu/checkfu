import * as Domain from "@alchemy.run/domain"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { PendingToolAnswersChanged, TurnContinued } from "./PauseTurn.command.ts"
import { SessionStatusRunning } from "./SendUserMessage.command.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import {
	MAX_CUSTOM_TOOL_RESULT_LENGTH,
	ResourceId,
	SessionEventFields,
	ToolResultText,
} from "./SessionTypes.ts"
import { ToolResultReturned } from "./ToolConfirmation.aggregate.ts"
import { ToolConfirmationId } from "./ToolConfirmation.id.ts"
import { ToolConfirmationNotPending } from "./ToolConfirmationNotPending.rejection.ts"

export const ToolResultContent = SessionEventFields["user.custom_tool_result"].content.check(
	Schema.isMaxLength(64),
	Schema.makeFilter(
		(blocks) =>
			blocks.reduce((length, { text }) => length + text.length + 1, -1) <=
			MAX_CUSTOM_TOOL_RESULT_LENGTH,
		{
			expected: `text blocks joined by newlines totaling at most ${MAX_CUSTOM_TOOL_RESULT_LENGTH} characters`,
		},
	),
)
export type ToolResultContent = typeof ToolResultContent.Type

const ContentJson = Schema.fromJsonString(ToolResultContent)
const readContent = Schema.decodeUnknownOption(ContentJson)
const decodeContent = Schema.decodeSync(ContentJson)
export const encodeToolResult = Schema.encodeSync(ContentJson)
export const decodeToolResult = (json: string) => decodeContent(json)
export const toolResultText = (content: ToolResultContent): string =>
	content.map(({ text }) => text).join("\n")
export const isToolResultJson = (value: string): boolean => Option.isSome(readContent(value))

export class InvalidToolResultContent extends Domain.Rejection(
	"InvalidToolResultContent",
	{ session_id: SessionId },
	{ httpApiStatus: 400, description: "Expected custom tool result text blocks." },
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
		text: Schema.optionalKey(ToolResultText),
		content: Schema.optionalKey(SessionEventFields["user.custom_tool_result"].content),
		content_json: Schema.optionalKey(Schema.String.check(Schema.isMinLength(2))),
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
