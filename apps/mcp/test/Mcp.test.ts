import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { describe, expect, it } from "@effect/vitest"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Clock from "effect/Clock"
import * as TestClock from "effect/testing/TestClock"

import * as Option from "effect/Option"
import * as JsonSchema from "effect/JsonSchema"
import * as Schema from "effect/Schema"
import * as SchemaRepresentation from "effect/SchemaRepresentation"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { GENERATED_API_VERSION, GENERATED_TOOLS } from "../src/generated/Tools.ts"
import { ApiBinding, credentialHeaders, hasCredential } from "../src/GeneratedRuntime.ts"
import { CREDENTIAL_CHECK_PATH, MAX_MCP_BODY_BYTES, makeMcpWebHandler } from "../src/Server.ts"
import { MCP_ORIGIN, MCP_URL, TEST_API_KEY, makeTestServer } from "./helpers/McpHarness.ts"
import { callServedTool } from "./helpers/ServedTools.ts"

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

const connectMcp = async (
	fetch: typeof globalThis.fetch,
	headers: Record<string, string> = { authorization: `Bearer ${TEST_API_KEY}` },
) => {
	const client = new Client(
		{ name: "checkfu-mcp-test", version: "1.0.0" },
		{ versionNegotiation: { mode: "auto" } },
	)
	await client.connect(
		new StreamableHTTPClientTransport(new URL(MCP_URL), {
			requestInit: { headers },
			fetch,
		}),
	)
	return client
}

