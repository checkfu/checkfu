import { CreateAgentBody, MAX_OPENAPI_DOCUMENT_BYTES } from "@checkfu/sdk/Api"
import {
	MAX_CUSTOM_TOOL_RESULT_LENGTH,
	MAX_OPENAPI_OPERATIONS,
	MAX_OPENAPI_TOOLSETS,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { MAX_AGENT_TOOLS_TEXT_LENGTH } from "../../packages/domain/src/Mcp/McpServers.ts"
import { MAX_AGENT_BODY_BYTES } from "../../apps/api/src/Http/HttpHelpers.ts"
import { importedTools, OpenApiDocumentFetch } from "../../apps/api/src/Http/OpenApiTools.ts"
import { CustomToolFaults, OpenApiImporter } from "../../apps/api/src/Http/ToolSchemas.ts"
import { importOpenApi } from "../../apps/api/src/OpenApi/OpenApiImport.ts"
import { customToolFaults } from "../../apps/api/src/Pi/PiToolSchema.ts"

const fixture = String.raw`import assert from "node:assert/strict"
import Checkfu from "@checkfu/sdk"
import { createToolProcessor, isRejectedToolRequest } from "./tools.ts"

const textLimit = Number(process.argv[2])
let lookups = 0
let replies = 0
let toolOutput: unknown = { status: "shipped" }
const call = { type: "agent.custom_tool_use", id: "tool-1", name: "lookup_order", input: { order_id: "1042" } }
const pause = { type: "session.status_idle", seq: 3, stop_reason: { type: "requires_action", event_ids: [call.id] } }
const confirmation = { type: "agent.mcp_tool_use", id: "mcp-1" }
pause.stop_reason.event_ids.unshift(confirmation.id)
let current = pause
let accepted: object | undefined
let failAfterCommit = false
let failBeforeCommit = true
let refused: Error | undefined
let statusUnavailable = false
type Submitted = { id: string; content: Array<{ text: string }>; is_error: boolean }
const sends: Array<Submitted> = []
const saved = new Map<string, Submitted>()
const deployment = (baseUrl: string, apiKey = "ck_test_key") => new Checkfu({ baseUrl, apiKey }).baseUrl
const primary = deployment("https://primary.example.test")
const client = {
	baseUrl: primary,
	sessions: {
		retrieve: async () => {
			assert.equal(statusUnavailable, false, "A definitive refusal needs no status read")
			return { status: "idle", archived_at: null }
		},
		events: {
			list: (id: string, params: { types: Array<string> }) =>
				(params.types.includes("agent.custom_tool_use") ? [confirmation, call].filter((record) => params.types.includes(record.type)) : accepted === undefined ? [current] : [accepted, current]),
			send: async (_id: string, payload: { events: Array<Submitted> }) => {
				const result = payload.events[0]!
				assert.deepEqual(saved.get(result.id.slice("result-".length)), result)
				assert.ok(result.content.map((block) => block.text).join("\n").length <= textLimit, "The API refused too-long tool result text")
				sends.push(result)
				if (refused !== undefined) {
					statusUnavailable = true
					throw refused
				}
				if (failBeforeCommit) {
					failBeforeCommit = false
					throw new Error("Connection closed before reading the reply")
				}
				accepted = result
				replies += 1
				if (failAfterCommit) throw new Error("Connection closed after commit")
			},
		},
	},
}
const owner = (baseUrl = primary) => createToolProcessor({ ...client, baseUrl }, {
	lookup_order: async () => {
		lookups += 1
		return toolOutput
	},
}, {
	read: async (key) => saved.get(key),
	write: async (key, result) => { saved.set(key, structuredClone(result)) },
})
await assert.rejects(owner()("sess_1", pause))
await owner()("sess_1", pause)
assert.equal(lookups, 1)
assert.equal(replies, 1)
assert.deepEqual(sends[0], sends[1])
await owner()("sess_1", pause)
assert.equal(lookups, 1)
assert.equal(replies, 1)
accepted = undefined
current = { ...pause, seq: 8 }
await owner()("sess_1", pause)
assert.equal(lookups, 1)
assert.equal(replies, 1)
saved.clear()
current = pause
failAfterCommit = true
await owner()("sess_2", pause)
assert.equal(lookups, 2)
assert.equal(replies, 2)
assert.equal(sends.length, 3)

const prefix = '\u{1f680}"\n'
for (const length of [textLimit, textLimit + 1]) {
	const value = prefix + "a".repeat(length - JSON.stringify(prefix).length)
	const serialized = JSON.stringify(value)
	assert.equal(serialized.length, length)
	toolOutput = value
	const previousLookups = lookups
	const previousReplies = replies
	const previousSends = sends.length
	saved.clear()
	accepted = undefined
	failAfterCommit = false
	failBeforeCommit = true
	await assert.rejects(owner()("sess_3", pause), /Connection closed before reading the reply/)
	await owner()("sess_3", pause)
	assert.equal(lookups, previousLookups + 1)
	assert.equal(replies, previousReplies + 1)
	assert.equal(sends.length, previousSends + 2)
	assert.deepEqual(sends[previousSends], sends[previousSends + 1])
	const sent = sends[previousSends]!
	assert.deepEqual([...saved.values()], [sent])
	assert.equal(sent.is_error, length > textLimit)
	assert.equal(sent.content[0]!.text, length === textLimit ? serialized : "Application tool result exceeds the text limit.")
}

const equivalentPrimary = deployment("https://PRIMARY.example.test:443/", "ck_rotated_key")
const secondary = deployment("https://secondary.example.test")
assert.equal(equivalentPrimary, primary)
assert.notEqual(secondary, primary)
saved.clear()
accepted = undefined
failBeforeCommit = true
toolOutput = { order_id: "order-a" }
const beforeDeployments = lookups
const beforeDeploymentSends = sends.length
await assert.rejects(owner()("sess_shared", pause), /Connection closed before reading the reply/)
toolOutput = { order_id: "order-b" }
await owner(equivalentPrimary)("sess_shared", pause)
accepted = undefined
await owner(secondary)("sess_shared", pause)
accepted = undefined
toolOutput = { order_id: "order-c" }
await owner()("sess_other", pause)
assert.equal(lookups, beforeDeployments + 3)
const [lost, replayed, other, otherSession] = sends.slice(beforeDeploymentSends)
assert.deepEqual(lost, replayed)
assert.notEqual(replayed!.id, other!.id)
assert.notEqual(replayed!.id, otherSession!.id)
assert.notEqual(other!.id, otherSession!.id)
assert.equal(replayed!.content[0]!.text, JSON.stringify({ order_id: "order-a" }))
assert.equal(other!.content[0]!.text, JSON.stringify({ order_id: "order-b" }))
assert.equal(otherSession!.content[0]!.text, JSON.stringify({ order_id: "order-c" }))
assert.equal(saved.size, 3)
assert.ok([...saved.keys()].every((key) => /^[0-9a-f]{64}$/.test(key)))

for (const error of [
	new Checkfu.BadRequestError({ status: 400, message: "Refused", requestId: "req_invalid" }),
	new Checkfu.PayloadTooLargeError({ status: 413, message: "Too large", requestId: "req_too_large" }),
]) {
	accepted = undefined
	statusUnavailable = false
	refused = error
	await assert.rejects(owner()("sess_3", pause), (caught) => caught === error)
	assert.equal(isRejectedToolRequest(error), true)
}
const checkBatch = async (stale: boolean, moveAfterFirst = false, missing = false) => {
	const calls = Array.from({ length: 24 }, (_, index) => ({
		type: "agent.custom_tool_use",
		id: "batch-" + index,
		name: "lookup_order",
		input: { order_id: String(index) },
	}))
	const reserved = { type: "agent.mcp_tool_use", id: "batch-mcp" }
	const ids = [calls[23]!.id, reserved.id, ...calls.slice(0, 23).map(({ id }) => id)]
	const pauseEvent = {
		...pause,
		seq: 40,
		stop_reason: { ...pause.stop_reason, event_ids: missing ? [...ids, "absent"] : ids },
	}
	let revision = stale ? 41 : 40
	let traversals = 0
	let visits = 0
	let pages = 0
	const answered = new Set<string>(missing ? [calls[0]!.id] : [])
	const ran: Array<string> = []
	const sent: Array<string> = []
	const results = new Map()
	const process = createToolProcessor({
		baseUrl: primary,
		sessions: {
			retrieve: async () => ({ status: "idle", archived_at: null }),
			events: {
				list: (_session, params) => {
					if (!params?.types?.includes("agent.custom_tool_use")) {
						return (async function* () {
							for (const id of answered) yield { type: "user.custom_tool_result", custom_tool_use_id: id }
							yield { ...pauseEvent, seq: revision }
						})()
					}
					traversals += 1
					const records = [reserved, ...calls.slice().reverse()]
					return (async function* () {
						for (let i = 0; i < records.length; i += 7) {
							pages += 1
							for (const event of records.slice(i, i + 7)) {
								visits += 1
								yield event
							}
						}
					})()
				},
				send: async (_session, { events }) => {
					const result = events[0]!
					sent.push(result.custom_tool_use_id)
					answered.add(result.custom_tool_use_id)
					if (moveAfterFirst) revision += 1
				},
			},
		},
	} as unknown as Parameters<typeof createToolProcessor>[0], {
		lookup_order: async ({ order_id }) => {
			ran.push(String(order_id))
			return { order_id }
		},
	}, {
		read: async (key) => results.get(key),
		write: async (key, result) => { results.set(key, result) },
	})
	await process("sess_batch", pauseEvent as Parameters<typeof process>[1])
	const expected = stale ? [] : moveAfterFirst ? [calls[23]!.id] : ids.filter((id) => id !== reserved.id && !(missing && id === calls[0]!.id))
	assert.deepEqual(sent, expected)
	assert.deepEqual(ran, expected.map((id) => id.slice("batch-".length)))
	assert.equal(traversals, stale ? 0 : 1)
	assert.equal(visits, stale ? 0 : 25)
	assert.equal(pages, stale ? 0 : 4)
}
await checkBatch(false)
await checkBatch(true)
await checkBatch(false, true)
await checkBatch(false, false, true)

`

const relayFixture = String.raw`import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { createServer, get, type IncomingMessage } from "node:http"
import { text } from "node:stream/consumers"
import Checkfu from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { relaySession } from "./tools.ts"

const sessionId = "sess_1"
const stamp = "2026-01-01T00:00:00.000Z"
const archive = { id: "evt_8", seq: 8, type: "session.archived", created_at: stamp, processed_at: stamp }
const frame = (event: typeof archive) => "id: " + event.seq + "\nevent: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n"
const idle = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
const idleCancelled = Promise.withResolvers<void>()
const cursors: Array<string | null> = []
const sdk = new Checkfu({
	apiKey: "ck_test_key",
	baseUrl: "http://localhost:1337",
	fetch: async (input, init) => {
		const request = new Request(input, init)
		const cursor = request.headers.get("last-event-id") ?? new URL(request.url).searchParams.get("after")
		cursors.push(cursor)
		if (cursor === "8") return new Response(null, { status: 204 })
		const source = new ReadableStream<Uint8Array>({
			start: (controller) => { if (cursor === "7") idle.resolve(controller) },
			cancel: () => { if (cursor === "6") idleCancelled.resolve() },
		})
		return new Response(source, { headers: { "content-type": "text/event-stream" } })
	},
})
const server = createServer((request, response) => {
	void relaySession(sdk, request, response, sessionId).catch((error) => response.destroy(error))
})
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
try {
	const address = server.address()
	assert(address !== null && typeof address !== "string")
	const open = (cursor: number) => new Promise<IncomingMessage>((resolve, reject) => {
		get({ host: "127.0.0.1", port: address.port, headers: { "last-event-id": String(cursor) } }, resolve)
			.once("error", reject)
	})
	const terminal = await open(8)
	assert.equal(terminal.statusCode, 204)
	assert.equal(await text(terminal), "")
	const viewer = await open(7)
	assert.equal(viewer.statusCode, 200)
	assert.equal(viewer.headers["content-type"], "text/event-stream")
	const producer = await idle.promise
	producer.enqueue(new TextEncoder().encode(frame(archive)))
	producer.close()
	assert.equal(await text(viewer), frame(archive))
	const disconnected = await open(6)
	disconnected.destroy()
	await idleCancelled.promise
	assert.deepEqual(cursors, ["8", "7", "6"])
} finally {
	server.closeAllConnections()
	await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
	await sdk.close()
}

for (const disconnect of [false, true]) {
	const frames: string[] = []
	const yielded: number[] = []
	const draining = Promise.withResolvers<void>()
	let released = false
	let signal: AbortSignal | undefined
	const client = { sessions: { events: { stream: async (_session, params, options) => {
		assert.equal(params.after, undefined)
		signal = options.signal
		await Effect.runPromise(options.onOpen(200))
		return { async *[Symbol.asyncIterator]() {
			try {
				for (const seq of [7, 8]) {
					yielded.push(seq)
					yield { ...archive, seq }
				}
			} finally {
				released = true
			}
		} }
	} } } }
	const response = new class extends EventEmitter {
		destroyed = false
		headersSent = false
		ended = false
		writeHead(status) { assert.equal(status, 200); this.headersSent = true; return this }
		flushHeaders() { assert.equal(this.headersSent, true) }
		write(chunk) { frames.push(chunk); draining.resolve(); return frames.length !== 1 }
		end() { this.ended = true }
	}()
	const running = relaySession(client, { headers: {} }, response, sessionId)
	await draining.promise
	await Promise.resolve()
	assert.deepEqual(yielded, [7])
	assert.equal(response.listenerCount("drain"), 1)
	if (disconnect) {
		response.destroyed = true
		response.emit("close")
	} else {
		response.emit("drain")
	}
	await running
	assert.deepEqual(yielded, disconnect ? [7] : [7, 8])
	assert.equal(response.listenerCount("drain"), 0)
	assert.equal(response.listenerCount("close"), 0)
	assert.equal(response.ended, !disconnect)
	assert.equal(signal?.aborted, true)
	assert.equal(released, true)
}
`

it("imports the Agent toolset shown in the Tools guide", async () => {
	const guide = readFileSync(new URL("../../apps/docs/concepts/tools.mdx", import.meta.url), "utf8")
	const source = guide.split("```json catalog-agent.json\n")[1]?.split("\n```")[0]
	expect(source).toBeTypeOf("string")
	const agent = Schema.decodeUnknownSync(CreateAgentBody)(JSON.parse(source ?? "null"))
	expect(agent.harness).toBe("pi")
	expect(agent.mcp_servers ?? []).toEqual([])
	const fetch = async () => {
		throw new Error("The guide uses a self-contained OpenAPI document.")
	}
	const compiled = await Effect.runPromise(
		importedTools(agent.tools ?? [], []).pipe(
			Effect.provideService(CustomToolFaults, (tools, taken) =>
				Effect.succeed(customToolFaults(tools, taken)),
			),
			Effect.provideService(OpenApiDocumentFetch, fetch),
			Effect.provideService(OpenApiImporter, importOpenApi),
			Effect.annotateLogs("request_id", "req_docs_catalog"),
		),
	)
	expect(compiled).toMatchObject([
		{
			type: "openapi_toolset",
			name: "catalog",
			base_url: "https://catalog.example.com/v1",
			source: { document_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) },
			configs: [{ name: "getCategory", permission_policy: { type: "always_allow" } }],
			operations: expect.arrayContaining([
				{
					name: "getItem",
					description: "Read an item by ID.",
					method: "get",
					path: "/items/{id}",
					parameters: [{ name: "id", in: "path", required: true, style: "simple", explode: false }],
					input_schema: expect.objectContaining({
						required: ["path"],
						properties: {
							path: expect.objectContaining({
								required: ["id"],
								properties: { id: expect.objectContaining({ type: "string" }) },
							}),
						},
					}),
				},
				expect.objectContaining({ name: "getCategory", method: "get", path: "/categories" }),
			]),
		},
	])
	const [toolset] = compiled
	expect(toolset?.type === "openapi_toolset" && toolset.operations.length).toBe(2)
})

