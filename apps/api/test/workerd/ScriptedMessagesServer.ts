import * as Schema from "effect/Schema"
import { once } from "node:events"
import { createServer } from "node:http"
import type { ServerResponse } from "node:http"
import { text as requestText } from "node:stream/consumers"

interface ModelCall {
	readonly path: string | undefined
	readonly body: string
	readonly model: string
	readonly apiKey: string | ReadonlyArray<string> | undefined
	readonly authorization: string | undefined
}
type ModelAnswer =
	| { readonly redirect: string }
	| {
			readonly status: 400 | 429
			readonly error: { readonly type: string; readonly message: string }
	  }
	| { readonly held: () => void }
	| ({
			readonly usage?: {
				readonly cache_read_input_tokens: number
				readonly cache_creation_input_tokens: number
			}
			readonly usageFrames?: {
				readonly start: Schema.JsonObject
				readonly delta: Schema.JsonObject
			}
			readonly chatUsage?: Schema.JsonObject
	  } & (
			| {
					readonly text: string
					readonly reasoning?: string
					readonly reasoningSignature?: string
					readonly stop?: "max_tokens" | "refusal"
					readonly closeChatAtEof?: boolean
					readonly waitForChatUsage?: Promise<void>
					readonly holdAfter?: {
						readonly splitAt: number
						readonly release: Promise<void>
						readonly onClose?: () => void
					}
			  }
			| {
					readonly tool: string
					readonly id: string
					readonly input: Schema.JsonObject
					readonly chatToolIndex?: number
			  }
	  ))
	| { readonly hold: true }

const decodeModel = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ model: Schema.String })),
)

const answerChat = async (
	res: ServerResponse,
	model: string,
	callNumber: number,
	reply: Extract<ModelAnswer, { readonly text: string } | { readonly tool: string }>,
) => {
	const common = {
		id: `chatcmpl-fixture-${callNumber}`,
		model,
		object: "chat.completion.chunk",
		created: 42,
	}
	const write = (choices: ReadonlyArray<Schema.JsonObject>, usage?: Schema.JsonObject) =>
		res.write(`data: ${JSON.stringify({ ...common, choices, usage })}\n\n`)
	const delta = (value: Schema.JsonObject, finish_reason: string | null = null) =>
		write([{ index: 0, delta: value, finish_reason }])
	res.writeHead(200, { "content-type": "text/event-stream" })
	delta({ role: "assistant" })
	if (!("tool" in reply) && reply.reasoning !== undefined) {
		delta({ reasoning: reply.reasoning })
	}
	if ("tool" in reply) {
		delta({
			tool_calls: [
				{
					index: reply.chatToolIndex ?? 0,
					id: reply.id,
					type: "function",
					function: { name: reply.tool, arguments: JSON.stringify(reply.input) },
				},
			],
		})
	} else if (reply.holdAfter === undefined) {
		delta({ content: reply.text })
	} else {
		const { splitAt, release, onClose } = reply.holdAfter
		if (onClose !== undefined) {
			res.once("close", onClose)
		}
		delta({ content: reply.text.slice(0, splitAt) })
		await release
		if (res.destroyed) {
			return
		}
		delta({ content: reply.text.slice(splitAt) })
	}
	const chatStops = { max_tokens: "length", refusal: "content_filter" }
	delta(
		{},
		"tool" in reply ? "tool_calls" : reply.stop === undefined ? "stop" : chatStops[reply.stop],
	)
	if ("text" in reply && reply.waitForChatUsage !== undefined) {
		await reply.waitForChatUsage
		if (res.destroyed) {
			return
		}
	}
	write([], reply.chatUsage ?? { prompt_tokens: 19, completion_tokens: 7 })
	res.end("tool" in reply || !reply.closeChatAtEof ? "data: [DONE]\n\n" : undefined)
}

