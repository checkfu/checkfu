import { createHash } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { Socket } from "node:net"
import type { JsonObject } from "@earendil-works/pi-durable"
import type * as Schema from "effect/Schema"

interface OpenAIInputMessage {
	readonly role: string
	readonly text: string
}

export interface RecordedOpenAIRequest {
	readonly id: number
	readonly authorization: string | undefined
	readonly headers: IncomingMessage["headers"]
	readonly model: string | undefined
	readonly body: JsonObject
	readonly bytes: number
	readonly messages: ReadonlyArray<OpenAIInputMessage>
	readonly userTexts: ReadonlyArray<string>
	readonly assistantTexts: ReadonlyArray<string>
	readonly lastUserText: string
	readonly toolNames: ReadonlyArray<string>
	readonly toolOutputs: ReadonlyArray<string>
	readonly aborted: () => boolean
	readonly waitAborted: Promise<void>
}

type ScriptedMessage = {
	readonly text: string
	readonly phase?: "commentary" | "final_answer"
	readonly id?: string
}

export type FakeOpenAIAction =
	| {
			readonly kind: "http_error"
			readonly status: number
			readonly message: string
			/** Seconds the provider asks to wait; 0 by default. */
			readonly retryAfter?: number
	  }
	| {
			readonly kind: "reply"
			readonly text: string
			readonly reasoning?: string
			readonly encryptedReasoning?: string
			readonly messages?: ReadonlyArray<ScriptedMessage>
			readonly holdAfter?: { readonly splitAt: number; readonly release: Promise<void> }
			readonly inputTokens?: number
			readonly outputTokens?: number
			readonly cachedTokens?: number
			readonly incomplete?: "max_output_tokens"
			readonly refusal?: true
	  }
	| {
			readonly kind: "tool_call"
			readonly callId?: string
			readonly name: string
			readonly arguments: Schema.JsonObject
			readonly beforeArguments?: () => Promise<void>
			readonly preamble?: { readonly text: string; readonly release: Promise<void> }
	  }
	| {
			readonly kind: "tool_calls"
			readonly calls: ReadonlyArray<{
				readonly callId?: string
				readonly name: string
				readonly arguments: Schema.JsonObject
			}>
	  }
	| {
			readonly kind: "hold"
			readonly release?: Promise<string | null>
	  }

export interface FakeOpenAIResponsesServer {
	readonly baseUrl: string
	readonly requests: ReadonlyArray<RecordedOpenAIRequest>
	readonly setHandler: (
		handler: (request: RecordedOpenAIRequest) => FakeOpenAIAction | Promise<FakeOpenAIAction>,
	) => void
	readonly waitForRequest: (
		predicate: (request: RecordedOpenAIRequest) => boolean,
		timeoutMs?: number,
	) => Promise<RecordedOpenAIRequest>
	readonly close: () => Promise<void>
}

const isRecord = (value: unknown): value is JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const extractInputMessages = (input: unknown): ReadonlyArray<OpenAIInputMessage> => {
	if (!Array.isArray(input)) {
		return []
	}
	const messages: Array<OpenAIInputMessage> = []
	for (const item of input) {
		if (!isRecord(item) || typeof item.role !== "string") {
			continue
		}
		if (typeof item.content === "string") {
			messages.push({ role: item.role, text: item.content })
			continue
		}
		if (!Array.isArray(item.content)) {
			continue
		}
		const parts: Array<string> = []
		for (const part of item.content) {
			if (isRecord(part) && typeof part.text === "string") {
				parts.push(part.text)
			}
		}
		messages.push({ role: item.role, text: parts.join("") })
	}
	return messages
}

const extractToolNames = (tools: unknown): ReadonlyArray<string> =>
	Array.isArray(tools)
		? tools.flatMap((tool) => (isRecord(tool) && typeof tool.name === "string" ? [tool.name] : []))
		: []

