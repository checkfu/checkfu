import * as Domain from "@alchemy.run/domain"
import { InitialMessagesPending } from "./InitialMessagesPending.rejection.ts"
import { SessionAwaitingAction } from "./SessionAwaitingAction.rejection.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import * as Schema from "effect/Schema"
import {
	MAX_MESSAGE_TEXT_LENGTH,
	MessageText,
	PositiveInt,
	SessionEventFields,
} from "./SessionTypes.ts"

export const isMessageLength = (length: number): boolean =>
	length >= 1 && length <= MAX_MESSAGE_TEXT_LENGTH

export const UserMessageContent = Schema.Array(
	Schema.Struct({
		type: Schema.Literal("text"),
		text: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
	}),
).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH + 1),
	Schema.makeFilter(
		(blocks) =>
			isMessageLength(blocks.reduce((length, block) => length + block.text.length + 1, -1)),
		{
			expected: `text blocks joined by newlines totaling 1 to ${MAX_MESSAGE_TEXT_LENGTH} characters`,
		},
	),
)
export type UserMessageContent = typeof UserMessageContent.Type

const SingleMessageBlock = Schema.Array(
	Schema.Struct({ type: Schema.Literal("text"), text: MessageText }),
).check(Schema.isMinLength(1), Schema.isMaxLength(1))

const SentMessageContent = Schema.Union([
	SingleMessageBlock,
	UserMessageContent.check(Schema.isMinLength(2)),
])

export const messageContent = (text: string): UserMessageContent => [{ type: "text", text }]

export class UserMessage extends Domain.Event("user.message", {
	initial: Schema.optionalKey(Schema.Literal(true)),
	turn: Schema.optionalKey(PositiveInt),
	content: UserMessageContent,
}) {}

export class SessionStatusRunning extends Domain.Event(
	"session.status_running",
	SessionEventFields["session.status_running"],
) {}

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
		text: MessageText,
		content: Schema.optionalKey(SentMessageContent),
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
