import { deepEqual } from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import { CheckfuApi } from "../src/Api.ts"
import { CheckfuClient } from "../src/Effect.ts"
import { streamApiSse } from "../src/Sse.ts"
import { makeAuthorizedHttpClient } from "../src/Transport.ts"
import { Checkfu, SDK_OPERATION_BINDINGS } from "../src/index.ts"

const assert = (condition, message) => {
	if (!condition) {
		throw new Error(`Node ESM smoke test failed: ${message}`)
	}
}

assert(typeof Checkfu === "function", "Checkfu constructor missing from packages/sdk/src/index.ts")
assert(
	typeof CheckfuClient === "function",
	"CheckfuClient service missing from packages/sdk/src/Effect.ts",
)
assert(CheckfuApi !== undefined, "CheckfuApi missing from packages/sdk/src/Api.ts")
assert(SDK_OPERATION_BINDINGS.length > 0, "SDK_OPERATION_BINDINGS must be non-empty")

const seenUrls = []
const client = new Checkfu({
	apiKey: "ck_node_esm_smoke",
	baseURL: "https://gateway.example/tenant/v1/v1",
	fetch: async (input) => {
		const req = new Request(input)
		seenUrls.push(req.url)
		return new Response(
			JSON.stringify({
				id: "agent_node_smoke",
				type: "agent",
				harness: "pi",
				mcp_servers: [],
				tools: [],
				skills: [],
				subagents: null,
				metadata: {},
				version: 1,
				name: "Node Smoke",
				model: { id: "gpt-6.2-sol" },
				system: null,
				description: null,
				created_at: "2026-11-23T18:00:00.000Z",
				updated_at: "2026-11-23T18:00:00.000Z",
				archived_at: null,
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		)
	},
})

try {
	assert(
		client.baseURL === "https://gateway.example/tenant/v1",
		`expected single /v1 normalization, got ${client.baseURL}`,
	)
	const agent = await client.agents.retrieve("agent_node_smoke")
	assert(agent.id === "agent_node_smoke", `unexpected agent id ${agent.id}`)
	assert(
		seenUrls.length === 1 &&
			seenUrls[0] === "https://gateway.example/tenant/v1/v1/agents/agent_node_smoke",
		`unexpected request URLs: ${JSON.stringify(seenUrls)}`,
	)
} finally {
	await client.close()
}

const opaqueStreams = new Map([
	["/opaque/ascii", "tok_alpha"],
	["/opaque/latin", "café"],
	["/opaque/unicode", "便签"],
	["/opaque/echo", "café"],
])
const sessionStream = "/v1/sessions/sess_wire/events/stream"
const calls = new Map()
const at = "2026-11-23T18:00:00.000Z"
const server = createServer((request, response) => {
	const url = new URL(request.url, "http://127.0.0.1")
	const cursor = opaqueStreams.get(url.pathname)
	if (cursor === undefined && url.pathname !== sessionStream) {
		response.writeHead(404).end()
		return
	}
	const pathCalls = calls.get(url.pathname) ?? []
	calls.set(url.pathname, pathCalls)
	const index = request.rawHeaders.findIndex(
		(name, position) => position % 2 === 0 && name.toLowerCase() === "last-event-id",
	)
	pathCalls.push({
		after: url.searchParams.get("after"),
		headerBytes:
			index === -1 ? null : Array.from(Buffer.from(request.rawHeaders[index + 1], "latin1")),
	})
	const first = pathCalls.length === 1
	response.writeHead(200, { "content-type": "text/event-stream", connection: "close" })
	if (cursor !== undefined) {
		response.end(first ? `id: ${cursor}\ndata: 1\n\n` : "data: 2\n\n")
		return
	}
	const event = first
		? { id: "evt_seven", seq: 7, type: "user.message", content: [{ type: "text", text: "Seven" }] }
		: { id: "evt_eight", seq: 8, type: "session.archived" }
	response.end(
		`id: ${event.seq}\ndata: ${JSON.stringify({ ...event, created_at: at, processed_at: at })}\n\n`,
	)
})
server.listen(0, "127.0.0.1")
await once(server, "listening")
const baseUrl = `http://127.0.0.1:${server.address().port}`
try {
	await Effect.runPromise(
		Effect.gen(function* () {
			const raw = yield* HttpClient.HttpClient
			for (const [path, cursor] of opaqueStreams) {
				const initialHeader = path === "/opaque/echo" ? cursor : undefined
				const defaultHeaders =
					initialHeader === undefined ? undefined : { "Last-Event-ID": initialHeader }
				const http = makeAuthorizedHttpClient(raw, Redacted.make("ck_wire_smoke"), {
					defaultHeaders,
				})
				const contexts = []
				const events = yield* Stream.runCollect(
					streamApiSse({
						open: (context) => {
							contexts.push(context)
							return http.execute(HttpClientRequest.get(baseUrl + path))
						},
						decodeEvent: (data) => Effect.succeed(Number(data)),
						isTerminal: (event) => event === 2,
						defaultHeaders,
						options: { baseReconnectDelayMs: 1, maxReconnectAttempts: 1 },
					}),
				)
				deepEqual(events, [1, 2])
				deepEqual(contexts, [
					{ reconnect: false, cursor: initialHeader },
					{ reconnect: true, cursor },
				])
				deepEqual(calls.get(path), [
					{
						after: null,
						headerBytes:
							initialHeader === undefined ? null : Array.from(Buffer.from(initialHeader, "latin1")),
					},
					{ after: null, headerBytes: Array.from(new TextEncoder().encode(cursor)) },
				])
			}
		}).pipe(Effect.provide(FetchHttpClient.layer)),
	)
	const owner = new Checkfu({ apiKey: "ck_wire_smoke", baseURL: baseUrl, maxRetries: 0 })
	try {
		const events = []
		for await (const event of owner.sessions.events.stream(
			"sess_wire",
			{ after: 6 },
			{
				baseReconnectDelayMs: 1,
				maxReconnectAttempts: 1,
			},
		)) {
			events.push(event.seq)
		}
		deepEqual(events, [7, 8])
		deepEqual(calls.get(sessionStream), [
			{ after: "6", headerBytes: null },
			{ after: null, headerBytes: [55] },
		])
	} finally {
		await owner.close()
	}
} finally {
	await new Promise((resolve, reject) => {
		server.close((error) => (error === undefined ? resolve() : reject(error)))
	})
}
