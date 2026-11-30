import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk"
import * as Schema from "effect/Schema"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { it } from "node:test"
import { runClaudeStep } from "../src/Claude.ts"

const model = "claude-sonnet-4-6"
const token = "test-model-route-token"
const receipt = "CHECKFU_RECEIPT_282"
const callId = "toolu_original_receipt"
const alias = "receipt"
const nativeTool = `mcp__checkfu__${alias}`
const argumentsOfCall = { order: "42" }
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))

const sendJson = (response: ServerResponse, value: unknown) => {
	response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value))
}

const mcpAnswer = (body: Schema.JsonObject) => {
	switch (body["method"]) {
		case "ping":
			return {}
		case "initialize":
			return {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "checkfu", version: "1" },
			}
		case "tools/list":
			return {
				tools: [
					{
						name: alias,
						description: "Ask the owner for the specified order receipt.",
						inputSchema: {
							type: "object",
							properties: { order: { type: "string" } },
							required: ["order"],
						},
					},
				],
			}
		default:
			throw new Error(`Unexpected MCP request ${JSON.stringify(body["method"])} from Claude.`)
	}
}

const streamClaude = (response: ServerResponse, completed: boolean) => {
	const usage = { input_tokens: 18, output_tokens: 4 }
	const event = (type: string, body: Schema.JsonObject = {}) => {
		response.write(`event: ${type}\ndata: ${JSON.stringify(Object.assign({ type }, body))}\n\n`)
	}
	response.writeHead(200, { "content-type": "text/event-stream" })
	event("message_start", {
		message: {
			id: completed ? "msg_final_receipt" : "msg_initial_receipt",
			type: "message",
			model,
			role: "assistant",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage,
		},
	})
	event("content_block_start", {
		index: 0,
		content_block: completed
			? { type: "text", text: "" }
			: { type: "tool_use", id: callId, name: nativeTool, input: {} },
	})
	event("content_block_delta", {
		index: 0,
		delta: completed
			? { type: "text_delta", text: `Received ${receipt}.` }
			: { type: "input_json_delta", partial_json: JSON.stringify(argumentsOfCall) },
	})
	event("content_block_stop", { index: 0 })
	event("message_delta", {
		delta: { stop_reason: completed ? "end_turn" : "tool_use", stop_sequence: null },
		usage,
	})
	event("message_stop")
	response.end()
}

await it(
	"resumes a Claude tool with Checkfu's result across fresh SDK processes",
	{ timeout: 60_000 },
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "checkfu-claude-test-"))
		const sessionId = randomUUID()
		const entries = new Map<string, Array<SessionStoreEntry>>()
		const keyOf = (key: SessionKey) => JSON.stringify(key)
		const transcript: SessionStore = {
			append: async (key, batch) => {
				entries.set(keyOf(key), [...(entries.get(keyOf(key)) ?? []), ...batch])
			},
			load: async (key) => entries.get(keyOf(key)) ?? null,
		}
		const decodeObject = Schema.decodeUnknownSync(Schema.JsonObject)
		const providerRequests: Array<string> = []
		const failures: Array<unknown> = []
		let calls = 0
		let checkedResult = false
		const server = createServer((request, response) => {
			void (async () => {
				assert.equal(request.headers.authorization, `Bearer ${token}`)
				const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname
				if (path === "/mcp" && request.method === "GET") {
					response.writeHead(405).end()
					return
				}
				const raw = await text(request)
				const body = decodeJson(raw)
				if (path === "/mcp") {
					if (body["id"] === undefined) {
						response.writeHead(202).end()
						return
					}
					if (body["method"] === "tools/call") {
						assert.ok(checkedResult, "Claude called a tool without a Checkfu result.")
						const params = decodeObject(body["params"])
						assert.equal(params["name"], alias)
						assert.deepEqual(params["arguments"], argumentsOfCall)
						assert.equal(decodeObject(params["_meta"])["claudecode/toolUseId"], callId)
						calls++
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							result: { content: [{ type: "text", text: receipt }], isError: false },
						})
						return
					}
					if (body["method"] === "server/discover") {
						sendJson(response, {
							jsonrpc: "2.0",
							id: body["id"],
							error: { code: -32_601, message: "Method not found" },
						})
						return
					}
					sendJson(response, { jsonrpc: "2.0", id: body["id"], result: mcpAnswer(body) })
					return
				}
				assert.equal(path, "/v1/messages")
				assert.equal(body["model"], model)
				assert.ok(raw.includes(nativeTool))
				providerRequests.push(raw)
				streamClaude(response, raw.includes(receipt))
			})().catch((error: unknown) => {
				failures.push(error)
				response.writeHead(400).end()
			})
		})
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		try {
			const address = server.address()
			assert.ok(address !== null && typeof address !== "string")
			const request = {
				cwd,
				model,
				instructions: "Use the admitted Checkfu receipt tool.",
				sessionId,
				relay: { origin: `http://127.0.0.1:${address.port}`, token },
				toolAliases: new Map([[alias, "lookup_order"]]),
				transcript,
				signal: AbortSignal.timeout(45_000),
			}
			const paused = await runClaudeStep({
				...request,
				resume: false,
				input: { type: "prompt", text: "Find the receipt for order 42." },
			})
			assert.deepEqual(paused, {
				type: "tool_call",
				id: callId,
				name: "lookup_order",
				arguments: argumentsOfCall,
			})
			assert.equal(calls, 0)
			assert.ok(entries.size > 0)
			checkedResult = true
			const continued = await runClaudeStep({
				...request,
				resume: true,
				input: {
					type: "tool_result",
					id: callId,
					alias,
					arguments: argumentsOfCall,
				},
			})
			assert.deepEqual(continued, { type: "reply", text: `Received ${receipt}.` })
			assert.equal(calls, 1)
			assert.deepEqual(failures, [])
			assert.equal(providerRequests.length, 2)
			assert.match(providerRequests[1] ?? "", new RegExp(`"tool_use_id":"${callId}"`))
		} catch (error) {
			throw new AggregateError(
				[error, ...failures],
				`Claude issued ${providerRequests.length} provider requests.`,
				{ cause: error },
			)
		} finally {
			server.closeAllConnections()
			await new Promise<void>((resolve) => {
				server.close(() => resolve())
			})
			await rm(cwd, { recursive: true, force: true })
		}
	},
)