export const startScriptedMessagesServer = async (
	answer: (call: ModelCall) => ModelAnswer | Promise<ModelAnswer>,
) => {
	const calls: Array<ModelCall> = []
	const server = createServer((req, res) => {
		void (async () => {
			const body = await requestText(req)
			const { model } = decodeModel(body)
			const call = {
				path: req.url,
				body,
				model,
				apiKey: req.headers["x-api-key"],
				authorization: req.headers.authorization,
			}
			calls.push(call)
			const callNumber = calls.length
			const reply = await answer(call)
			if ("held" in reply) {
				res.once("close", reply.held)
				return
			}
			if ("redirect" in reply) {
				res.writeHead(307, { location: reply.redirect }).end()
				return
			}
			if ("status" in reply) {
				res.writeHead(reply.status, { "content-type": "application/json", "retry-after": "0" })
				res.end(JSON.stringify({ type: "error", error: reply.error }))
				return
			}
			if ("hold" in reply) {
				res.writeHead(200, { "content-type": "text/event-stream" })
				res.flushHeaders()
				return
			}
			if (req.url?.endsWith("/chat/completions")) {
				await answerChat(res, model, callNumber, reply)
				return
			}
			const hasReasoning = !("tool" in reply) && reply.reasoning !== undefined
			const bodyIndex = hasReasoning ? 1 : 0
			const events = [
				{
					type: "message_start",
					message: {
						id: `msg_fixture_${callNumber}`,
						type: "message",
						model,
						role: "assistant",
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: reply.usageFrames?.start ?? {
							input_tokens: 19,
							output_tokens: 0,
							cache_read_input_tokens: reply.usage?.cache_read_input_tokens ?? 0,
							cache_creation_input_tokens: reply.usage?.cache_creation_input_tokens ?? 0,
						},
					},
				},
				...(hasReasoning
					? [
							{
								type: "content_block_start",
								index: 0,
								content_block: { type: "thinking", thinking: "" },
							},
							{
								type: "content_block_delta",
								index: 0,
								delta: { type: "thinking_delta", thinking: reply.reasoning },
							},
							...(reply.reasoningSignature === undefined
								? []
								: [
										{
											type: "content_block_delta",
											index: 0,
											delta: { type: "signature_delta", signature: reply.reasoningSignature },
										},
									]),
							{ type: "content_block_stop", index: 0 },
						]
					: []),
				{
					type: "content_block_start",
					index: bodyIndex,
					content_block:
						"tool" in reply
							? { type: "tool_use", id: reply.id, name: reply.tool, input: {} }
							: { type: "text", text: "" },
				},
				{
					type: "content_block_delta",
					index: bodyIndex,
					delta:
						"tool" in reply
							? { type: "input_json_delta", partial_json: JSON.stringify(reply.input) }
							: { type: "text_delta", text: reply.text },
				},
				{ type: "content_block_stop", index: bodyIndex },
				{
					type: "message_delta",
					delta: {
						stop_reason: "tool" in reply ? "tool_use" : (reply.stop ?? "end_turn"),
						stop_sequence: null,
					},
					usage: reply.usageFrames?.delta ?? { input_tokens: 19, output_tokens: 7 },
				},
				{ type: "message_stop" },
			]
			res.writeHead(200, { "content-type": "text/event-stream" })
			if ("text" in reply && reply.holdAfter !== undefined) {
				const write = (event: { readonly type: string }) =>
					res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
				const { splitAt, release, onClose } = reply.holdAfter
				if (onClose !== undefined) {
					res.once("close", onClose)
				}
				for (const event of events) {
					if (event.type === "content_block_delta") {
						const delta = (text: string) => ({ ...event, delta: { type: "text_delta", text } })
						write(delta(reply.text.slice(0, splitAt)))
						await release
						if (res.destroyed) {
							return
						}
						write(delta(reply.text.slice(splitAt)))
					} else {
						write(event)
					}
				}
				res.end()
				return
			}
			res.end(
				events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
			)
		})().catch(() => res.writeHead(400).end())
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Missing provider address.")
	}
	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		calls,
		close: async () => {
			server.closeAllConnections()
			await new Promise<void>((resolve) => {
				server.close(() => resolve())
			})
		},
	}
}
