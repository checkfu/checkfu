import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import { MAX_SESSION_INITIAL_MESSAGES_BYTES } from "@checkfu/sdk/Limits"
import { isMessageLength } from "./SendUserMessage.command.ts"
import type { UserMessageContent } from "./SendUserMessage.command.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_SESSION_INITIAL_EVENTS, PositiveInt } from "./SessionTypes.ts"

const MessageParts = Schema.Array(
	Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH + 1),
	Schema.makeFilter((parts) =>
		isMessageLength(parts.reduce((length, part) => length + part.length + 1, -1)),
	),
)
const Messages = Schema.Array(MessageParts).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_SESSION_INITIAL_EVENTS),
)
const InitialMessagesJson = Schema.fromJsonString(Messages)
const encode = Schema.encodeSync(InitialMessagesJson)
const decode = Schema.decodeSync(InitialMessagesJson)
const read = Schema.decodeOption(InitialMessagesJson)
const utf8 = new TextEncoder()
export const initialMessagesBytes = (encoded: string): number => utf8.encode(encoded).byteLength

export const InitialMessages = Schema.Struct({
	count: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_SESSION_INITIAL_EVENTS)),
	messages: Schema.String.check(Schema.isMaxLength(MAX_SESSION_INITIAL_MESSAGES_BYTES)),
}).check(
	Schema.makeFilter(
		({ count, messages }) =>
			initialMessagesBytes(messages) <= MAX_SESSION_INITIAL_MESSAGES_BYTES &&
			Option.getOrUndefined(read(messages))?.length === count,
	),
)

export const encodeInitialMessages = (messages: ReadonlyArray<UserMessageContent>): string =>
	encode(messages.map((blocks) => blocks.map((block) => block.text)))

export const decodeInitialMessages = (encoded: string): ReadonlyArray<UserMessageContent> =>
	decode(encoded).map((parts) => parts.map((text) => ({ type: "text", text })))