/** Newer models take their tools in `additional_tools` input items instead of the top-level list. */
const extractOfferedToolNames = (body: JsonObject): ReadonlyArray<string> => {
	const input: ReadonlyArray<unknown> = Array.isArray(body.input) ? body.input : []
	return [
		...new Set([
			...extractToolNames(body.tools),
			...input.flatMap((item) =>
				isRecord(item) && item.type === "additional_tools" ? extractToolNames(item.tools) : [],
			),
		]),
	]
}

/** The result of a tool with a grammar, such as codemode, has its own type for models that take one. */
const isToolOutput = (item: unknown): item is JsonObject =>
	isRecord(item) &&
	(item.type === "function_call_output" || item.type === "custom_tool_call_output")

const extractToolOutputsAfterLastUser = (input: unknown): ReadonlyArray<string> => {
	if (!Array.isArray(input)) {
		return []
	}
	const lastUser = input.findLastIndex((item) => isRecord(item) && item.role === "user")
	return input
		.slice(lastUser + 1)
		.flatMap((item) =>
			isToolOutput(item)
				? [typeof item.output === "string" ? item.output : JSON.stringify(item.output)]
				: [],
		)
}

/** What a handler read and asked for when this server made a tool call, and how often in a row it had by then. */
interface MadeCall {
	readonly seen: string
	readonly asked: string
	readonly repeats: number
}

/** The newest call of this server that `input` holds, with the item types that carry it and its result. */
const newestOwnCall = (input: unknown, made: ReadonlyMap<string, MadeCall>) => {
	const items: ReadonlyArray<unknown> = Array.isArray(input) ? input : []
	const own = items.flatMap((item) =>
		isRecord(item) &&
		typeof item.call_id === "string" &&
		typeof item.type === "string" &&
		made.has(item.call_id)
			? [{ id: item.call_id, type: item.type }]
			: [],
	)
	const id = own.at(-1)?.id
	const call = id === undefined ? undefined : made.get(id)
	return call === undefined
		? undefined
		: { ...call, types: own.flatMap((item) => (item.id === id ? [item.type] : [])) }
}

/** A handler that waits for something its request never shows would ask for one tool call until the turn's limit. */
const SAME_CALL_LIMIT = 3

// Codex injects retained results before the instruction that starts the next step.
export const codexToolOutputs = (
	{ body }: RecordedOpenAIRequest,
	callId?: string,
): ReadonlyArray<string> =>
	Array.isArray(body.input)
		? body.input.flatMap((item: unknown) => {
				if (!isToolOutput(item) || (callId !== undefined && item.call_id !== callId)) {
					return []
				}
				const output = item.output
				return typeof output === "string"
					? [output]
					: Array.isArray(output)
						? [
								output
									.flatMap((part: unknown) =>
										isRecord(part) && typeof part.text === "string" ? [part.text] : [],
									)
									.join("\n"),
							]
						: []
			})
		: []

