import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { describe, expect, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { GENERATED_TOOLS } from "../src/generated/Tools.ts"
import { ApiBinding } from "../src/GeneratedRuntime.ts"
import { CREDENTIAL_CHECK_PATH, MAX_MCP_BODY_BYTES, makeMcpWebHandler } from "../src/Server.ts"
import { MCP_ORIGIN, MCP_URL, TEST_API_KEY, makeTestServer } from "./helpers/McpHarness.ts"

const CLIENT_META = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientInfo": { name: "checkfu-mcp-test", version: "0.0.0" },
	"io.modelcontextprotocol/clientCapabilities": {},
}

const LIST_TOOLS = JSON.stringify({
	jsonrpc: "2.0",
	id: 1,
	method: "tools/list",
	params: { _meta: CLIENT_META },
})

const listToolsRequest = (path: string, headers: Record<string, string> = {}, body = LIST_TOOLS) =>
	new Request(`${MCP_ORIGIN}${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2026-07-28",
			"mcp-method": "tools/list",
			...headers,
		},
		body,
	})

const connectMcp = async (fetch: typeof globalThis.fetch) => {
	const client = new Client(
		{ name: "checkfu-mcp-test", version: "1.0.0" },
		{ versionNegotiation: { mode: "auto" } },
	)
	await client.connect(
		new StreamableHTTPClientTransport(new URL(MCP_URL), {
			requestInit: { headers: { authorization: `Bearer ${TEST_API_KEY}` } },
			fetch,
		}),
	)
	return client
}

describe("Checkfu 3-tool Code Mode MCP server", () => {
	it.live("exposes strictly 3 tools (search, execute_read, execute_write) under 5 KB total", () =>
		Effect.gen(function* () {
			const { fetchWeb } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const client = await connectMcp(fetchWeb)
				try {
					const { tools } = await client.listTools()
					expect(tools.map((tool) => tool.name).toSorted()).toEqual([
						"execute_read",
						"execute_write",
						"search",
					])
					const payloadBytes = new TextEncoder().encode(JSON.stringify(tools)).byteLength
					expect(payloadBytes).toBeLessThan(5 * 1024)

					const byName = new Map(tools.map((tool) => [tool.name, tool]))
					expect(byName.get("search")?.annotations?.readOnlyHint).toBe(true)
					expect(byName.get("execute_read")?.annotations?.readOnlyHint).toBe(true)
					expect(byName.get("execute_write")?.annotations?.readOnlyHint).toBe(false)
				} finally {
					await client.close()
				}
			})
		}).pipe(Effect.scoped),
	)

	it.live(
		"enforces /health, 401 auth, 503 credential check, 413 body limit, and cache-control",
		() =>
			Effect.gen(function* () {
				const { fetch } = yield* makeTestServer

				const health = yield* fetch(new Request(`${MCP_ORIGIN}/health`, { method: "GET" }))
				expect(health.status).toBe(200)
				expect(yield* Effect.promise(() => health.json())).toEqual({ status: "ok" })

				const missingAuth = yield* fetch(listToolsRequest("/mcp"))
				expect(missingAuth.status).toBe(401)
				expect(missingAuth.headers.get("www-authenticate")).toBe("Bearer")
				expect(missingAuth.headers.get("cache-control")).toBe("no-store")

				const invalidAuth = yield* fetch(
					listToolsRequest("/mcp", { authorization: "Bearer ck_invalid" }),
				)
				expect(invalidAuth.status).toBe(401)

				const unavailable = yield* fetch(
					listToolsRequest("/mcp", { authorization: `Bearer ${TEST_API_KEY}` }),
					{
						fetch: async () => new Response("down", { status: 503 }),
					},
				)
				expect(unavailable.status).toBe(503)

				const oversized = yield* fetch(
					listToolsRequest(
						"/mcp",
						{ authorization: `Bearer ${TEST_API_KEY}` },
						"x".repeat(MAX_MCP_BODY_BYTES + 16),
					),
				)
				expect(oversized.status).toBe(413)

				const authorized = yield* fetch(
					listToolsRequest("/mcp", { authorization: `Bearer ${TEST_API_KEY}` }),
				)
				expect(authorized.status).toBe(200)
				expect(authorized.headers.get("cache-control")).toBe("no-store")
			}).pipe(Effect.scoped),
	)

	it.live(
		"searches endpoints, executes reads and declared writes, and blocks undeclared writes",
		() =>
			Effect.gen(function* () {
				const { fetchWeb, apiRequests } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = await connectMcp(fetchWeb)
					try {
						const searchRes = await client.callTool({
							name: "search",
							arguments: { query: "agents", method: "POST", limit: 10 },
						})
						expect(searchRes.isError).not.toBe(true)
						const searchData = searchRes.structuredContent as {
							readonly total: number
							readonly endpoints: ReadonlyArray<{ readonly path: string }>
						}
						expect(searchData.total).toBeGreaterThan(0)
						expect(JSON.stringify(searchData.endpoints)).toContain("/v1/agents")

						// execute_read refuses mutating methods BEFORE issuing any request
						const requestsBeforeBadRead = apiRequests.length
						const badRead = await client.callTool({
							name: "execute_read",
							arguments: {
								calls: [{ method: "POST", path: "/v1/agents" }],
							},
						})
						expect(badRead.isError).toBe(true)
						expect(apiRequests.length).toBe(requestsBeforeBadRead)

						// execute_write refuses undeclared endpoint BEFORE issuing ANY request in batch
						const requestsBeforeBadWrite = apiRequests.length
						const badWrite = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/agents" }],
								calls: [
									{
										method: "POST",
										path: "/v1/agents",
										body: { name: "Blocked", model: "claude-sonnet-4-6" },
									},
									{
										method: "DELETE",
										path: "/v1/agents/agent_never_declared",
									},
								],
							},
						})
						expect(badWrite.isError).toBe(true)
						expect(apiRequests.length).toBe(requestsBeforeBadWrite)

						// Declared execute_write creates an agent, then execute_read retrieves it
						const createdRes = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/agents" }],
								calls: [
									{
										method: "POST",
										path: "/v1/agents",
										idempotency_key: "code-mode-create-1",
										body: {
											name: "Code Mode Agent",
											model: "claude-sonnet-4-6",
											system: "Be concise.",
										},
									},
								],
							},
						})
						expect(createdRes.isError).not.toBe(true)
						const createdResults = (
							createdRes.structuredContent as {
								readonly results: ReadonlyArray<{
									readonly status: number
									readonly body: { readonly id: string; readonly name: string }
								}>
							}
						).results
						expect(createdResults[0]?.status).toBe(201)
						const agentId = createdResults[0]?.body.id ?? ""
						expect(agentId.startsWith("agent_")).toBe(true)

						const readRes = await client.callTool({
							name: "execute_read",
							arguments: {
								calls: [{ method: "GET", path: `/v1/agents/${agentId}` }],
							},
						})
						expect(readRes.isError).not.toBe(true)
						const readResults = (
							readRes.structuredContent as {
								readonly results: ReadonlyArray<{
									readonly status: number
									readonly body: { readonly id: string; readonly name: string }
								}>
							}
						).results
						expect(readResults[0]?.status).toBe(200)
						expect(readResults[0]?.body).toMatchObject({ id: agentId, name: "Code Mode Agent" })
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
	)

	it.live("enforces includesOperation predicate on both search and runtime execution", () =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			const apiBinding: ApiBinding["Service"] = {
				fetch: async (input) => {
					const req = new Request(input)
					const url = new URL(req.url)
					if (url.pathname === CREDENTIAL_CHECK_PATH) {
						return new Response(JSON.stringify({ type: "authentication_verified" }), {
							status: 200,
							headers: { "content-type": "application/json" },
						})
					}
					calls.push(`${req.method} ${url.pathname}`)
					return new Response(JSON.stringify({ data: [] }), {
						status: 200,
						headers: { "content-type": "application/json" },
					})
				},
			}
			const mcp = makeMcpWebHandler({
				includesOperation: (op) => op.path.startsWith("/v1/agents"),
			})
			yield* Effect.addFinalizer(() => Effect.promise(() => mcp.dispose()))

			yield* Effect.promise(async () => {
				const client = await connectMcp((input, init) =>
					mcp.handler(
						typeof input === "string" || "href" in input ? new Request(input, init) : input,
						Context.make(ApiBinding, apiBinding),
					),
				)
				try {
					const searchHidden = await client.callTool({
						name: "search",
						arguments: { path_prefix: "/v1/sessions" },
					})
					expect((searchHidden.structuredContent as { readonly total: number }).total).toBe(0)

					const blockedCall = await client.callTool({
						name: "execute_read",
						arguments: { calls: [{ method: "GET", path: "/v1/sessions" }] },
					})
					expect(blockedCall.isError).toBe(true)
					expect(calls).toEqual([])

					const allowedCall = await client.callTool({
						name: "execute_read",
						arguments: { calls: [{ method: "GET", path: "/v1/agents" }] },
					})
					expect(allowedCall.isError).not.toBe(true)
					expect(calls).toEqual(["GET /v1/agents"])
					expect(GENERATED_TOOLS.length).toBeGreaterThan(20)
				} finally {
					await client.close()
				}
			})
		}).pipe(Effect.scoped),
	)
})
