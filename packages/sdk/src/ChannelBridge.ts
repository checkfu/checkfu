import * as Schema from "effect/Schema"
import { readBoundedBodyBytes } from "./BoundedBody.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "./Limits.ts"
import {
	STANDARD_WEBHOOK_HEADERS,
	signWebhookBody,
	verifyWebhookSignature,
} from "./WebhookVerification.ts"
import { parsePublicHttpsWebhookUrl } from "./WebhookUrl.ts"

const coordinate = Schema.String.check(
	Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u, {
		expected: "an ID of letters, digits, ., _ or -",
	}),
)
const deliveryId = Schema.String.check(
	Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u, {
		expected: "an ID of letters, digits, ., :, _ or -",
	}),
)
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH))
const bridgeMessage = Schema.Struct({
	id: deliveryId,
	account: coordinate,
	space: coordinate,
	sender: coordinate,
	text,
})
const bridgeReply = Schema.Struct({ space: coordinate, text })
const decodeMessage = Schema.decodeUnknownSync(bridgeMessage)
const decodeReply = Schema.decodeUnknownSync(bridgeReply, { onExcessProperty: "error" })

export type ChannelBridgeMessage = typeof bridgeMessage.Type
export type ChannelBridgeReply = typeof bridgeReply.Type & { readonly id: string }

export const channelBridgeOptions = (replyUrl: string) => {
	const url = parsePublicHttpsWebhookUrl(replyUrl)
	if (url === null || new URL(url).search !== "") {
		throw new TypeError("Choose a fixed public HTTPS bridge reply address.")
	}
	return {
		verifier: "standard_webhooks",
		kind: "direct",
		event_path: "type",
		message_event: "message",
		message_id: "id",
		account: "account",
		space: "space",
		sender: "sender",
		text: "text",
		reply_url: url,
		reply_space: "space",
		reply_text: "text",
		reply_response_id: "id",
	} as const
}

export const signChannelBridgeMessage = async (
	message: ChannelBridgeMessage,
	{
		secret,
		nowSeconds = Math.floor(Date.now() / 1000),
	}: { readonly secret: string; readonly nowSeconds?: number },
): Promise<{ readonly body: string; readonly headers: Headers }> => {
	const decoded = decodeMessage(message)
	const body = JSON.stringify({ type: "message", ...decoded })
	return { body, headers: await signWebhookBody(body, decoded.id, nowSeconds, secret) }
}

export const readChannelBridgeReply = async (
	request: Request,
	{
		secret,
		space,
		nowSeconds,
	}: { readonly secret: string; readonly space: string; readonly nowSeconds?: number },
): Promise<ChannelBridgeReply | null> => {
	if (request.method !== "POST") {
		return null
	}
	const id = request.headers.get(STANDARD_WEBHOOK_HEADERS.id)
	if (!Schema.is(deliveryId)(id)) {
		return null
	}
	const input = await readBoundedBodyBytes({
		body: request.body,
		contentLength: request.headers.get("content-length"),
		maximumBytes: 128 * 1024,
		signal: request.signal,
	})
	if (
		!input.ok ||
		!(await verifyWebhookSignature(input.body, request.headers, {
			secret,
			...(nowSeconds === undefined ? {} : { nowSeconds }),
		}))
	) {
		return null
	}
	try {
		const reply = decodeReply(
			JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.body)),
		)
		return reply.space === space ? { ...reply, id } : null
	} catch {
		return null
	}
}