it("documents the enforced Agent OpenAPI toolset limits", () => {
	const limits = readFileSync(
		new URL("../../apps/docs/reference/limits.mdx", import.meta.url),
		"utf8",
	)
	const section = limits.split("## Agents and Environments\n")[1]?.split("\n## ")[0]
	const requestSection = limits.split("## Request bodies\n")[1]?.split("\n## ")[0]
	const declared = (label: string) => {
		const row = section?.split("\n").find((line) => line.startsWith(`| ${label} `))
		return Number(
			row
				?.split("|")[2]
				?.trim()
				.match(/^[\d,]+/u)?.[0]
				.replaceAll(",", ""),
		)
	}
	expect(declared("OpenAPI toolsets per Agent")).toBe(MAX_OPENAPI_TOOLSETS)
	expect(declared("Operations per OpenAPI toolset")).toBe(MAX_OPENAPI_OPERATIONS)
	expect(declared("OpenAPI document fetched by URL")).toBe(MAX_OPENAPI_DOCUMENT_BYTES)
	expect(declared("Compiled tools per Agent")).toBe(MAX_AGENT_TOOLS_TEXT_LENGTH)
	const agentRequestBytes = requestSection?.match(
		/^\| `POST \/v1\/agents`, `POST \/v1\/agents\/\{agent_id\}`\s*\| ([\d,]+)/mu,
	)?.[1]
	expect(Number(agentRequestBytes?.replaceAll(",", ""))).toBe(MAX_AGENT_BODY_BYTES)
})

