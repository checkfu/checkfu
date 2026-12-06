import * as Domain from "@alchemy.run/domain"
import { InitialMessagesPending } from "./InitialMessagesPending.rejection.ts"
import { SessionAwaitingAction } from "./SessionAwaitingAction.rejection.ts"
import { SessionRuntime } from "./SessionRuntime.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { ImageBlock, MAX_MESSAGE_IMAGES } from "@checkfu/sdk/Schemas"
import {
	MAX_MESSAGE_TEXT_LENGTH,
	MessageText,
	PositiveInt,
	SessionEventFields,
} from "./SessionTypes.ts"

export const isMessageLength = (length: number): boolean =>
	length >= 1 && length <= MAX_MESSAGE_TEXT_LENGTH

const MessageBlock = Schema.Struct({
	type: Schema.Literal("text"),
	text: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
})

export const UserMessageContent = Schema.Union([
	Schema.Tuple([Schema.Struct({ ...MessageBlock.fields, text: MessageText })]),
	Schema.Array(MessageBlock).check(
		Schema.isMinLength(2),
		Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH + 1),
	),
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

export const UserMessageBlocks = Schema.Union([
	Schema.Tuple([MessageBlock]),
	Schema.Array(MessageBlock).check(
		Schema.isMinLength(2),
		Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH + 1),
	),
]).check(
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

export class UserMessage extends Domain.Event("user.message", {
	initial: Schema.optionalKey(Schema.Literal(true)),
	turn: Schema.optionalKey(PositiveInt),
	content: UserMessageBlocks,
	images: Schema.optionalKey(MessageImages),
}) {}

export class SessionStatusRunning extends Domain.Event("session.status_running", {
	...SessionEventFields["session.status_running"],
	runtime: Schema.optionalKey(SessionRuntime),
}) {}

export class PendingMessageQueueFull extends Domain.Rejection(
	"PendingMessageQueueFull",
	{
		session_id: SessionId,
		limit: PositiveInt,
	},
	{
		httpApiStatus: 429,
		description: "Too many queued user messages are already waiting for the active turn.",
	},
) {}

export class SendUserMessage extends Domain.Command("SendUserMessage", {
	input: {
		session_id: SessionId,
		content: UserMessageBlocks,
		images: Schema.optionalKey(MessageImages),
	},
	events: [UserMessage, SessionStatusRunning],
	rejects: [
		SessionNotFound,
		SessionTerminated,
		PendingMessageQueueFull,
		SessionAwaitingAction,
		InitialMessagesPending,
	],
	reply: {
		turn: PositiveInt,
	},
}) {}
