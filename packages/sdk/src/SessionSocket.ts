import { fromApiErrorEnvelope, makeApiStatusError, parseApiErrorEnvelope } from "./ErrorClasses.ts"
import { isJsonObject, isJsonArray, parseJson } from "./JsonParse.ts"
import { WORKSPACE_HEADER } from "./TransportCore.ts"

export interface SessionToolChannel {
	readonly sessionId: string
	/** Submit one result and wait for its committed event id. */
	readonly submit: (result: {
		readonly id?: string
		readonly custom_tool_use_id: string
		readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
		readonly is_error: boolean
	}) => Promise<string>
}

export interface SessionTransportOptions {
	readonly transport?: "sse" | "websocket" | undefined
	/** A new channel is supplied for each authenticated socket, including after reconnect. */
	readonly onToolChannel?: ((channel: SessionToolChannel) => void) | undefined
}

/** The error of a refused tool result, as the HTTP client raises it for the same answer. */
const refusal = (status: number, receipt: string): Error => {
	let envelope: ReturnType<typeof parseApiErrorEnvelope>
	try {
		envelope = parseApiErrorEnvelope(parseJson(receipt))
	} catch {
		envelope = undefined
	}
	return envelope === undefined
		? makeApiStatusError(status, `Tool result refused (HTTP ${status}).`)
		: fromApiErrorEnvelope(envelope, { status })
}

export const openSessionSocket =
	(sessionId: string, onChannel: SessionTransportOptions["onToolChannel"]) =>
	(address: string, headers: Headers, signal: AbortSignal): Promise<Response> => {
		const url = new URL(address)
		url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
		signal.throwIfAborted()
		const socket = new WebSocket(url)
		socket.binaryType = "arraybuffer"
		const response = Promise.withResolvers<Response>()
		let pending: PromiseWithResolvers<string> | undefined
		let stream: ReadableStreamDefaultController<Uint8Array> | undefined
		let closed = false
		const end = () => {
			if (closed) {
				return
			}
			closed = true
			signal.removeEventListener("abort", end)
			const error = new Error("Session socket disconnected.")
			response.reject(error)
			pending?.reject(error)
			stream?.close()
			socket.close()
		}
		signal.addEventListener("abort", end, { once: true })
		socket.addEventListener("close", end)
		socket.addEventListener("error", end)
		socket.addEventListener("open", () => {
			if (closed || socket.url !== url.href) {
				return end()
			}
			socket.send(
				JSON.stringify({
					authorization: headers.get("authorization"),
					workspace: headers.get(WORKSPACE_HEADER),
					cursor: headers.get("last-event-id"),
					version: headers.get("checkfu-version"),
				}),
			)
		})
		const channel: SessionToolChannel = {
			sessionId,
			submit: async (result) => {
				if (closed || pending || socket.readyState !== 1) {
					throw new Error("No available tool channel.")
				}
				const ack = Promise.withResolvers<string>()
				pending = ack
				const timeout = setTimeout(end, 30_000)
				try {
					socket.send(JSON.stringify({ ...result, type: "user.custom_tool_result" }))
					return await ack.promise
				} finally {
					clearTimeout(timeout)
					pending = undefined
				}
			},
		}
		socket.addEventListener("message", (message: MessageEvent<string | ArrayBuffer>) => {
			if (closed) {
				return
			}
			try {
				if (typeof message.data !== "string" && stream) {
					if ((stream.desiredSize ?? 0) < 0) {
						return end()
					}
					stream.enqueue(new Uint8Array(message.data))
					return
				}
				if (typeof message.data !== "string") {
					return end()
				}
				const frame = parseJson(message.data)
				if (!isJsonObject(frame)) {
					return end()
				}
				if (stream) {
					if (!pending || typeof frame.ack !== "number" || typeof frame.receipt !== "string") {
						return end()
					}
					if (frame.ack !== 200) {
						pending.reject(refusal(frame.ack, frame.receipt))
						return
					}
					const receipt = parseJson(frame.receipt)
					const event =
						isJsonObject(receipt) && isJsonArray(receipt.data) ? receipt.data[0] : undefined
					if (!isJsonObject(event) || typeof event.id !== "string") {
						return end()
					}
					pending.resolve(event.id)
					return
				}
				if (typeof frame.status !== "number") {
					return end()
				}
				if (frame.status !== 200) {
					response.resolve(
						new Response(frame.status === 204 ? null : String(frame.error ?? ""), {
							status: frame.status,
							headers: { "content-type": "application/json" },
						}),
					)
					end()
					return
				}
				const body = new ReadableStream<Uint8Array>(
					{
						start(controller) {
							stream = controller
						},
						cancel() {
							stream = undefined
							end()
						},
					},
					new ByteLengthQueuingStrategy({ highWaterMark: 4_194_304 }),
				)
				onChannel?.(channel)
				response.resolve(
					new Response(body, {
						headers: {
							"content-type": "text/event-stream",
							...(typeof frame.requestId === "string" ? { "request-id": frame.requestId } : {}),
						},
					}),
				)
			} catch {
				end()
			}
		})
		return response.promise
	}