it("replays owned application tool work independently of stream viewers", () => {
	const guide = readFileSync(
		new URL("../../apps/docs/guides/add-an-agent-to-your-app.mdx", import.meta.url),
		"utf8",
	)
	const source = guide.split("```ts tools.ts\n")[1]?.split("\n```")[0]
	const server = guide.split("```ts server.mts\n")[1]?.split("\n```")[0]
	expect(source).toBeTypeOf("string")
	expect(server).toContain("ownSession(session.id)")
	const relay = server?.split('action === "events"')[1]?.split("} else if")[0]
	expect(relay).toContain("relaySession")
	expect(relay).not.toContain("processEvent")
	expect(relay).not.toContain("ownSession")
	expect(guide).toContain('source.addEventListener("session.archived", () => source.close())')
	const directory = mkdtempSync(join(tmpdir(), "checkfu-docs-tools-"))
	try {
		symlinkSync(
			fileURLToPath(new URL("./node_modules", import.meta.url)),
			join(directory, "node_modules"),
			"dir",
		)
		writeFileSync(join(directory, "tools.ts"), source ?? "")
		writeFileSync(join(directory, "verify.ts"), fixture)
		const result = spawnSync(
			"bun",
			[join(directory, "verify.ts"), String(MAX_CUSTOM_TOOL_RESULT_LENGTH)],
			{
				encoding: "utf8",
				timeout: 10_000,
			},
		)
		expect(result.error).toBeUndefined()
		expect(result.status, result.stderr).toBe(0)
		writeFileSync(join(directory, "relay-check.ts"), relayFixture)
		const http = spawnSync("node", [join(directory, "relay-check.ts")], {
			encoding: "utf8",
			timeout: 10_000,
		})
		expect(http.error).toBeUndefined()
		expect(http.status, http.stderr).toBe(0)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
}, 25_000)
