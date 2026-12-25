import { describe, expect, it } from "@effect/vitest"
import {
	channelBridgeOptions,
	readChannelBridgeReply,
	signChannelBridgeMessage,
} from "../src/ChannelBridge.ts"
import { signWebhookBody, verifyWebhookSignature } from "../src/WebhookSignature.ts"

const SECRET = `whsec_${btoa("checkfu-bridge-test-secret-alpha-01")}`
const OTHER_SECRET = `whsec_${btoa("checkfu-bridge-test-secret-beta-002")}`
const NOW = 1_770_000_000
const message = {
	id: "msg_1",
	account: "acct-1",
	space: "room.1",
	sender: "user_1",
	text: "Hello",
}

const replyRequest = async (
	body: string,
	{ secret = SECRET, method = "POST" }: { readonly secret?: string; readonly method?: string } = {},
) =>
	new Request("https://bridge.example.com/reply", {
		method,
		headers: await signWebhookBody(body, "reply_1", NOW, secret),
		...(method === "POST" ? { body } : {}),
	})
const read = async (request: Request, space = "room.1") =>
	readChannelBridgeReply(request, { secret: SECRET, space, nowSeconds: NOW })

describe("channel bridge helpers", () => {
	it("sign a message its receiver can verify, with the bridge's fields only", async () => {
		const { body, headers } = await signChannelBridgeMessage(
			{ ...message, note: "left out" } as never,
			{ secret: SECRET, nowSeconds: NOW },
		)
		expect(JSON.parse(body)).toEqual({ type: "message", ...message })
		expect(headers.get("webhook-id")).toBe("msg_1")
		expect(await verifyWebhookSignature(body, headers, { secret: SECRET, nowSeconds: NOW })).toBe(
			true,
		)
		expect(
			await verifyWebhookSignature(body, headers, { secret: OTHER_SECRET, nowSeconds: NOW }),
		).toBe(false)
	})

	it("name the field of a message they cannot sign", async () => {
		for (const [field, value] of [
			["id", ""],
			["account", "two words"],
			["space", "/room"],
			["sender", ""],
			["text", ""],
		] as const) {
			const refusal: unknown = await signChannelBridgeMessage(
				{ ...message, [field]: value },
				{ secret: SECRET, nowSeconds: NOW },
			).then(
				() => undefined,
				(error: unknown) => error,
			)
			expect(refusal).toBeInstanceOf(TypeError)
			expect(refusal).toMatchObject({
				message: expect.stringContaining(`A bridge message's ${field} is `),
			})
		}
	})

	it("read a signed reply for their space, and nothing else", async () => {
		const body = JSON.stringify({ space: "room.1", text: "Hi back" })
		expect(await read(await replyRequest(body))).toEqual({
			id: "reply_1",
			space: "room.1",
			text: "Hi back",
		})
		expect(await read(await replyRequest(body), "room.2")).toBeNull()
		expect(await read(await replyRequest(body, { secret: OTHER_SECRET }))).toBeNull()
		expect(await read(await replyRequest(body, { method: "GET" }))).toBeNull()
		for (const refused of [
			JSON.stringify({ space: "room.1", text: "Hi back", note: "more" }),
			JSON.stringify({ space: "room.1", text: "" }),
			JSON.stringify({ space: "room.1" }),
			JSON.stringify(["room.1", "Hi back"]),
			"not json",
		]) {
			expect(await read(await replyRequest(refused))).toBeNull()
		}
	})

	it("take a fixed HTTPS reply address", () => {
		expect(channelBridgeOptions(" https://bridge.example.com/reply ").reply_url).toBe(
			"https://bridge.example.com/reply",
		)
		for (const address of [
			"http://bridge.example.com/reply",
			"https://user:key@bridge.example.com/reply",
			"https://bridge.example.com/reply?room=1",
			"https://bridge.example.com/reply#top",
			"bridge.example.com/reply",
			"",
		]) {
			expect(() => channelBridgeOptions(address)).toThrow(
				"Choose a fixed public HTTPS bridge reply address.",
			)
		}
	})
})