describe("Checkfu Code Mode MCP server", () => {
	it.live("bounds message waits separately from transport time on both transports", () =>
		Effect.gen(function* () {
			const clock = yield* TestClock.make()
			const mcp = makeMcpWebHandler()
			yield* Effect.addFinalizer(() => Effect.promise(() => mcp.dispose()))
			const receipt = { session_id: "sess_1", run_id: "run_1", status: "running" }

			for (const mode of ["legacy", "auto"] as const) {
				for (const scenario of [
					undefined,
					60_000,
					90_000,
					120_000,
					"headers",
					"body",
					"no-wait",
					"invalid",
					"other",
					"abort",
				] as const) {
					const timeout_ms = typeof scenario === "string" ? 120_000 : scenario
					if (
						mode === "legacy" &&
						(scenario === "invalid" || scenario === "no-wait" || scenario === "other")
					) {
						continue
					}
					const endpoint = {
						method: "POST",
						path: scenario === "other" ? "/v1/agents" : "/v1/agents/agent_1/message",
					}
					const caller = yield* Scope.fork(yield* Effect.scope, "sequential")
					const callerSignal = yield* Scope.provide(Effect.abortSignal, caller)
					let signal: AbortSignal | undefined
					const dispatch = Promise.withResolvers<void>()
					const headers = Promise.withResolvers<Response>()
					const body = Promise.withResolvers<Uint8Array>()
					let submitted = 0
					const api: ApiBinding["Service"] = {
						fetch: async (input, init) => {
							const request = new Request(input, init)
							if (new URL(request.url).pathname === CREDENTIAL_CHECK_PATH) {
								return Response.json({ type: "authentication_verified" })
							}
							signal = request.signal
							submitted++
							dispatch.resolve()
							return headers.promise
						},
					}
					const context = Context.make(ApiBinding, api).pipe(Context.add(Clock.Clock, clock))
					const client = new Client(
						{ name: "checkfu-test", version: "1" },
						{ versionNegotiation: { mode } },
					)
					yield* Effect.promise(() =>
						client.connect(
							new StreamableHTTPClientTransport(new URL(MCP_URL), {
								requestInit: { headers: { authorization: `Bearer ${TEST_API_KEY}` } },
								fetch: (input, init) =>
									mcp.handler(new Request(input, { ...init, signal: callerSignal }), context),
							}),
						),
					)
					try {
						const message = {
							input: scenario === "invalid" ? "" : "Hello",
							...(scenario === "no-wait" ? { wait: false } : {}),
							...(timeout_ms === undefined ? {} : { timeout_ms }),
						}
						const result = client.callTool(
							mode === "legacy"
								? { name: "message", arguments: { agent_id: "agent_1", ...message } }
								: {
										name: "execute_write",
										arguments: { endpoints: [endpoint], calls: [{ ...endpoint, body: message }] },
									},
						)
						yield* Effect.promise(() => dispatch.promise)
						if (typeof scenario === "string") {
							if (scenario === "body") {
								const reading = Promise.withResolvers<void>()
								headers.resolve(
									new Response(
										new ReadableStream(
											{
												pull() {
													reading.resolve()
												},
											},
											{ highWaterMark: 0 },
										),
									),
								)
								yield* Effect.promise(() => reading.promise)
							}
							if (scenario === "abort") {
								yield* Scope.close(caller, Exit.void)
								yield* Effect.promise(() => result.catch(() => undefined))
							} else {
								yield* clock.adjust(
									scenario === "body" || scenario === "headers" ? 181_000 : 61_000,
								)
								const failed = yield* Effect.promise(() => result)
								expect(failed.isError).toBe(true)
								expect(JSON.stringify(failed.content)).toContain("service_unavailable")
							}
							expect(submitted).toBe(1)
							if (scenario !== "body") {
								expect(signal?.aborted).toBe(true)
							}
							continue
						}
						yield* clock.adjust((timeout_ms ?? 60_000) + 1000)
						headers.resolve(
							new Response(
								new ReadableStream<Uint8Array>({
									async start(controller) {
										controller.enqueue(await body.promise)
										controller.close()
									},
								}),
								{ headers: { "content-type": "application/json" } },
							),
						)
						yield* clock.adjust(1000)
						body.resolve(new TextEncoder().encode(JSON.stringify(receipt)))
						const answer = yield* Effect.promise(() => result)
						expect(submitted).toBe(1)
						expect(answer.structuredContent).toMatchObject(
							mode === "legacy" ? receipt : { results: [{ body: receipt }] },
						)
					} finally {
						yield* Effect.promise(() => client.close())
					}
				}
			}
		}).pipe(Effect.scoped),
	)

	it.live("gives a held run the wait its body asks for, and no other call more than a minute", () =>
		Effect.gen(function* () {
			const clock = yield* TestClock.make()
			const mcp = makeMcpWebHandler()
			yield* Effect.addFinalizer(() => Effect.promise(() => mcp.dispose()))
			const run = { id: "run_1", session_id: "sess_1", status: "completed" }
			const stateless = { method: "POST", path: "/v1/runs" }
			const inSession = { method: "POST", path: "/v1/sessions/sess_1/runs" }

			for (const [endpoint, body, heldMs] of [
				[stateless, { agent: "agent_1", prompt: "Hello", timeout_ms: 120_000 }, 120_000],
				[stateless, { agent: "agent_1", prompt: "Hello" }, 30_000],
				[inSession, { prompt: "Hello", wait: true, timeout_ms: 120_000 }, 120_000],
				[inSession, { prompt: "Hello", timeout_ms: 120_000 }, 0],
			] as const) {
				let signal: AbortSignal | undefined
				const dispatch = Promise.withResolvers<void>()
				const reply = Promise.withResolvers<Response>()
				const api: ApiBinding["Service"] = {
					fetch: async (input, init) => {
						const request = new Request(input, init)
						if (new URL(request.url).pathname === CREDENTIAL_CHECK_PATH) {
							return Response.json({ type: "authentication_verified" })
						}
						signal = request.signal
						dispatch.resolve()
						return reply.promise
					},
				}
				const context = Context.make(ApiBinding, api).pipe(Context.add(Clock.Clock, clock))
				const client = new Client(
					{ name: "checkfu-test", version: "1" },
					{ versionNegotiation: { mode: "auto" } },
				)
				yield* Effect.promise(() =>
					client.connect(
						new StreamableHTTPClientTransport(new URL(MCP_URL), {
							requestInit: { headers: { authorization: `Bearer ${TEST_API_KEY}` } },
							fetch: (input, init) => mcp.handler(new Request(input, init), context),
						}),
					),
				)
				try {
					const result = client.callTool({
						name: "execute_write",
						arguments: { endpoints: [endpoint], calls: [{ ...endpoint, body }] },
					})
					yield* Effect.promise(() => dispatch.promise)
					yield* clock.adjust(heldMs + 59_000)
					expect(signal?.aborted, JSON.stringify(body)).toBe(false)
					if (heldMs === 0) {
						yield* clock.adjust(2000)
						const failed = yield* Effect.promise(() => result)
						expect(failed.isError).toBe(true)
						expect(JSON.stringify(failed.content)).toContain("service_unavailable")
						expect(signal?.aborted).toBe(true)
						continue
					}
					reply.resolve(Response.json(run))
					const answer = yield* Effect.promise(() => result)
					expect(answer.isError, JSON.stringify(answer.content)).not.toBe(true)
					expect(answer.structuredContent).toMatchObject({ results: [{ body: run }] })
				} finally {
					yield* Effect.promise(() => client.close())
				}
			}
		}).pipe(Effect.scoped),
	)

	it.live("connects a legacy client and calls a tool without sticky sessions", () =>
		Effect.gen(function* () {
			const { fetchWeb } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const client = new Client(
					{ name: "checkfu-test", version: "1" },
					{ versionNegotiation: { mode: "legacy" } },
				)
				try {
					await client.connect(
						new StreamableHTTPClientTransport(new URL(MCP_URL), {
							requestInit: { headers: { authorization: `Bearer ${TEST_API_KEY}` } },
							fetch: fetchWeb,
						}),
					)
					expect((await client.listTools()).tools.map((t) => t.name)).toContain("search")
					const result = await client.callTool({
						name: "search",
						arguments: { path_prefix: "/v1/agents" },
					})
					expect(JSON.stringify(result.content)).toContain("/v1/agents")
				} finally {
					await client.close()
				}
			})
		}).pipe(Effect.scoped),
	)
	for (const protocolVersion of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
		it.live("negotiates, lists and calls tools over " + protocolVersion, () =>
			Effect.gen(function* () {
				const { fetchWeb } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const rpc = async (method: string, params: unknown, version?: string, id?: number) =>
						fetchWeb(MCP_URL, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								accept: "application/json, text/event-stream",
								authorization: `Bearer ${TEST_API_KEY}`,
								...(version === undefined ? {} : { "mcp-protocol-version": version }),
							},
							body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
						})
					const init = {
						protocolVersion,
						capabilities: {},
						clientInfo: { name: "checkfu-test", version: "1" },
					}
					const opened = await rpc("initialize", init, undefined, 1)
					expect(opened.status).toBe(200)
					expect(opened.headers.get("cache-control")).toBe("no-store")
					expect(opened.headers.has("mcp-session-id")).toBe(false)
					const legacyList = JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 2 })
					expect(
						(
							await fetchWeb(
								listToolsRequest("/mcp", { "mcp-protocol-version": protocolVersion }, legacyList),
							)
						).status,
					).toBe(401)
					expect(
						(
							await fetchWeb(
								listToolsRequest(
									"/mcp",
									{
										"mcp-protocol-version": protocolVersion,
										authorization: `Bearer ${TEST_API_KEY}`,
										origin: "https://example.test",
									},
									legacyList,
								),
							)
						).status,
					).toBe(403)

					expect(await opened.json()).toMatchObject({
						id: 1,
						result: { protocolVersion, capabilities: { tools: {} } },
					})
					expect((await rpc("notifications/initialized", {}, protocolVersion)).status).toBe(202)
					const list = await rpc("tools/list", {}, protocolVersion, 2)
					expect(await list.json()).toMatchObject({
						id: 2,
						result: {
							tools: expect.arrayContaining([expect.objectContaining({ name: "search" })]),
						},
					})
					const called = await rpc(
						"tools/call",
						{ name: "execute_read", arguments: { calls: [{ method: "GET", path: "/v1/agents" }] } },
						protocolVersion === "2025-03-26" ? undefined : protocolVersion,
						3,
					)
					expect(await called.json()).toMatchObject({
						id: 3,
						result: { content: [{ type: "text", text: expect.stringContaining("200") }] },
					})
					expect(
						await (await rpc("tools/call", { name: "list_agents" }, protocolVersion, 8)).json(),
					).toMatchObject({
						id: 8,
						error: {
							code: -32_602,
							message:
								'Unknown tool "list_agents". The tools are search, execute_read, execute_write, message, delegate_task, task_status.',
						},
					})
					expect((await rpc("initialize", init, "2026-07-28", 4)).status).toBe(400)
					expect(
						(
							await rpc(
								"initialize",
								init,
								protocolVersion === "2025-11-25" ? "2025-03-26" : "2025-11-25",
								6,
							)
						).status,
					).toBe(400)
					const batch = await fetchWeb(MCP_URL, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							accept: "application/json, text/event-stream",
							authorization: `Bearer ${TEST_API_KEY}`,
							"mcp-protocol-version": protocolVersion,
						},
						body: JSON.stringify([
							{ jsonrpc: "2.0", method: "ping", id: 7 },
							{ jsonrpc: "2.0", method: "notifications/initialized" },
						]),
					})
					if (protocolVersion === "2025-03-26") {
						expect(await batch.json()).toEqual([{ jsonrpc: "2.0", id: 7, result: {} }])
					} else {
						expect(batch.status).toBe(400)
					}
					expect((await rpc("tools/list", {}, "1999-01-01", 5)).status).toBe(400)
				})
			}).pipe(Effect.scoped),
		)
	}

	it.live(
		"exposes its 6 tools (search, execute_read, execute_write, message, delegate_task, task_status) under 6 KB total",
		() =>
			Effect.gen(function* () {
				const { fetchWeb } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = await connectMcp(fetchWeb)
					try {
						const { tools } = await client.listTools()
						expect(tools.map((tool) => tool.name).toSorted()).toEqual([
							"delegate_task",
							"execute_read",
							"execute_write",
							"message",
							"search",
							"task_status",
						])
						const payloadBytes = new TextEncoder().encode(JSON.stringify(tools)).byteLength
						expect(payloadBytes).toBeLessThan(6 * 1024)

						const byName = new Map(tools.map((tool) => [tool.name, tool]))
						const methods = [...new Set(GENERATED_TOOLS.map((tool) => tool.method))]
						const advertised = byName.get("search")?.inputSchema.properties?.["method"]
						expect(advertised).toEqual({ type: "string", enum: expect.arrayContaining(methods) })
						expect(advertised).toHaveProperty("enum.length", methods.length)
						expect(byName.get("execute_read")?.inputSchema).toMatchObject({
							properties: { calls: { items: { properties: { method: { enum: ["GET"] } } } } },
						})
						for (const method of methods) {
							const found = await client.callTool({ name: "search", arguments: { method } })
							expect(found.structuredContent).toMatchObject({
								total: GENERATED_TOOLS.filter((tool) => tool.method === method).length,
							})
						}
						expect(
							(await client.callTool({ name: "search", arguments: { method: "HEAD" } })).isError,
						).toBe(true)
						const hints = (name: string) => {
							const annotations = byName.get(name)?.annotations
							return {
								readOnly: annotations?.readOnlyHint,
								destructive: annotations?.destructiveHint,
							}
						}
						expect(hints("search")).toMatchObject({ readOnly: true })
						expect(hints("execute_read")).toMatchObject({ readOnly: true })
						expect(hints("execute_write")).toEqual({ readOnly: false, destructive: true })
						expect(hints("message")).toEqual({ readOnly: false, destructive: false })
						expect(hints("delegate_task")).toEqual({ readOnly: false, destructive: false })
						expect(hints("task_status")).toMatchObject({ readOnly: true })
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
	)

	it.live("matches advertised inputs and forwards repeated query values on both transports", () =>
		Effect.gen(function* () {
			const urls: Array<URL> = []
			const api: ApiBinding["Service"] = {
				fetch: async (input, init) => {
					const url = new URL(new Request(input, init).url)
					if (url.pathname === CREDENTIAL_CHECK_PATH) {
						return Response.json({ type: "authentication_verified" })
					}
					urls.push(url)
					return Response.json({ data: [] })
				},
			}
			const mcp = makeMcpWebHandler()
			yield* Effect.addFinalizer(() => Effect.promise(() => mcp.dispose()))
			yield* Effect.promise(async () => {
				for (const mode of ["legacy", "auto"] as const) {
					const client = new Client(
						{ name: "checkfu-test", version: "1" },
						{ versionNegotiation: { mode } },
					)
					try {
						await client.connect(
							new StreamableHTTPClientTransport(new URL(MCP_URL), {
								requestInit: { headers: { authorization: `Bearer ${TEST_API_KEY}` } },
								fetch: (input, init) =>
									mcp.handler(new Request(input, init), Context.make(ApiBinding, api)),
							}),
						)
						const { tools } = await client.listTools()
						expect(tools).toHaveLength(6)
						const inputs = new Map(
							tools.map((tool) => {
								const schema = SchemaRepresentation.fromJsonSchemaDocument(
									JsonSchema.fromSchemaDraft2020_12(tool.inputSchema),
									{ patterns: "apply" },
								)
								const decode = Schema.decodeUnknownOption(Schema.toType(schema), {
									onExcessProperty: "error",
								})
								return [tool.name, (args: unknown) => Option.isSome(decode(args))] as const
							}),
						)
						const message = { agent_id: "agent_1", input: "Hello" }
						const endpoint = { method: "GET", path: "/v1/sessions" }
						for (const [name, args] of [
							["message", { ...message, agent_id: "bad/id" }],
							["message", { ...message, input: " " }],
							["message", { ...message, timeout_ms: 10 }],
							["message", { ...message, timeout_ms: 120_001 }],
							["message", { ...message, extra: true }],
							["search", { extra: true }],
							["execute_read", { calls: [] }],
							["execute_read", { calls: Array.from({ length: 21 }, () => endpoint) }],
							["execute_read", { calls: [{ ...endpoint, method: "POST" }] }],
							["execute_read", { calls: [{ ...endpoint, path: "/agents" }] }],
							["execute_read", { calls: [{ ...endpoint, extra: true }] }],
							["execute_write", { endpoints: [endpoint], calls: [] }],
							["execute_write", { endpoints: [{ ...endpoint, extra: true }], calls: [endpoint] }],
						] as const) {
							expect(inputs.get(name)?.(args), name).toBe(false)
							const result = await client.callTool({ name, arguments: args })
							expect(result.isError).toBe(true)
							expect(JSON.stringify(result.content)).toContain("invalid_request_error")
							expect(JSON.stringify(result.content)).not.toContain("RegExp")
						}
						expect(urls).toEqual([])
						const typo = await client.callTool({
							name: "message",
							arguments: { ...message, timout_ms: "private-value" },
						})
						expect(typo.isError).toBe(true)
						expect(JSON.stringify(typo.content)).toContain("Did you mean")
						expect(JSON.stringify(typo.content)).toContain("timeout_ms")
						expect(JSON.stringify(typo.content)).not.toContain("private-value")
						expect(urls).toEqual([])
						for (const timeout_ms of [100, 120_000]) {
							const args = { ...message, timeout_ms }
							expect(inputs.get("message")?.(args)).toBe(true)
							expect(
								(await client.callTool({ name: "message", arguments: args })).isError,
							).not.toBe(true)
							expect(urls.shift()?.pathname).toBe("/v1/agents/agent_1/message")
						}
						for (const [args, count] of [
							[{}, 10],
							[{ limit: 0 }, 1],
							[{ limit: 26 }, 25],
						] as const) {
							expect(inputs.get("search")?.(args)).toBe(true)
							const result = await client.callTool({ name: "search", arguments: args })
							expect(result.structuredContent).toHaveProperty("endpoints.length", count)
						}
						for (const tool of tools.filter(
							({ name }) => name === "execute_read" || name === "execute_write",
						)) {
							const valid = inputs.get(tool.name)!
							for (const [path, query] of [
								[
									"/v1/sessions",
									{ statuses: ["idle", "running"], metadata: ["team=one", "note=a=b"], limit: 5 },
								],
								[
									"/v1/sessions/sess_1/events",
									{ types: ["user.message", "agent.message"], order: "desc" },
								],
							] as const) {
								const endpoint = { method: "GET", path }
								const args = (query: unknown) => ({
									calls: [{ ...endpoint, query }],
									...(tool.name === "execute_write" ? { endpoints: [endpoint] } : {}),
								})
								expect(valid(args(query))).toBe(true)
								expect(valid(args({ a: true, b: [1, false, "value"] }))).toBe(true)
								const result = await client.callTool({ name: tool.name, arguments: args(query) })
								expect(result.isError).not.toBe(true)
								const url = urls.shift()
								expect(url?.pathname).toBe(path)
								for (const [key, value] of Object.entries(query)) {
									expect(url?.searchParams.getAll(key)).toEqual(
										Array.isArray(value) ? value : [String(value)],
									)
								}
								for (const invalid of [null, {}, [["idle"]]]) {
									const bad = args({ statuses: invalid })
									expect(valid(bad)).toBe(false)
									expect((await client.callTool({ name: tool.name, arguments: bad })).isError).toBe(
										true,
									)
								}
								expect(urls).toEqual([])
							}
						}
					} finally {
						await client.close()
					}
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
				expect(yield* Effect.promise(() => health.json())).toEqual({
					status: "ok",
					version: GENERATED_API_VERSION,
				})

				const missingAuth = yield* fetch(listToolsRequest("/mcp"))
				expect(missingAuth.status).toBe(401)
				expect(missingAuth.headers.get("www-authenticate")).toBe("Bearer")
				expect(missingAuth.headers.get("cache-control")).toBe("no-store")
				expect(yield* Effect.promise(() => missingAuth.json())).toMatchObject({
					error: { message: expect.stringContaining("No API key was sent.") },
				})

				const invalidAuth = yield* fetch(
					listToolsRequest("/mcp", { authorization: "Bearer ck_invalid" }),
				)
				expect(invalidAuth.status).toBe(401)

				const expired = "API key key_1 expired at 2026-01-01T00:00:00.000Z."
				for (const [body, message] of [
					[
						JSON.stringify({
							type: "error",
							error: { type: "authentication_error", message: expired },
						}),
						expired,
					],
					["<html>", "Invalid or missing API key."],
				] as const) {
					const refused = yield* fetch(
						listToolsRequest("/mcp", { authorization: `Bearer ${TEST_API_KEY}` }),
						{ fetch: async () => new Response(body, { status: 401 }) },
					)
					expect(refused.status).toBe(401)
					expect(refused.headers.get("www-authenticate")).toBe("Bearer")
					expect(yield* Effect.promise(() => refused.json())).toMatchObject({ error: { message } })
				}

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
				expect(yield* Effect.promise(() => oversized.text())).toContain(
					`Request body exceeds ${MAX_MCP_BODY_BYTES} bytes.`,
				)

				const authorized = yield* fetch(
					listToolsRequest("/mcp", { authorization: `Bearer ${TEST_API_KEY}` }),
				)
				expect(authorized.status).toBe(200)
				expect(authorized.headers.get("cache-control")).toBe("no-store")
			}).pipe(Effect.scoped),
	)

	it.live(
		"keeps the results of the calls before a failing one and names the calls that did not run",
		() =>
			Effect.gen(function* () {
				const { fetchWeb } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = await connectMcp(fetchWeb)
					try {
						const archive = { method: "POST", path: "/v1/agents/agent_nope/archive" }
						const result = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/agents" }, archive],
								calls: [
									{
										method: "POST",
										path: "/v1/agents",
										body: { name: "Batch first", model: "claude-sonnet-4-6" },
									},
									archive,
									{
										method: "POST",
										path: "/v1/agents",
										body: { name: "Never", model: "claude-sonnet-4-6" },
									},
								],
							},
						})
						expect(result.isError).toBe(true)
						const content = result.content as ReadonlyArray<{ readonly text: string }>
						const answer = JSON.parse(content[0]?.text ?? "{}") as {
							readonly error: { readonly type: string }
							readonly request_id: string
							readonly results: ReadonlyArray<{
								readonly status: number
								readonly body: { readonly name: string }
							}>
							readonly failed_call: { readonly index: number }
							readonly not_run: ReadonlyArray<{ readonly method: string; readonly path: string }>
						}
						expect(answer.error.type).toBe("not_found_error")
						expect(answer.request_id).toMatch(/\S/u)
						expect(answer.results).toHaveLength(1)
						expect(answer.results[0]).toMatchObject({ status: 201, body: { name: "Batch first" } })
						expect(answer.failed_call.index).toBe(1)
						expect(answer.not_run).toEqual([{ method: "POST", path: "/v1/agents" }])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
	)

	it.live("stops a batch when its results together pass the tool result limit", () =>
		Effect.gen(function* () {
			const mcp = makeMcpWebHandler()
			yield* Effect.addFinalizer(() => Effect.promise(() => mcp.dispose()))
			const sent: Array<string> = []
			const api: ApiBinding["Service"] = {
				fetch: async (input, init) => {
					const request = new Request(input, init)
					const path = new URL(request.url).pathname
					if (path === CREDENTIAL_CHECK_PATH) {
						return Response.json({ type: "authentication_verified" })
					}
					sent.push(`${request.method} ${path}`)
					return Response.json({ text: "x".repeat(90_000) })
				},
			}
			const client = new Client({ name: "checkfu-test", version: "1" })
			yield* Effect.promise(() =>
				client.connect(
					new StreamableHTTPClientTransport(new URL(MCP_URL), {
						requestInit: { headers: { authorization: `Bearer ${TEST_API_KEY}` } },
						fetch: (input, init) =>
							mcp.handler(new Request(input, init), Context.make(ApiBinding, api)),
					}),
				),
			)
			try {
				const read = { method: "GET", path: "/v1/agents" }
				const write = { method: "POST", path: "/v1/decisions" }
				const textOf = (result: { readonly content?: unknown }): string => {
					const content = result.content as ReadonlyArray<{ readonly text: string }>
					return content[0]?.text ?? "{}"
				}

				const fits = yield* Effect.promise(() =>
					client.callTool({ name: "execute_read", arguments: { calls: [read, read] } }),
				)
				expect(fits.isError).not.toBe(true)

				const reads = yield* Effect.promise(() =>
					client.callTool({
						name: "execute_read",
						arguments: { calls: [read, read, read, read] },
					}),
				)
				expect(reads.isError).toBe(true)
				expect(JSON.parse(textOf(reads))).toMatchObject({
					error: {
						type: "invalid_request_error",
						message:
							"The results of calls[0] to calls[2] together exceed the 200000-character limit for tool results. Run calls[2] and the calls after it in another batch.",
					},
					results: [
						{ ...read, status: 200 },
						{ ...read, status: 200 },
					],
					failed_call: { ...read, index: 2 },
					not_run: [read],
				})

				const writes = yield* Effect.promise(() =>
					client.callTool({
						name: "execute_write",
						arguments: { endpoints: [write], calls: [write, write, write, write] },
					}),
				)
				expect(writes.isError).toBe(true)
				expect(JSON.parse(textOf(writes))).toMatchObject({
					error: {
						type: "response_too_large",
						message:
							"The results of calls[0] to calls[2] together exceed the 200000-character limit for tool results. The API accepted calls[2]: read the resource to see its result, and do not send that call again. Run the calls after it in another batch.",
					},
					results: [
						{ ...write, status: 200 },
						{ ...write, status: 200 },
					],
					failed_call: { ...write, index: 2 },
					not_run: [write],
				})
				expect(sent).toEqual([
					...[read, read, read, read, read].map(({ path }) => `GET ${path}`),
					...[write, write, write].map(({ path }) => `POST ${path}`),
				])
			} finally {
				yield* Effect.promise(() => client.close())
			}
		}).pipe(Effect.scoped),
	)

	it.live("checks retry keys before writes and limits timeout advice to the failed call", () =>
		Effect.gen(function* () {
			const mcp = makeMcpWebHandler()
			yield* Effect.addFinalizer(() => Effect.promise(() => mcp.dispose()))
			const clock = yield* TestClock.make()
			for (const mode of ["legacy", "auto"] as const) {
				const sent: Array<string> = []
				const dispatched = Promise.withResolvers<void>()
				const api: ApiBinding["Service"] = {
					fetch: async (input, init) => {
						const request = new Request(input, init)
						const path = new URL(request.url).pathname
						if (path === CREDENTIAL_CHECK_PATH) {
							return Response.json({ type: "authentication_verified" })
						}
						sent.push(path)
						if (path === "/v1/coding_tasks") {
							dispatched.resolve()
							return new Promise<Response>(() => {})
						}
						return Response.json({ ok: true })
					},
				}
				const context = Context.make(ApiBinding, api).pipe(Context.add(Clock.Clock, clock))
				const client = new Client(
					{ name: "checkfu-test", version: "1" },
					{ versionNegotiation: { mode } },
				)
				yield* Effect.promise(() =>
					client.connect(
						new StreamableHTTPClientTransport(new URL(MCP_URL), {
							requestInit: { headers: { authorization: `Bearer ${TEST_API_KEY}` } },
							fetch: (input, init) => mcp.handler(new Request(input, init), context),
						}),
					),
				)
				try {
					const first = { method: "POST", path: "/v1/decisions" }
					const task = { method: "POST", path: "/v1/coding_tasks" }
					const batch = (second: typeof first, idempotency_key: string) =>
						client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [first, task],
								calls: [first, { ...second, idempotency_key }, first],
							},
						})
					for (const [target, key] of [
						[first, "unsupported"],
						[task, " "],
						[task, "bad\nkey"],
					] as const) {
						const result = yield* Effect.promise(() => batch(target, key))
						expect(JSON.stringify(result.content)).toContain("invalid_request_error")
						expect(sent).toEqual([])
					}
					const result = batch(task, "retry_task")
					yield* Effect.promise(() => dispatched.promise)
					yield* clock.adjust("61 seconds")
					const answer = yield* Effect.promise(() => result)
					const content = answer.content as ReadonlyArray<{ text: string }>
					const error = JSON.parse(content[0]?.text ?? "{}") as { error: { message: string } }
					expect(error).toMatchObject({
						results: [{ ...first, status: 200 }],
						failed_call: { ...task, index: 1 },
						not_run: [first],
					})
					expect(error.error.message).toContain("Retry only calls[1]")
					expect(error.error.message).toContain("same arguments and idempotency_key")
					expect(error.error.message).not.toContain("Retry this tool")
					expect(sent).toEqual([first.path, task.path])
				} finally {
					yield* Effect.promise(() => client.close())
				}
			}
		}).pipe(Effect.scoped),
	)

	it.live("refuses every operation excluded from MCP before calling the API", () =>
		Effect.gen(function* () {
			const { fetchWeb, apiRequests } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const client = await connectMcp(fetchWeb)
				try {
					const reads = [
						{ method: "GET", path: "/v1/api_keys" },
						{ method: "GET", path: "/v1/sessions/sess_x/events/stream" },
						{ method: "GET", path: "/v1/audit/export" },
					]
					const writes = [
						{ method: "POST", path: "/v1/api_keys", body: { name: "via-mcp" } },
						{ method: "POST", path: "/v1/custody/rewrap", body: {} },
						{
							method: "POST",
							path: "/v1/vaults/vlt_x/credentials",
							body: { auth: { type: "static_secret", token: "secret" } },
						},
						{ method: "POST", path: "/v1/provider_credentials", body: {} },
						{ method: "POST", path: "/v1/webhooks/whe_x/rotate_secret" },
						{ method: "POST", path: "/v1/budgets", body: {} },
					]
					const before = apiRequests.length
					const refusals: Array<string> = []
					for (const call of reads) {
						const result = await client.callTool({
							name: "execute_read",
							arguments: { calls: [call] },
						})
						expect(result.isError, call.path).toBe(true)
						refusals.push(JSON.stringify(result.content))
					}
					for (const call of writes) {
						const result = await client.callTool({
							name: "execute_write",
							arguments: { endpoints: [{ method: call.method, path: call.path }], calls: [call] },
						})
						expect(result.isError, call.path).toBe(true)
						refusals.push(JSON.stringify(result.content))
					}
					expect(apiRequests.length).toBe(before)
					for (const refusal of refusals) {
						expect(refusal).toContain("is not available over MCP")
					}
					expect(refusals[1]).toContain("GET /v1/sessions/{session_id}/events")

					const allowed = await client.callTool({
						name: "execute_read",
						arguments: {
							calls: [
								"/v1/agents",
								"/v1/budgets",
								"/v1/budgets/bdg_x",
								"/v1/usage",
								"/v1/usage/series",
								"/v1/audit",
								"/v1/audit/verify",
								"/v1/inbound_channels",
								"/v1/inbound_channels/ich_x",
								"/v1/inbound_channels/ich_x/conversations",
								"/v1/inbound_channels/ich_x/events",
								"/v1/inbound_channels/ich_x/identities",
								"/v1/inbound_channels/ich_x/identities/cid_x",
							].map((path) => ({ method: "GET", path })),
						},
					})
					expect(JSON.stringify(allowed.content)).not.toMatch(
						/is not available over MCP|MCP has no endpoint/u,
					)
				} finally {
					await client.close()
				}
			})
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

	it.live("looks up a provider-qualified model through the suggested catalog search", () =>
		Effect.gen(function* () {
			const { fetchWeb } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const client = await connectMcp(fetchWeb)
				try {
					const model = { id: "claude-sonnet-5-5", provider: "anthropic" }
					const answer = await client.callTool({
						name: "execute_read",
						arguments: {
							calls: [
								{
									path: "/v1/models",
									query: { search: model.provider + "/" + model.id, include_unusable: true },
								},
								{ path: "/v1/models/" + model.id },
							],
						},
					})
					expect(answer.isError).not.toBe(true)
					expect(answer.structuredContent).toMatchObject({
						results: [
							{
								status: 200,
								body: { data: expect.arrayContaining([expect.objectContaining(model)]) },
							},
							{ status: 200, body: model },
						],
					})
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

					const model = await client.callTool({
						name: "execute_read",
						arguments: { calls: [{ path: "/v1/models/provider/model" }] },
					})
					expect(model.isError).toBe(true)
					expect(JSON.stringify(model.content)).not.toContain("query.search")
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

	it.live(
		"rejects backslash traversal, encoded path delimiters/dots, and semicolon paths in execute_read and execute_write",
		() =>
			Effect.gen(function* () {
				const calls: Array<string> = []
				const apiBinding: ApiBinding["Service"] = {
					fetch: async (input, init) => {
						const req = new Request(input, init)
						const url = new URL(req.url)
						if (url.pathname === CREDENTIAL_CHECK_PATH) {
							return new Response(JSON.stringify({ type: "authentication_verified" }), {
								status: 200,
								headers: { "content-type": "application/json" },
							})
						}
						calls.push(`${req.method} ${url.pathname}`)
						return new Response(JSON.stringify({ ok: true }), {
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
						const traversalPaths = [
							String.raw`/v1/agents/x\..\..\sessions`,
							String.raw`/v1/agents/x\..\..\..\internal`,
							"/v1/agents/foo%2fbar",
							"/v1/agents/foo%5cbar",
							"/v1/agents/%2e%2e/sessions",
							"/v1/agents/foo;bar=1",
							"/v1/agents/foo%3bbar=1",
							"/v1/agents/foo%00bar",
						]
						for (const path of traversalPaths) {
							const readRes = await client.callTool({
								name: "execute_read",
								arguments: { calls: [{ method: "GET", path }] },
							})
							expect(readRes.isError, `execute_read(${JSON.stringify(path)})`).toBe(true)

							const writeRes = await client.callTool({
								name: "execute_write",
								arguments: {
									endpoints: [{ method: "POST", path }],
									calls: [{ method: "POST", path }],
								},
							})
							expect(writeRes.isError, `execute_write(${JSON.stringify(path)})`).toBe(true)
						}
						expect(calls).toEqual([])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
	)

	it.live(
		"enforces template denylists on concrete paths and prefers literal templates over wildcards",
		() =>
			Effect.gen(function* () {
				const runWithFilter = (
					includesOperation: (op: { readonly method: string; readonly path: string }) => boolean,
					body: (client: Client, calls: Array<string>) => Promise<void>,
				) =>
					Effect.gen(function* () {
						const calls: Array<string> = []
						const apiBinding: ApiBinding["Service"] = {
							fetch: async (input, init) => {
								const req = new Request(input, init)
								const url = new URL(req.url)
								if (url.pathname === CREDENTIAL_CHECK_PATH) {
									return new Response(JSON.stringify({ type: "authentication_verified" }), {
										status: 200,
										headers: { "content-type": "application/json" },
									})
								}
								calls.push(`${req.method} ${url.pathname}`)
								return new Response(JSON.stringify({ ok: true }), {
									status: 200,
									headers: { "content-type": "application/json" },
								})
							},
						}
						const mcp = makeMcpWebHandler({ includesOperation })
						yield* Effect.addFinalizer(() => Effect.promise(() => mcp.dispose()))
						yield* Effect.promise(async () => {
							const client = await connectMcp((input, init) =>
								mcp.handler(
									typeof input === "string" || "href" in input ? new Request(input, init) : input,
									Context.make(ApiBinding, apiBinding),
								),
							)
							try {
								await body(client, calls)
							} finally {
								await client.close()
							}
						})
					}).pipe(Effect.scoped)

				// Parameterized template denylist must block concrete DELETE and GET paths.
				yield* runWithFilter(
					(op) => op.path !== "/v1/webhooks/{webhook_id}",
					async (client, calls) => {
						const searchRes = await client.callTool({
							name: "search",
							arguments: { path_prefix: "/v1/webhooks", limit: 25 },
						})
						const endpoints = (
							searchRes.structuredContent as {
								readonly endpoints: ReadonlyArray<{ readonly path: string }>
							}
						).endpoints
						expect(endpoints.some((e) => e.path === "/v1/webhooks/{webhook_id}")).toBe(false)

						const blockedDelete = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "DELETE", path: "/v1/webhooks/wh_123" }],
								calls: [{ method: "DELETE", path: "/v1/webhooks/wh_123" }],
							},
						})
						expect(blockedDelete.isError).toBe(true)

						const blockedGet = await client.callTool({
							name: "execute_read",
							arguments: { calls: [{ method: "GET", path: "/v1/webhooks/wh_123" }] },
						})
						expect(blockedGet.isError).toBe(true)
						expect(calls).toEqual([])

						const allowedList = await client.callTool({
							name: "execute_read",
							arguments: { calls: [{ method: "GET", path: "/v1/webhooks" }] },
						})
						expect(allowedList.isError).not.toBe(true)
						expect(calls).toEqual(["GET /v1/webhooks"])
					},
				)

				// Denying literal sibling /v1/automations/test must not fall back to /v1/automations/{automation_id}.
				yield* runWithFilter(
					(op) => op.path !== "/v1/automations/test",
					async (client, calls) => {
						const blockedLiteral = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/automations/test" }],
								calls: [{ method: "POST", path: "/v1/automations/test" }],
							},
						})
						expect(blockedLiteral.isError).toBe(true)
						expect(calls).toEqual([])

						const allowedWildcard = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/automations/auto_123" }],
								calls: [{ method: "POST", path: "/v1/automations/auto_123" }],
							},
						})
						expect(allowedWildcard.isError).not.toBe(true)
						expect(calls).toEqual(["POST /v1/automations/auto_123"])
					},
				)

				// Denying wildcard /v1/automations/{automation_id} must block concrete IDs while allowing literal /v1/automations/test.
				yield* runWithFilter(
					(op) => op.path !== "/v1/automations/{automation_id}",
					async (client, calls) => {
						const blockedWildcard = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/automations/auto_123" }],
								calls: [{ method: "POST", path: "/v1/automations/auto_123" }],
							},
						})
						expect(blockedWildcard.isError).toBe(true)
						expect(calls).toEqual([])

						const allowedLiteral = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/automations/test" }],
								calls: [{ method: "POST", path: "/v1/automations/test" }],
							},
						})
						expect(allowedLiteral.isError).not.toBe(true)
						expect(calls).toEqual(["POST /v1/automations/test"])
					},
				)
			}),
	)

	it.live("reports a missing message receipt and gives the caller its retry options", () =>
		Effect.promise(async () => {
			const { result, calls } = await callServedTool(
				"message",
				{ agent_id: "agent_1", input: "Hello", idempotency_key: "msg-1" },
				() => ({ status: 200, body: "" }),
			)
			expect(calls).toHaveLength(1)
			expect(result.isError).toBe(true)
			expect(JSON.stringify(result.content)).toContain(
				"Retry this tool with the same arguments and idempotency_key.",
			)
		}),
	)

	it.live("stops a write batch when the API accepts a call but returns no receipt", () =>
		Effect.promise(async () => {
			const write = { method: "POST", path: "/v1/agents" }
			const { result, calls } = await callServedTool(
				"execute_write",
				{
					endpoints: [write],
					calls: [
						{ ...write, body: { name: "A" }, idempotency_key: "agent-a" },
						{ ...write, body: { name: "B" } },
					],
				},
				() => ({ status: 201, body: "" }),
			)
			expect(calls).toEqual([{ ...write, body: { name: "A" } }])
			expect(result.isError).toBe(true)
			const content = result.content as ReadonlyArray<{ text: string }>
			expect(JSON.parse(content[0]?.text ?? "{}")).toMatchObject({
				error: {
					type: "service_unavailable",
					message: expect.stringContaining(
						"Retry only calls[0] with the same arguments and idempotency_key.",
					),
				},
				results: [],
				failed_call: { ...write, index: 0 },
				not_run: [write],
			})
		}),
	)

	it.live(
		"fails with unknownOutcome when a 2xx response stream errors mid-read while preserving empty 204 responses",
		() =>
			Effect.gen(function* () {
				const encoder = new TextEncoder()
				const apiBinding: ApiBinding["Service"] = {
					fetch: async (input, init) => {
						const req = new Request(input, init)
						const url = new URL(req.url)
						if (url.pathname === CREDENTIAL_CHECK_PATH) {
							return new Response(JSON.stringify({ type: "authentication_verified" }), {
								status: 200,
								headers: { "content-type": "application/json" },
							})
						}
						if (req.method === "GET" && url.pathname === "/v1/agents") {
							let sentFirst = false
							const stream = new ReadableStream<Uint8Array>({
								pull(controller) {
									if (!sentFirst) {
										sentFirst = true
										controller.enqueue(encoder.encode('{"data":['))
										return
									}
									controller.error(new Error("mid-stream reset"))
								},
							})
							return new Response(stream, {
								status: 200,
								headers: { "content-type": "application/json" },
							})
						}
						if (req.method === "POST" && url.pathname === "/v1/agents") {
							const stream = new ReadableStream<Uint8Array>({
								pull(controller) {
									controller.error(new Error("connection dropped"))
								},
							})
							return new Response(stream, {
								status: 200,
								headers: { "content-type": "application/json" },
							})
						}
						if (req.method === "DELETE" && url.pathname === "/v1/webhooks/wh_1") {
							return new Response(null, { status: 204 })
						}
						if (req.method === "DELETE" && url.pathname === "/v1/webhooks/wh_reset") {
							return new Response(
								new ReadableStream<Uint8Array>({
									pull(controller) {
										controller.error(new Error("mid-stream reset"))
									},
								}),
								{ status: 200, headers: { "content-type": "application/json" } },
							)
						}
						return new Response(JSON.stringify({ ok: true }), { status: 200 })
					},
				}
				const mcp = makeMcpWebHandler()
				yield* Effect.addFinalizer(() => Effect.promise(() => mcp.dispose()))

				yield* Effect.promise(async () => {
					const client = await connectMcp((input, init) =>
						mcp.handler(
							typeof input === "string" || "href" in input ? new Request(input, init) : input,
							Context.make(ApiBinding, apiBinding),
						),
					)
					try {
						const readErr = await client.callTool({
							name: "execute_read",
							arguments: { calls: [{ method: "GET", path: "/v1/agents" }] },
						})
						expect(readErr.isError).toBe(true)
						expect(JSON.stringify(readErr.content)).toContain("service_unavailable")
						expect(JSON.stringify(readErr.content)).toContain("Retrying is safe.")

						const writeErrNoKey = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/agents" }],
								calls: [{ method: "POST", path: "/v1/agents", body: { name: "A" } }],
							},
						})
						expect(writeErrNoKey.isError).toBe(true)
						expect(JSON.stringify(writeErrNoKey.content)).toContain("service_unavailable")
						expect(JSON.stringify(writeErrNoKey.content)).toContain(
							"whether this call took effect is unknown",
						)

						const writeErrWithKey = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/agents" }],
								calls: [
									{
										method: "POST",
										path: "/v1/agents",
										body: { name: "A" },
										idempotency_key: "idem_stream_1",
									},
								],
							},
						})
						expect(writeErrWithKey.isError).toBe(true)
						expect(JSON.stringify(writeErrWithKey.content)).toContain(
							"Retry this tool with the same arguments and idempotency_key.",
						)

						const repeatable = { method: "DELETE", path: "/v1/webhooks/wh_reset" }
						const idempotentWriteErr = await client.callTool({
							name: "execute_write",
							arguments: { endpoints: [repeatable], calls: [repeatable] },
						})
						expect(idempotentWriteErr.isError).toBe(true)
						expect(JSON.stringify(idempotentWriteErr.content)).toContain("Retrying is safe.")

						const empty204 = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "DELETE", path: "/v1/webhooks/wh_1" }],
								calls: [{ method: "DELETE", path: "/v1/webhooks/wh_1" }],
							},
						})
						expect(empty204.isError).not.toBe(true)
						expect(empty204.structuredContent).toEqual({
							results: [{ method: "DELETE", path: "/v1/webhooks/wh_1", status: 204, body: {} }],
						})
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
	)

	it.live(
		"forwards x-checkfu-workspace to upstream API calls for root and workspace-scoped keys",
		() =>
			Effect.gen(function* () {
				expect(
					credentialHeaders({
						authorization: "Bearer ck_test",
						[WORKSPACE_HEADER]: "ws_alpha",
					}),
				).toEqual({
					authorization: "Bearer ck_test",
					[WORKSPACE_HEADER]: "ws_alpha",
				})
				expect(hasCredential({ [WORKSPACE_HEADER]: "ws_alpha" })).toBe(false)

				const { fetch, fetchWeb, apiFetch } = yield* makeTestServer
				const rootAuth = { authorization: `Bearer ${TEST_API_KEY}` }

				const workspaceOnlyNoAuth = yield* fetch(
					listToolsRequest("/mcp", { [WORKSPACE_HEADER]: DEFAULT_WORKSPACE_ID }),
				)
				expect(workspaceOnlyNoAuth.status).toBe(401)

				const createdWorkspaceRes = yield* Effect.promise(() =>
					apiFetch("https://api.test/v1/workspaces", {
						method: "POST",
						headers: { ...rootAuth, "content-type": "application/json" },
						body: JSON.stringify({ name: "MCP Alpha" }),
					}),
				)
				expect(createdWorkspaceRes.status).toBe(201)
				const wsAlpha = (
					(yield* Effect.promise(() => createdWorkspaceRes.json())) as {
						readonly id: string
					}
				).id

				const scopedKeyRes = yield* Effect.promise(() =>
					apiFetch("https://api.test/v1/api_keys", {
						method: "POST",
						headers: { ...rootAuth, "content-type": "application/json" },
						body: JSON.stringify({ name: "alpha-scoped", workspace_id: wsAlpha }),
					}),
				)
				expect(scopedKeyRes.status).toBe(201)
				const scopedSecret = (
					(yield* Effect.promise(() => scopedKeyRes.json())) as {
						readonly secret: string
					}
				).secret

				// Root key targeting non-default workspace isolates created resources from ws_default.
				yield* Effect.promise(async () => {
					const alphaClient = await connectMcp(fetchWeb, {
						...rootAuth,
						[WORKSPACE_HEADER]: wsAlpha,
					})
					const defaultClient = await connectMcp(fetchWeb, rootAuth)
					try {
						const createRes = await alphaClient.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/agents" }],
								calls: [
									{
										method: "POST",
										path: "/v1/agents",
										idempotency_key: "ws-alpha-agent-1",
										body: { name: "Alpha Agent", model: "claude-sonnet-4-6" },
									},
								],
							},
						})
						expect(createRes.isError).not.toBe(true)
						const createdId = (
							createRes.structuredContent as {
								readonly results: ReadonlyArray<{ readonly body: { readonly id: string } }>
							}
						).results[0]?.body.id
						expect(createdId).toBeTruthy()

						const alphaList = await alphaClient.callTool({
							name: "execute_read",
							arguments: { calls: [{ method: "GET", path: "/v1/agents" }] },
						})
						expect(alphaList.isError).not.toBe(true)
						expect(JSON.stringify(alphaList.structuredContent)).toContain(createdId)

						const defaultList = await defaultClient.callTool({
							name: "execute_read",
							arguments: { calls: [{ method: "GET", path: "/v1/agents" }] },
						})
						expect(defaultList.isError).not.toBe(true)
						expect(JSON.stringify(defaultList.structuredContent)).not.toContain(createdId)
					} finally {
						await alphaClient.close()
						await defaultClient.close()
					}
				})

				// Workspace-scoped key with matching workspace header succeeds; mismatched workspace header is rejected with 403.
				const matchingScoped = yield* fetch(
					listToolsRequest("/mcp", {
						authorization: `Bearer ${scopedSecret}`,
						[WORKSPACE_HEADER]: wsAlpha,
					}),
				)
				expect(matchingScoped.status).toBe(200)

				const mismatchedScoped = yield* fetch(
					listToolsRequest("/mcp", {
						authorization: `Bearer ${scopedSecret}`,
						[WORKSPACE_HEADER]: DEFAULT_WORKSPACE_ID,
					}),
				)
				expect(mismatchedScoped.status).toBe(403)
				const mismatchedBody = (yield* Effect.promise(() => mismatchedScoped.json())) as {
					readonly type: string
					readonly error: { readonly type: string }
				}
				expect(mismatchedBody.type).toBe("error")
				expect(mismatchedBody.error.type).toBe("permission_error")

				// Non-JSON 403 from an upstream proxy during credential verification stays fail-closed (503).
				const proxyForbidden = yield* fetch(
					listToolsRequest("/mcp", { authorization: `Bearer ${TEST_API_KEY}` }),
					{
						fetch: async () => new Response("<html>Forbidden</html>", { status: 403 }),
					},
				)
				expect(proxyForbidden.status).toBe(503)

				const limited = yield* fetch(
					listToolsRequest("/mcp", { authorization: `Bearer ${TEST_API_KEY}` }),
					{
						fetch: async () =>
							Response.json(
								{
									type: "error",
									error: { type: "rate_limit_error", message: "Too many wrong API keys." },
								},
								{ status: 429, headers: { "retry-after": "10" } },
							),
					},
				)
				expect(limited.status).toBe(429)
				expect(limited.headers.get("retry-after")).toBe("10")
			}).pipe(Effect.scoped),
	)
})
