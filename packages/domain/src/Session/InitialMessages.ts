import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import { MAX_SESSION_INITIAL_MESSAGES_BYTES } from "@checkfu/sdk/Limits"
import { isMessageLength, MessageImages } from "./SendUserMessage.command.ts"
import type { UserMessageBlocks } from "./SendUserMessage.command.ts"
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
const ImageMessageParts = Schema.Array(
	Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH + 1),
	Schema.makeFilter(
		(parts) =>
			parts.reduce((length, part) => length + part.length + 1, -1) <= MAX_MESSAGE_TEXT_LENGTH,
	),
)
const Message = Schema.Union([
	MessageParts,
	Schema.Struct({ text: ImageMessageParts, images: MessageImages }),
])
const Messages = Schema.Array(Message).check(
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

export const encodeInitialMessages = (
	messages: ReadonlyArray<UserMessageBlocks>,
	images: ReadonlyArray<MessageImages | undefined> = [],
): string =>
	encode(
		messages.map((blocks, index) => {
			const text = blocks.map((block) => block.text)
			const attached = images[index]
			return attached === undefined ? text : { text, images: attached }
		}),
	)

const partsOf = (message: typeof Message.Type) => ("text" in message ? message.text : message)

export const decodeInitialMessages = (encoded: string): ReadonlyArray<UserMessageBlocks> =>
	decode(encoded).map((message) => partsOf(message).map((text) => ({ type: "text", text })))

export const decodeInitialMessageImages = (
	encoded: string,
): ReadonlyArray<MessageImages | undefined> =>
	decode(encoded).map((message) => ("images" in message ? message.images : undefined))
