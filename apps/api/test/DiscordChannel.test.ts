import { generateKeyPairSync, sign } from "node:crypto"
import { expect, it } from "vitest"
import { readDiscordInteraction } from "../src/Incoming/DiscordChannel.ts"

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const verifyKey = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")

// https://docs.discord.com/developers/interactions/application-commands#application-command-object-application-command-option-type
const text = { name: "text", type: 3, value: "Summarize this" }
const user = { name: "for", type: 6, value: "1400000000000000001" }
const attachment = { name: "file", type: 11, value: "1500000000000000001" }

it.each([
	{ says: "its text after a file", options: [attachment, text], heard: "Summarize this" },
	{ says: "its text after a person", options: [user, text], heard: "Summarize this" },
	{ says: "its name when it has only a file", options: [attachment], heard: "/ask" },
	{ says: "its name when it has no options", options: [], heard: "/ask" },
])("reads a command as $says", async ({ options, heard }) => {
	const now = Date.now()
	const body = JSON.stringify({
		type: 2,
		id: "1600000000000000001",
		application_id: "1100000000000000001",
		channel_id: "1300000000000000001",
		token: "interaction-token",
		context: 1,
		user: { id: "42" },
		data: { name: "ask", options },
	})
	const timestamp = String(Math.floor(now / 1000))
	const interaction = await readDiscordInteraction(
		new TextEncoder().encode(body),
		new Headers({
			"x-signature-timestamp": timestamp,
			"x-signature-ed25519": sign(null, Buffer.from(timestamp + body), privateKey).toString("hex"),
		}),
		verifyKey,
		now,
	)
	expect(interaction).toMatchObject({ kind: "message", text: heard })
})