const sseEvent = (event: string, data: JsonObject): string =>
	`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

const writeTextReplyEvents = async (
	res: ServerResponse,
	responseId: string,
	messageId: string,
	text: string,
	inputTokens: number,
	outputTokens: number,
	alreadyCreated: boolean,
	script?: ReadonlyArray<ScriptedMessage>,
	holdAfter?: { readonly splitAt: number; readonly release: Promise<void> },
	incomplete?: "max_output_tokens",
	refusal?: true,
	reasoning?: string,
	encryptedReasoning?: string,
	cachedTokens = 0,
): Promise<void> => {
	if (!alreadyCreated) {
		res.write(
			sseEvent("response.created", {
				type: "response.created",
				response: { id: responseId, status: "in_progress" },
			}),
		)
	}
	const reasoningItemId = `rs_${responseId}`
	const hasReasoning = reasoning !== undefined
	const indexOffset = hasReasoning ? 1 : 0
	if (hasReasoning) {
		res.write(
			sseEvent("response.output_item.added", {
				type: "response.output_item.added",
				output_index: 0,
				item: {
					id: reasoningItemId,
					type: "reasoning",
					summary: [],
					...(encryptedReasoning === undefined ? {} : { encrypted_content: encryptedReasoning }),
				},
			}),
		)
		res.write(
			sseEvent("response.reasoning_summary_part.added", {
				type: "response.reasoning_summary_part.added",
				item_id: reasoningItemId,
				output_index: 0,
				summary_index: 0,
				part: { type: "summary_text", text: "" },
			}),
		)
		res.write(
			sseEvent("response.reasoning_summary_text.delta", {
				type: "response.reasoning_summary_text.delta",
				item_id: reasoningItemId,
				output_index: 0,
				summary_index: 0,
				delta: reasoning,
			}),
		)
		res.write(
			sseEvent("response.output_item.done", {
				type: "response.output_item.done",
				output_index: 0,
				item: {
					id: reasoningItemId,
					type: "reasoning",
					summary: [{ type: "summary_text", text: reasoning }],
					...(encryptedReasoning === undefined ? {} : { encrypted_content: encryptedReasoning }),
				},
			}),
		)
	}
	const messages = (script ?? [{ text }]).map((message, index) => ({
		...message,
		id: message.id ?? `${messageId}_${index}`,
	}))
	const finalIndex = messages.findIndex(({ phase }) => phase === "final_answer")
	const heldIndex = finalIndex === -1 ? 0 : finalIndex
	const status = incomplete === undefined ? "completed" : "incomplete"
	const terminal = `response.${status}`
	const contentPart = (text: string) =>
		refusal === true ? { type: "refusal", refusal: text } : { type: "output_text", text }
	const deltaType = refusal === true ? "response.refusal.delta" : "response.output_text.delta"
	let pendingHold = holdAfter
	for (const [index, { id, text, phase }] of messages.entries()) {
		const outputIndex = index + indexOffset
		res.write(
			sseEvent("response.output_item.added", {
				type: "response.output_item.added",
				output_index: outputIndex,
				item: {
					id,
					type: "message",
					role: "assistant",
					...(phase === undefined ? {} : { phase }),
					status: "in_progress",
					content: [],
				},
			}),
		)
		res.write(
			sseEvent("response.content_part.added", {
				type: "response.content_part.added",
				item_id: id,
				output_index: outputIndex,
				content_index: 0,
				part: contentPart(""),
			}),
		)
		const splitAt =
			(index === heldIndex ? pendingHold?.splitAt : undefined) ??
			Math.max(1, Math.floor(text.length / 2))
		const chunks = text.length > 1 ? [text.slice(0, splitAt), text.slice(splitAt)] : [text]
		for (const delta of chunks) {
			res.write(
				sseEvent(deltaType, {
					type: deltaType,
					item_id: id,
					output_index: outputIndex,
					content_index: 0,
					delta,
				}),
			)
			if (pendingHold !== undefined && index === heldIndex) {
				await pendingHold.release
				pendingHold = undefined
				if (res.destroyed) {
					return
				}
			}
		}
		res.write(
			sseEvent("response.output_item.done", {
				type: "response.output_item.done",
				output_index: outputIndex,
				item: {
					id,
					type: "message",
					role: "assistant",
					...(phase === undefined ? {} : { phase }),
					status,
					content: [contentPart(text)],
				},
			}),
		)
	}
	res.write(
		sseEvent(terminal, {
			type: terminal,
			response: {
				id: responseId,
				status,
				...(incomplete === undefined ? {} : { incomplete_details: { reason: incomplete } }),
				output: [
					...(hasReasoning
						? [
								{
									id: reasoningItemId,
									type: "reasoning",
									summary: [{ type: "summary_text", text: reasoning }],
									...(encryptedReasoning === undefined
										? {}
										: { encrypted_content: encryptedReasoning }),
								},
							]
						: []),
					...messages.map(({ id, text, phase }) => ({
						id,
						type: "message",
						role: "assistant",
						status,
						...(phase === undefined ? {} : { phase }),
						content: [contentPart(text)],
					})),
				],
				usage: {
					input_tokens: inputTokens,
					output_tokens: outputTokens,
					total_tokens: inputTokens + outputTokens,
					input_tokens_details: { cached_tokens: cachedTokens },
				},
			},
		}),
	)
	res.end()
}

const writeToolCallEvents = async (
	res: ServerResponse,
	responseId: string,
	callId: string,
	name: string,
	args: Schema.JsonObject,
	preamble?: { readonly text: string; readonly release: Promise<void> },
	beforeArguments?: () => Promise<void>,
): Promise<void> => {
	const item = {
		id: `fc_${callId}`,
		type: "function_call",
		call_id: callId,
		name,
		arguments: JSON.stringify(args),
		status: "completed",
	}
	res.write(
		sseEvent("response.created", {
			type: "response.created",
			response: { id: responseId, status: "in_progress" },
		}),
	)
	const output: Array<JsonObject> = []
	let outputIndex = 0
	if (preamble !== undefined) {
		const messageId = `msg_${responseId}_pre`
		const messageItem: JsonObject = {
			id: messageId,
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: preamble.text, annotations: [] }],
		}
		res.write(
			sseEvent("response.output_item.added", {
				type: "response.output_item.added",
				output_index: outputIndex,
				item: { ...messageItem, status: "in_progress", content: [] },
			}),
		)
		res.write(
			sseEvent("response.content_part.added", {
				type: "response.content_part.added",
				item_id: messageId,
				output_index: outputIndex,
				content_index: 0,
				part: { type: "output_text", text: "", annotations: [] },
			}),
		)
		res.write(
			sseEvent("response.output_text.delta", {
				type: "response.output_text.delta",
				item_id: messageId,
				output_index: outputIndex,
				content_index: 0,
				delta: preamble.text,
			}),
		)
		await preamble.release
		if (res.writableEnded || res.destroyed) {
			return
		}
		res.write(
			sseEvent("response.output_text.done", {
				type: "response.output_text.done",
				item_id: messageId,
				output_index: outputIndex,
				content_index: 0,
				text: preamble.text,
			}),
		)
		res.write(
			sseEvent("response.content_part.done", {
				type: "response.content_part.done",
				item_id: messageId,
				output_index: outputIndex,
				content_index: 0,
				part: { type: "output_text", text: preamble.text, annotations: [] },
			}),
		)
		res.write(
			sseEvent("response.output_item.done", {
				type: "response.output_item.done",
				output_index: outputIndex,
				item: messageItem,
			}),
		)
		output.push(messageItem)
		outputIndex += 1
	}
	res.write(
		sseEvent("response.output_item.added", {
			type: "response.output_item.added",
			output_index: outputIndex,
			item: { ...item, arguments: "", status: "in_progress" },
		}),
	)
	await beforeArguments?.()
	res.write(
		sseEvent("response.function_call_arguments.delta", {
			type: "response.function_call_arguments.delta",
			item_id: item.id,
			output_index: outputIndex,
			delta: item.arguments,
		}),
	)
	res.write(
		sseEvent("response.function_call_arguments.done", {
			type: "response.function_call_arguments.done",
			item_id: item.id,
			output_index: outputIndex,
			arguments: item.arguments,
		}),
	)
	res.write(
		sseEvent("response.output_item.done", {
			type: "response.output_item.done",
			output_index: outputIndex,
			item,
		}),
	)
	output.push(item)
	res.write(
		sseEvent("response.completed", {
			type: "response.completed",
			response: {
				id: responseId,
				status: "completed",
				output,
				usage: {
					input_tokens: 12,
					output_tokens: 6,
					total_tokens: 18,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		}),
	)
	res.end()
}

const readBody = (req: IncomingMessage): Promise<string> =>
	new Promise((resolve, reject) => {
		const chunks: Array<Buffer> = []
		req.on("data", (chunk: Buffer) => chunks.push(chunk))
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
		req.on("error", reject)
	})

export const startFakeOpenAIResponsesServer = async (
	initialHandler: (request: RecordedOpenAIRequest) => FakeOpenAIAction | Promise<FakeOpenAIAction>,
	observe?: (received: number, finished: number) => void,
): Promise<FakeOpenAIResponsesServer> => {
	let handler = initialHandler
	let nextId = 1
	const requests: Array<RecordedOpenAIRequest> = []
	const waiters: Array<{
		readonly predicate: (request: RecordedOpenAIRequest) => boolean
		readonly resolve: (request: RecordedOpenAIRequest) => void
	}> = []
	const sockets = new Set<Socket>()
	const madeCalls = new Map<string, MadeCall>()

	const server = createServer((req, res) => {
		void (async () => {
			if (req.method !== "POST" || req.url !== "/v1/responses") {
				res.writeHead(404, { "content-type": "application/json" })
				res.end(JSON.stringify({ error: { message: "Not found" } }))
				return
			}

			if (observe) {
				const received = performance.now()
				res.once("finish", () => observe(received, performance.now()))
			}
			const raw = await readBody(req)
			const parsed = JSON.parse(raw) as unknown
			const body = isRecord(parsed) ? parsed : {}
			const messages = extractInputMessages(body.input)
			const userTexts = messages.filter((m) => m.role === "user").map((m) => m.text)
			const assistantTexts = messages.filter((m) => m.role === "assistant").map((m) => m.text)
			const id = nextId++

			let aborted = false
			let resolveAborted!: () => void
			const waitAborted = new Promise<void>((resolve) => {
				resolveAborted = resolve
			})
			const markAborted = () => {
				if (res.writableEnded || aborted) {
					return
				}
				aborted = true
				resolveAborted()
			}
			req.on("aborted", markAborted)
			res.on("close", markAborted)

			const record: RecordedOpenAIRequest = {
				id,
				authorization: req.headers.authorization,
				headers: req.headers,
				model: typeof body.model === "string" ? body.model : undefined,
				body,
				bytes: Buffer.byteLength(raw),
				messages,
				userTexts,
				assistantTexts,
				lastUserText: userTexts.at(-1) ?? "",
				toolNames: extractOfferedToolNames(body),
				toolOutputs: extractToolOutputsAfterLastUser(body.input),
				aborted: () => aborted,
				waitAborted,
			}
			requests.push(record)

			for (let i = waiters.length - 1; i >= 0; i--) {
				const waiter = waiters[i]
				if (waiter !== undefined && waiter.predicate(record)) {
					waiters.splice(i, 1)
					waiter.resolve(record)
				}
			}

			const action = await handler(record)
			if (res.destroyed || aborted) {
				return
			}
			const asked =
				action.kind === "tool_call"
					? JSON.stringify([[action.name, action.arguments]])
					: action.kind === "tool_calls"
						? JSON.stringify(action.calls.map((call) => [call.name, call.arguments]))
						: undefined
			const seen = createHash("sha256")
				.update(JSON.stringify([record.messages, record.toolOutputs]))
				.digest("hex")
			const before = newestOwnCall(body.input, madeCalls)
			const repeats =
				before !== undefined && before.asked === asked && before.seen === seen
					? before.repeats + 1
					: 1
			if (before !== undefined && repeats >= SAME_CALL_LIMIT) {
				const message = `The fake model's handler asked for the same tool call ${repeats} times in a row and read nothing new in between: its messages and tool results were unchanged, though its call came back as ${before.types.join(" and ")}. The handler waits for something the request does not show, or this fake does not read that result.`
				process.stderr.write(`${message}\n`)
				res.writeHead(400, { "content-type": "application/json" })
				res.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }))
				return
			}
			const made = asked === undefined ? undefined : { seen, asked, repeats }
			if (action.kind === "http_error") {
				res.writeHead(action.status, {
					"content-type": "application/json",
					"retry-after": String(action.retryAfter ?? 0),
				})
				res.end(
					JSON.stringify({
						error: {
							message: action.message,
							type: action.status === 429 ? "rate_limit_error" : "server_error",
						},
					}),
				)
				return
			}

			const responseId = `resp_fake_${id}`
			const messageId = `msg_fake_${id}`
			res.writeHead(200, {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache",
			})

			if (action.kind === "reply") {
				await writeTextReplyEvents(
					res,
					responseId,
					messageId,
					action.text,
					action.inputTokens ?? 12,
					action.outputTokens ?? 6,
					false,
					action.messages,
					action.holdAfter,
					action.incomplete,
					action.refusal,
					action.reasoning,
					action.encryptedReasoning,
					action.cachedTokens,
				)
				return
			}

			if (action.kind === "tool_call") {
				const callId = action.callId ?? `call_fake_${id}`
				if (made !== undefined) {
					madeCalls.set(callId, made)
				}
				await writeToolCallEvents(
					res,
					responseId,
					callId,
					action.name,
					action.arguments,
					action.preamble,
					action.beforeArguments,
				)
				return
			}

			if (action.kind === "tool_calls") {
				res.write(
					sseEvent("response.created", {
						type: "response.created",
						response: { id: responseId, status: "in_progress" },
					}),
				)
				const outputs: Array<JsonObject> = []
				for (const [index, call] of action.calls.entries()) {
					const callId = call.callId ?? `call_fake_${id}_${index}`
					if (made !== undefined) {
						madeCalls.set(callId, made)
					}
					const itemId = `fc_${callId}`
					const serialized = JSON.stringify(call.arguments)
					res.write(
						sseEvent("response.output_item.added", {
							type: "response.output_item.added",
							output_index: index,
							item: {
								id: itemId,
								type: "function_call",
								call_id: callId,
								name: call.name,
								arguments: "",
								status: "in_progress",
							},
						}),
					)
					res.write(
						sseEvent("response.function_call_arguments.delta", {
							type: "response.function_call_arguments.delta",
							item_id: itemId,
							output_index: index,
							delta: serialized,
						}),
					)
					const completed: JsonObject = {
						id: itemId,
						type: "function_call",
						call_id: callId,
						name: call.name,
						arguments: serialized,
						status: "completed",
					}
					outputs.push(completed)
					res.write(
						sseEvent("response.output_item.done", {
							type: "response.output_item.done",
							output_index: index,
							item: completed,
						}),
					)
				}
				res.write(
					sseEvent("response.completed", {
						type: "response.completed",
						response: {
							id: responseId,
							status: "completed",
							output: outputs,
							usage: {
								input_tokens: 15,
								output_tokens: 10,
								total_tokens: 25,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					}),
				)
				res.end()
				return
			}

			res.write(
				sseEvent("response.created", {
					type: "response.created",
					response: { id: responseId, status: "in_progress" },
				}),
			)
			if (action.release === undefined) {
				return
			}

			const released = await Promise.race([action.release, waitAborted.then(() => undefined)])
			if (aborted || res.destroyed || res.writableEnded) {
				return
			}
			if (released === null || released === undefined) {
				res.end()
				return
			}
			await writeTextReplyEvents(res, responseId, messageId, released, 12, 6, true)
		})().catch((error: unknown) => {
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "application/json" })
			}
			if (!res.writableEnded) {
				res.end(JSON.stringify({ error: { message: String(error) } }))
			}
		})
	})

	server.on("connection", (socket) => {
		sockets.add(socket)
		socket.on("close", () => sockets.delete(socket))
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", () => resolve())
	})
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Expected TCP address for fake OpenAI server")
	}

	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		requests,
		setHandler: (next) => {
			handler = next
		},
		waitForRequest: (predicate, timeoutMs = 15_000) => {
			const existing = requests.find(predicate)
			if (existing !== undefined) {
				return Promise.resolve(existing)
			}
			return new Promise<RecordedOpenAIRequest>((resolve, reject) => {
				const timer = setTimeout(() => {
					const idx = waiters.indexOf(entry)
					if (idx !== -1) {
						waiters.splice(idx, 1)
					}
					reject(new Error(`Timed out after ${timeoutMs}ms waiting for fake OpenAI request`))
				}, timeoutMs)
				const entry = {
					predicate,
					resolve: (request: RecordedOpenAIRequest) => {
						clearTimeout(timer)
						resolve(request)
					},
				}
				waiters.push(entry)
			})
		},
		close: async () => {
			for (const socket of sockets) {
				socket.destroy()
			}
			await new Promise<void>((resolve) => {
				server.close(() => {
					resolve()
				})
			})
		},
	}
}
