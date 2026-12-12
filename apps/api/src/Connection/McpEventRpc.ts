import * as Schema from "effect/Schema"

const PROTOCOL_VERSION = "2026-07-28"
const REQUEST_LIMIT_BYTES = 64 * 1024
const RESPONSE_LIMIT_BYTES = 256 * 1024
const REQUEST_TIMEOUT_MS = 20_000

export const McpEventRpcRequest = Schema.Struct({
	jsonrpc: Schema.Literal("2.0"),
	id: Schema.Union([Schema.String, Schema.Int]),
	method: Schema.Literals([
		"server/discover",
		"events/list",
		"events/subscribe",
		"events/unsubscribe",
	]),
	params: Schema.optionalKey(Schema.JsonObject),
})
export type McpEventRpcRequest = typeof McpEventRpcRequest.Type

export type McpEventRpcResult =
	| { readonly status: "received"; readonly message: Schema.Json }
	| { readonly status: "refused" | "uncertain" }

const refused = { status: "refused" } as const
const uncertain = { status: "uncertain" } as const
const isJson = Schema.is(Schema.Json)
const isEventRequest = Schema.is(McpEventRpcRequest)
const octets = new TextEncoder()

const replyWithinLimit = (response: Response): Response => {
	const size = Number(response.headers.get("content-length"))
	if (size > RESPONSE_LIMIT_BYTES) {
		void response.body?.cancel().catch(() => undefined)
		throw new Error("MCP event response exceeded its limit.")
	}
	let bytes = 0
	const body = response.body?.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				bytes += chunk.byteLength
				if (bytes > RESPONSE_LIMIT_BYTES) {
					throw new Error("MCP event response exceeded its limit.")
				}
				controller.enqueue(chunk)
			},
		}),
	)
	return new Response(body, { status: response.status, headers: response.headers })
}

const protocolHeaders = new Set([
	"accept",
	"content-type",
	"mcp-method",
	"mcp-name",
	"mcp-protocol-version",
	"mcp-session-id",
	"host",
	"content-length",
	"connection",
	"transfer-encoding",
])

export const sendMcpEventRpc = async (
	url: URL,
	request: McpEventRpcRequest,
	credential: {
		readonly headers: Iterable<readonly [string, string]>
		readonly valid: () => boolean
	},
	signal: AbortSignal,
	network: typeof fetch,
): Promise<McpEventRpcResult> => {
	if (signal.aborted || !isEventRequest(request)) {
		return refused
	}
	const message = {
		...request,
		params: {
			...request.params,
			_meta: {
				"io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
				"io.modelcontextprotocol/clientCapabilities": {},
				"io.modelcontextprotocol/clientInfo": { name: "Checkfu", version: "1" },
			},
		},
	}
	if (octets.encode(JSON.stringify(message)).byteLength > REQUEST_LIMIT_BYTES) {
		return refused
	}
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	const deadline = AbortSignal.any([signal, timeout])
	let sent = false
	let streaming = false
	const outcome = Promise.withResolvers<McpEventRpcResult>()
	const stop = () => outcome.resolve(sent ? uncertain : refused)
	const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client")
	const transport = new StreamableHTTPClientTransport(url, {
		requestInit: { redirect: "manual" },
		redirectPolicy: "follow",
		onInsufficientScope: "throw",
		fetch: async (input, init) => {
			const outgoing = new Request(input, init)
			if (sent || outgoing.url !== url.href || outgoing.method !== "POST" || deadline.aborted) {
				throw new Error("Unexpected MCP event transport request.")
			}
			for (const [name, value] of credential.headers) {
				if (
					protocolHeaders.has(name.toLowerCase()) ||
					name.toLowerCase().startsWith("mcp-") ||
					outgoing.headers.has(name)
				) {
					throw new Error("The credential overlaps MCP event transport metadata.")
				}
				outgoing.headers.set(name, value)
			}
			if (!credential.valid()) {
				throw new Error("The MCP event credential changed before dispatch.")
			}
			sent = true
			const response = await network(
				new Request(outgoing, { redirect: "manual", signal: deadline }),
			)
			streaming =
				response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
				"text/event-stream"
			return replyWithinLimit(response)
		},
	})
	transport.onmessage = (reply) => {
		if ("id" in reply && reply.id !== undefined) {
			outcome.resolve(
				reply.id === request.id && isJson(reply)
					? { status: "received", message: reply }
					: uncertain,
			)
		}
	}
	transport.onerror = stop
	deadline.addEventListener("abort", stop, { once: true })
	try {
		if (deadline.aborted) {
			return refused
		}
		await transport.start()
		void transport.send(message, { requestSignal: deadline, onRequestStreamEnd: stop }).then(() => {
			if (!streaming) {
				stop()
			}
		}, stop)
		return await outcome.promise
	} catch {
		return sent ? uncertain : refused
	} finally {
		deadline.removeEventListener("abort", stop)
		await transport.close()
	}
}
