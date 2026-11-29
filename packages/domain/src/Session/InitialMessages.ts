import * as Schema from "effect/Schema"
import {
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_SESSION_INITIAL_EVENTS,
	MessageText,
	PositiveInt,
} from "./SessionTypes.ts"

// A single block keeps the original string encoding. Multiple blocks retain their order.
const MessageParts = Schema.Array(
	Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
).check(Schema.isMinLength(2), Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH + 1))
const Messages = Schema.Array(Schema.Union([MessageText, MessageParts])).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_SESSION_INITIAL_EVENTS),
)

export const InitialMessages = Schema.Struct({
	count: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_SESSION_INITIAL_EVENTS)),
	messages: Schema.String.check(
		Schema.isMaxLength(MAX_SESSION_INITIAL_EVENTS * (MAX_MESSAGE_TEXT_LENGTH * 6 + 3) + 2),
	),
})

const InitialMessagesJson = Schema.fromJsonString(Messages)
const utf8 = new TextEncoder()

export const encodeInitialMessages = Schema.encodeSync(InitialMessagesJson)
export const decodeInitialMessages = Schema.decodeSync(InitialMessagesJson)
export const initialMessagesBytes = (encoded: string): number => utf8.encode(encoded).byteLength
