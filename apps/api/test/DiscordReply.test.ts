import { discordReplyRequest } from "@checkfu/integrations/channels"
import { describe, expect, it } from "vitest"
import { discordReplyText } from "../src/Incoming/DiscordReply.ts"

const send = (blocks: ReadonlyArray<string>, truncated = false) =>
	discordReplyRequest(
		"123",
		"fixture",
		discordReplyText(
			blocks.map((text) => ({ text })),
			truncated,
		),
	).json()

describe("Discord reply from a committed Session answer", () => {
	it("keeps adjacent text and intentional line breaks", async () => {
		expect(await send(["hel", "", "lo\nworld"])).toMatchObject({ content: "hello\nworld" })
		expect(await send([" "], true)).toMatchObject({
			content: "The Checkfu run ended without a text reply.",
		})
	})

	it("marks a short partial reply once", async () => {
		expect(await send(["partial"], true)).toMatchObject({ content: "partial…" })
		expect(await send(["partial…"], true)).toMatchObject({ content: "partial…" })
		expect(await send(["partial"])).toMatchObject({ content: "partial" })
	})

	it("keeps transport clipping bounded and avoids breaking surrogate pairs", async () => {
		const prefix = "x".repeat(1998)
		for (const truncated of [false, true]) {
			expect(await send([prefix, "☀️", "🍀", "extra"], truncated)).toMatchObject({
				content: prefix + "☀…",
			})
			expect(await send([prefix, "🍀", "extra"], truncated)).toMatchObject({
				content: prefix + "…",
			})
		}
	})
})
