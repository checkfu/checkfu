import { expect, it } from "vitest"
import { sendChannelMessage } from "../src/Workspace/ChannelMessageTool.ts"
import type { SentChannelMessage } from "../src/Workspace/ChannelMessageTool.ts"

const answer = (args: { readonly take_replies?: boolean }, sent: SentChannelMessage) =>
	sendChannelMessage(
		{ text: "Daily report", ...args },
		{
			capture: () => ({ read: () => Promise.reject(new Error("Unexpected file.")) }),
			saveFile: () => Promise.reject(new Error("Unexpected file.")),
			send: () => Promise.resolve(sent),
		},
	)

it("tells the agent whether replies to a message it sent come to its session", async () => {
	const sent = { ok: true, id: "chm_1", conversation_id: "chc_1" } as const
	expect(await answer({}, sent)).toEqual({
		content: [{ type: "text", text: "Sent message chm_1 to conversation chc_1." }],
		isError: false,
	})
	expect(await answer({ take_replies: true }, { ...sent, takes_replies: true })).toEqual({
		content: [
			{
				type: "text",
				text: "Sent message chm_1 to conversation chc_1. Replies in its thread come to this session.",
			},
		],
		isError: false,
	})
	expect(await answer({ take_replies: true }, { ...sent, takes_replies: false })).toMatchObject({
		content: [{ text: expect.stringContaining("Do not send it again.") }],
		isError: false,
	})
})
