import { readBoundedBodyBytes } from "./BoundedBody.ts"
import { isJsonObject } from "./JsonParse.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "./Limits.ts"
import {
	STANDARD_WEBHOOK_HEADERS,
	signWebhookBody,
	verifyWebhookSignature,
} from "./WebhookSignature.ts"

// This entry loads no package, so a bridge runs from an install of `@checkfu/sdk` alone.
const COORDINATE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u
const DELIVERY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u

const isText = (value: string): boolean =>
	value.length > 0 && value.length <= MAX_MESSAGE_TEXT_LENGTH

export interface ChannelBridgeMessage {
	readonly id: string
	readonly account: string
	readonly space: string
	readonly sender: string
	readonly text: string
}
export interface ChannelBridgeReply {
	readonly id: string
	readonly space: string
	readonly text: string
}

export const channelBridgeOptions = (replyUrl: string) => {
	// The API checks that the address is public when the channel is created.
	const parsed = URL.canParse(replyUrl.trim()) ? new URL(replyUrl.trim()) : undefined
	if (
		parsed === undefined ||
		replyUrl.includes("#") ||
		parsed.protocol !== "https:" ||
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.search !== "" ||
		parsed.href.length > 2048
	) {
		throw new TypeError("Choose a fixed public HTTPS bridge reply address.")
	}
	const url = parsed.href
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
	const { id, account, space, sender, text } = message
	if (typeof id !== "string" || !DELIVERY_ID.test(id)) {
		throw new TypeError("A bridge message's id is 1 to 256 letters, digits, ., :, _ or -.")
	}
	for (const [name, value] of [
		["account", account],
		["space", space],
		["sender", sender],
	] as const) {
		if (typeof value !== "string" || !COORDINATE.test(value)) {
			throw new TypeError(`A bridge message's ${name} is 1 to 256 letters, digits, ., _ or -.`)
		}
	}
	if (typeof text !== "string" || !isText(text)) {
		throw new TypeError(
			`A bridge message's text is 1 to ${MAX_MESSAGE_TEXT_LENGTH} characters long.`,
		)
	}
	const body = JSON.stringify({ type: "message", id, account, space, sender, text })
	return { body, headers: await signWebhookBody(body, id, nowSeconds, secret) }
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
	if (id === null || !DELIVERY_ID.test(id)) {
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
		const reply: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.body))
		if (!isJsonObject(reply)) {
			return null
		}
		const { space: replySpace, text, ...others } = reply
		return Object.keys(others).length === 0 &&
			replySpace === space &&
			COORDINATE.test(space) &&
			typeof text === "string" &&
			isText(text)
			? { id, space, text }
			: null
	} catch {
		return null
	}
}
