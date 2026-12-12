import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"

export const ChannelMessageArguments = Schema.Struct({
	text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
	conversation_id: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^chc_[0-9a-f]{48}$/u))),
})

const decodeArguments = Schema.decodeUnknownOption(ChannelMessageArguments)

export const SentChannelMessage = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		id: Schema.String,
		conversation_id: Schema.String,
	}),
	Schema.Struct({ ok: Schema.Literal(false), message: Schema.String }),
])
export type SentChannelMessage = typeof SentChannelMessage.Type

export const ChannelMessageCalls = {
	sessionChannelMessage: {
		args: Schema.Tuple([
			Schema.String,
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			Schema.String,
			Schema.String,
		]),
		result: SentChannelMessage,
	},
}

export const sendChannelMessage = async (
	args: unknown,
	send: (conversationId: string, text: string) => Promise<SentChannelMessage>,
): Promise<WorkspaceToolResult> => {
	const decoded = Option.getOrUndefined(decodeArguments(args))
	if (decoded === undefined) {
		return {
			content: [
				{
					type: "text",
					text: "send_channel_message needs text, and conversation_id only as a chc_ ID the channel issued.",
				},
			],
			isError: true,
		}
	}
	const sent = await send(decoded.conversation_id ?? "", decoded.text)
	return sent.ok
		? {
				content: [
					{
						type: "text",
						text: `Sent message ${sent.id} to conversation ${sent.conversation_id}.`,
					},
				],
				isError: false,
			}
		: { content: [{ type: "text", text: sent.message }], isError: true }
}
