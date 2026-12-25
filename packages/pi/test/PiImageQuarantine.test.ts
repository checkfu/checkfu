import type { AssistantMessageEvent, Context } from "@earendil-works/pi-ai"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { describe, expect, it, vi } from "vitest"
import { REJECTED_IMAGE_TEXT, dropRejectedImages } from "../src/Pi/PiImageQuarantine.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const base = makeScriptedPiModels(() => Promise.reject(new Error("unused")))
const model = base.getModel("openai", "gpt-4.1")
if (model === undefined) {
	throw new Error("Expected openai/gpt-4.1 in the test catalog.")
}

type Step = { readonly refuse: string } | { readonly reply: string }

const image = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" })

const asking = (...images: ReadonlyArray<string>): Context => ({
	messages: [
		{
			role: "user",
			content: [{ type: "text", text: "What is this?" }, ...images.map(image)],
			timestamp: 0,
		},
	],
})

const harness = (steps: ReadonlyArray<Step>) => {
	const sent: Array<Context> = []
	const respond = (context: Context) => {
		const output = createAssistantMessageEventStream()
		const step = steps[sent.length] ?? { reply: "unscripted" }
		sent.push(context)
		const reply = makeAssistantReply(model, null, "reply" in step ? step.reply : "", 20, 5)
		const events: ReadonlyArray<AssistantMessageEvent> =
			"refuse" in step
				? [
						{ type: "start", partial: { ...reply, content: [] } },
						{
							type: "error",
							reason: "error",
							error: { ...reply, content: [], stopReason: "error", errorMessage: step.refuse },
						},
					]
				: [
						{ type: "start", partial: { ...reply, content: [] } },
						{ type: "text_start", contentIndex: 0, partial: reply },
						{ type: "text_delta", contentIndex: 0, delta: step.reply, partial: reply },
						{ type: "text_end", contentIndex: 0, content: step.reply, partial: reply },
						{ type: "done", reason: "stop", message: reply },
					]
		for (const event of events) {
			output.push(event)
		}
		output.end()
		return output
	}
	const models = dropRejectedImages(
		{
			...base,
			stream: (_model, context) => respond(context),
			streamSimple: (_model, context) => respond(context),
		},
		"sess_images",
	)
	const ask = async (context: Context) => {
		const types: Array<AssistantMessageEvent["type"]> = []
		const source = models.streamSimple(model, context, {})
		for await (const event of source) {
			types.push(event.type)
		}
		return { message: await source.result(), types }
	}
	const blocks = (index: number) =>
		sent[index]?.messages.flatMap((message): Array<unknown> =>
			typeof message.content === "string" ? [message.content] : [...message.content],
		)
	return { ask, sent, blocks }
}

const kept = { type: "text", text: "What is this?" }
const dropped = { type: "text", text: REJECTED_IMAGE_TEXT }

describe("dropRejectedImages", () => {
	it("sends a request refused over an image again without its images, and answers", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const { ask, sent, blocks } = harness([
			{ refuse: "400 Could not process image" },
			{ reply: "I cannot see the image." },
		])
		const { message, types } = await ask(asking("AAAA"))
		expect(message.stopReason).toBe("stop")
		expect(message.content).toEqual([{ type: "text", text: "I cannot see the image." }])
		expect(types).toEqual(["start", "text_start", "text_delta", "text_end", "done"])
		expect(sent).toHaveLength(2)
		expect(blocks(0)).toEqual([kept, image("AAAA")])
		expect(blocks(1)).toEqual([kept, dropped])
		expect(warn).toHaveBeenCalledWith(
			"pi model request retried without images",
			expect.objectContaining({ session_id: "sess_images", images: 1 }),
		)
		warn.mockRestore()
	})

	it("leaves a refused image out of every later request, and still sends other images", async () => {
		const { ask, sent, blocks } = harness([
			{ refuse: "400 Invalid image data" },
			{ reply: "First." },
			{ reply: "Second." },
			{ reply: "Third." },
		])
		await ask(asking("BAD"))
		expect((await ask(asking("BAD"))).message.stopReason).toBe("stop")
		expect(sent).toHaveLength(3)
		expect(blocks(2)).toEqual([kept, dropped])
		await ask(asking("BAD", "GOOD"))
		expect(sent).toHaveLength(4)
		expect(blocks(3)).toEqual([kept, dropped, image("GOOD")])
	})

	it("replaces a refused image a tool returned", async () => {
		const { ask, sent, blocks } = harness([
			{ refuse: "400 image exceeds the size limit" },
			{ reply: "Done." },
		])
		await ask({
			messages: [
				{ role: "user", content: "Take a screenshot.", timestamp: 0 },
				{
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "screenshot",
					content: [image("SHOT")],
					isError: false,
					timestamp: 1,
				},
			],
		})
		expect(sent).toHaveLength(2)
		expect(blocks(1)).toEqual(["Take a screenshot.", dropped].flat())
	})

	it("does not send again a request refused for another reason, or one without images", async () => {
		const other = harness([{ refuse: "400 Invalid tool schema" }])
		const refused = await other.ask(asking("AAAA"))
		expect(refused.message.stopReason).toBe("error")
		expect(refused.types).toEqual(["start", "error"])
		expect(other.sent).toHaveLength(1)

		const plain = harness([{ refuse: "400 Could not process image" }])
		expect((await plain.ask(asking())).message.stopReason).toBe("error")
		expect(plain.sent).toHaveLength(1)

		const busy = harness([{ refuse: "429 Too many images per minute" }])
		expect((await busy.ask(asking("AAAA"))).message.stopReason).toBe("error")
		expect(busy.sent).toHaveLength(1)
	})

	it("passes a second refusal through", async () => {
		const { ask, sent } = harness([
			{ refuse: "400 Could not process image" },
			{ refuse: "400 Could not process image" },
		])
		const { message, types } = await ask(asking("AAAA"))
		expect(message.stopReason).toBe("error")
		expect(types).toEqual(["start", "error"])
		expect(sent).toHaveLength(2)
	})
})
