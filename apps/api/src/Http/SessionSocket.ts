import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { MAX_EVENTS_BODY_BYTES } from "@checkfu/sdk/Limits"
import * as Effect from "effect/Effect"
import * as RequestService from "effect/http/HttpServerRequest"
import * as ServerResponse from "effect/http/HttpServerResponse"
import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import { requestPath } from "./HttpHelpers.ts"

declare const WebSocketPair: new () => { 0: WebSocket; 1: WebSocket & { accept(): void } }
const start = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			authorization: Schema.String,
			workspace: Schema.NullOr(Schema.String),
			cursor: Schema.NullOr(Schema.String),
			version: Schema.NullOr(Schema.String),
		}),
	),
)
const result = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			type: Schema.Literal("user.custom_tool_result"),
		}),
	),
)

/** Binary frames are unchanged event stream bytes. Control and result frames are JSON text. */
const connect = (url: URL, dispatch: (request: Request) => Promise<Response>) => {
	const pair = new WebSocketPair()
	const socket = pair[1]
	socket.accept()
	const controller = new AbortController()
	const { signal } = controller
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
	let state: "auth" | "opening" | "ready" | "writing" = "auth"
	const close = (code: number) => {
		if (signal.aborted) {
			return
		}
		clearTimeout(deadline)
		controller.abort()
		void reader?.cancel().catch(() => undefined)
		if (socket.readyState === 1) {
			socket.close(code)
		}
	}
	const deadline = setTimeout(() => close(1008), 10_000)
	socket.addEventListener("close", () => close(1000))
	socket.addEventListener("error", () => close(1011))
	const headers = new Headers()
	const read = async () => {
		const response = await dispatch(new Request(url, { headers, signal }))
		if (signal.aborted) {
			await response.body?.cancel()
			return
		}
		if (response.status !== 200 || !response.body) {
			socket.send(JSON.stringify({ status: response.status, error: await response.text() }))
			close(1000)
			return
		}
		reader = response.body.getReader()
		state = "ready"
		socket.send(JSON.stringify({ status: 200, requestId: response.headers.get("request-id") }))
		while (!signal.aborted) {
			const chunk = await reader.read()
			if (chunk.done) {
				close(1000)
				return
			}
			if (socket.bufferedAmount > 4 * 1024 * 1024) {
				close(1013)
				return
			}
			socket.send(chunk.value.slice())
		}
	}
	const write = async (data: string) => {
		const target = new URL(url)
		target.pathname = target.pathname.slice(0, -"/stream".length)
		target.search = ""
		const outgoing = new Headers(headers)
		outgoing.delete("last-event-id")
		outgoing.set("content-type", "application/json")
		const response = await dispatch(
			new Request(target, {
				method: "POST",
				headers: outgoing,
				body: '{"events":[' + data + "]}",
				signal,
			}),
		)
		const receipt = await response.text()
		if (signal.aborted) {
			return
		}
		state = "ready"
		socket.send(JSON.stringify({ ack: response.status, receipt }))
	}
	socket.addEventListener("message", (message: MessageEvent<unknown>) => {
		const data = message.data
		if (typeof data !== "string" || data.length > MAX_EVENTS_BODY_BYTES) {
			return close(1009)
		}
		if (state === "auth") {
			if (data.length > 16_384) {
				return close(1009)
			}
			const frame = Option.getOrNull(start(data))
			if (!frame) {
				return close(1008)
			}
			try {
				headers.set("authorization", frame.authorization)
				if (frame.workspace !== null) {
					headers.set(WORKSPACE_HEADER, frame.workspace)
				}
				if (frame.cursor !== null) {
					headers.set("last-event-id", frame.cursor)
				}
				if (frame.version !== null) {
					headers.set("checkfu-version", frame.version)
				}
			} catch {
				return close(1008)
			}
			state = "opening"
			clearTimeout(deadline)
			void read().catch(() => close(1011))
			return
		}
		if (state !== "ready" || Option.isNone(result(data))) {
			return close(1008)
		}
		state = "writing"
		void write(data).catch(() => close(1011))
	})
	const init: ResponseInit & { webSocket: WebSocket } = { status: 101, webSocket: pair[0] }
	return ServerResponse.raw(new Response(null, init))
}

/** Dispatch every read and write through the normal authenticated router, including key revocation. */
export const withSessionSocket = <E, R>(
	http: Effect.Effect<ServerResponse.HttpServerResponse, E, R>,
) =>
	Effect.gen(function* () {
		const request = yield* RequestService.HttpServerRequest
		if (
			request.method !== "GET" ||
			request.headers.upgrade?.toLowerCase() !== "websocket" ||
			!/^\/v1\/sessions\/[a-zA-Z0-9_-]+\/events\/stream$/u.test(requestPath(request))
		) {
			return yield* http
		}
		if (!("WebSocketPair" in globalThis)) {
			return ServerResponse.empty({ status: 501 })
		}
		const context = yield* Effect.context<R>()
		const run = Effect.runPromiseWith(context)
		return connect(new URL(request.url, "https://session.invalid"), async (incoming) => {
			const response = await run(
				http.pipe(
					Effect.provideService(RequestService.HttpServerRequest, RequestService.fromWeb(incoming)),
				),
				{ signal: incoming.signal },
			)
			return ServerResponse.toWeb(response, { context, signal: incoming.signal })
		})
	})
