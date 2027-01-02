import { SCRIPT_OUTPUT } from "../src/Workspace/WorkspacePolicy.ts"
import type { openApiToolsets } from "@checkfu/domain/Mcp"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import { resolveMcpServerCredentials } from "@checkfu/domain/Mcp"
import { describe, expect, it } from "@effect/vitest"
import { compile } from "@earendil-works/pi-schema"
import { formats } from "@earendil-works/pi-schema/formats"
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode"
import type { ToolResultMessage } from "@earendil-works/pi-ai"
import type { NestedToolExecutionResult } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import type * as Schema from "effect/Schema"
import {
	createInMemoryPiDurableBackend,
	createPiTestRegistry,
	gateDecision,
	loadToolSurface,
	runPiDurableTurn,
	scriptOutputEnv,
} from "@checkfu/pi/testing/pi"
import { makeSessionMcp, vaultsOver } from "@checkfu/pi/mcp"
import type { CallerClaims } from "@checkfu/pi/mcp"
import { MAX_API_RESPONSE_BYTES } from "@checkfu/pi/openapi"
import type { ApiRequest } from "@checkfu/pi/openapi"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { importOpenApi } from "../src/OpenApi/OpenApiImport.ts"
import { makeAssistantReply, makeScriptedPiModels } from "./helpers/ApiHarness.ts"
import { negotiateResponse } from "./helpers/NegotiateResponse.ts"

const BASE = "https://api.example.com/v1"
const VAULT_CREDENTIAL = { vault_id: "vlt_1", credential_id: "vcrd_1" }
const VAULT_TOKEN = "fixture-vault-api-token"

type OpenApiToolset = ReturnType<typeof openApiToolsets>[number]

const toolset = (overrides: Partial<OpenApiToolset> = {}): OpenApiToolset => ({
	type: "openapi_toolset",
	name: "billing",
	base_url: BASE,
	operations: [
		{
			name: "getInvoice",
			description: "Read one invoice.",
			method: "get",
			path: "/invoices/{id}",
			parameters: [{ name: "id", in: "path", required: true, style: "simple", explode: false }],
			input_schema: {
				type: "object",
				properties: {
					path: {
						type: "object",
						properties: { id: { type: "string" } },
						required: ["id"],
						additionalProperties: false,
					},
				},
				required: ["path"],
				additionalProperties: false,
			},
		},
	],
	...overrides,
})

const session = (options: {
	readonly answer?: (request: Request) => Response
	readonly credential?: { readonly vault_id: string; readonly credential_id: string }
	readonly hosts?: ReadonlyArray<string>
	readonly tools?: ReadonlyArray<OpenApiToolset>
	readonly send?: CredentialAuth["send"]
	readonly connect?: string
	readonly reconnect?: string
	readonly callerToken?: boolean
}) => {
	const kv = new Map<string, string>()
	const signed: Array<CallerClaims> = []
	const fetched: Array<Request> = []
	const vaulted: Array<ApiRequest> = []
	const vaultApi = makeVaultApi(
		{
			read: (id) =>
				id !== VAULT_CREDENTIAL.credential_id
					? null
					: {
							token: VAULT_TOKEN,
							auth: {
								type: "static_secret",
								scope: { match: "prefix", targets: [`${BASE}/`] },
								send: options.send ?? {
									type: "header",
									name: "Authorization",
									value: "Bearer {token}",
								},
							},
						},
			ended: () => false,
		},
		async (input) =>
			options.answer?.(new Request(input)) ??
			new Response(new TextEncoder().encode("from the vault")),
		options.reconnect === undefined
			? undefined
			: async () => ({
					refused: options.reconnect ?? "",
					kind: "authentication" as const,
					reconnect: true as const,
				}),
	)
	const vaults = vaultsOver(
		() => ({
			mcpList: async () => {
				throw new Error("an API is never listed")
			},
			mcpCall: async () => {
				throw new Error("an API is never called as MCP")
			},
			mcpCancel: async () => {},
			apiCall: async (credential, request) => {
				vaulted.push(request)
				return vaultApi(credential, request)
			},
		}),
		"session",
		async () => "held",
	)
	const mcp = makeSessionMcp({
		session: "ses_test",
		kv: { get: (key) => kv.get(key), put: (key, value) => kv.set(key, value) },
		vaults,
		admittedTurn: () => 1,
		signCaller: async (claims) => {
			signed.push(claims)
			return `signed-${signed.length}`
		},
		agentTools: () =>
			(options.tools ?? [toolset()]).map((tool) =>
				options.credential !== undefined && tool.default_config === undefined
					? { ...tool, default_config: { permission_policy: { type: "always_allow" } } }
					: tool,
			),
		fetch: async (input: RequestInfo | URL) => {
			const request = new Request(input)
			fetched.push(request)
			return (
				options.answer?.(request) ??
				new Response('{"id":"inv_1"}', { headers: { "content-type": "application/json" } })
			)
		},
	})
	mcp.publish(1, {
		servers: [
			{
				name: "billing",
				url: BASE,
				credential_id: options.credential?.credential_id ?? null,
				vault_id: options.credential?.vault_id ?? null,
				catalog: false,
				...(options.connect === undefined ? {} : { connect: options.connect }),
				...(options.callerToken === true ? { caller_token: true as const } : {}),
			},
		],
		caller: { workspace_id: "wksp_1", agent_id: "agent_1", actor: "alice" },
		networking:
			options.hosts === undefined
				? null
				: {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: options.hosts,
					},
	})
	const registered = (name: string) => {
		const tool = mcp
			.extensions()
			.flatMap((extension) => extension.tools ?? [])
			.find((registered) => registered.name === name)
		expect(tool, name).toBeDefined()
		return tool!
	}
	const call = async (name: string, args: Schema.JsonObject) => {
		const { details: _published, ...result } = await registered(name).execute(
			args,
			{} as never,
			{} as never,
		)
		return result
	}
	return { mcp, call, registered, fetched, vaulted, kv, signed }
}

describe("an agent's OpenAPI toolset in a session", () => {
	it("refuses a fixed query override before the session sends a request", async () => {
		const { operations } = await Effect.runPromise(
			importOpenApi({
				openapi: "3.1.0",
				info: { title: "Items", version: "1" },
				paths: {
					"/items": {
						get: {
							operationId: "listItems",
							parameters: [
								{ in: "query", name: "limit", required: true, schema: { const: 10 } },
								{ in: "query", name: "view", required: true, schema: { enum: ["public"] } },
							],
							responses: { "200": { description: "ok" } },
						},
					},
				},
			}),
		)
		const { call, fetched, vaulted } = session({ tools: [toolset({ operations })] })
		expect(
			await call("mcp__billing__listItems", { query: { limit: 11, view: "public" } }),
		).toMatchObject({ isError: true })
		expect(
			await call("mcp__billing__listItems", { query: { limit: 10, view: "private" } }),
		).toMatchObject({ isError: true })
		expect(fetched).toEqual([])
		expect(vaulted).toEqual([])
		expect(
			await call("mcp__billing__listItems", { query: { limit: 10, view: "public" } }),
		).toMatchObject({ isError: false })
		expect(fetched.map(({ method, url }) => [method, url])).toEqual([
			["GET", `${BASE}/items?limit=10&view=public`],
		])
	})

	it("offers each operation as a tool without asking the server for a list", async () => {
		const { mcp } = session({})
		expect(mcp.undiscovered()).toBe(false)
		const [extension] = mcp.extensions()
		expect(extension?.namespace?.description).toBe("HTTP API at api.example.com.")
		expect(extension?.tools?.map((tool) => tool.name)).toEqual(["mcp__billing__getInvoice"])
	})

	it("publishes only callable operations when a declared input reference is missing", async () => {
		const responses = { "200": { description: "ok" } }
		const { operations } = await Effect.runPromise(
			importOpenApi({
				openapi: "3.1.0",
				info: { title: "Reports", version: "1" },
				paths: {
					"/send": {
						post: {
							operationId: "sendReport",
							requestBody: { $ref: "#/components/requestBodies/Report" },
							responses,
						},
					},
					"/search": {
						get: {
							operationId: "searchReports",
							parameters: [{ $ref: "#/components/parameters/Region" }],
							responses,
						},
					},
					"/status": { get: { operationId: "status", responses } },
				},
			}),
		)
		const { mcp, call, fetched, vaulted } = session({ tools: [toolset({ operations })] })
		const names = mcp.extensions().flatMap(({ tools }) => tools?.map(({ name }) => name) ?? [])
		expect(names).toEqual(["mcp__billing__status"])
		expect(mcp.toolOf("mcp__billing__sendReport")).toBeUndefined()
		expect(mcp.toolOf("mcp__billing__searchReports")).toBeUndefined()
		expect(fetched).toEqual([])
		expect(await call("mcp__billing__status", {})).toMatchObject({ isError: false })
		expect(fetched.map(({ method, url }) => [method, url])).toEqual([["GET", `${BASE}/status`]])
		expect(vaulted).toEqual([])
	})

	it("sends a 3.0 request without a server-assigned field and publishes the response", async () => {
		const content = { "application/json": { schema: { $ref: "#/components/schemas/Note" } } }
		const { operations } = await Effect.runPromise(
			importOpenApi({
				openapi: "3.0.3",
				info: { title: "Notes", version: "1" },
				components: {
					schemas: {
						Note: {
							type: "object",
							required: ["id", "name", "draft"],
							properties: {
								id: { type: "string", readOnly: true },
								name: { type: "string" },
								draft: { type: "string", writeOnly: true },
							},
						},
					},
				},
				paths: {
					"/notes": {
						post: {
							operationId: "createNote",
							requestBody: { required: true, content },
							responses: { "200": { description: "Saved note", content } },
						},
					},
				},
			}),
		)
		const returned = { id: "note_1", name: "Release checklist" }
		const body = { name: returned.name, draft: "Internal notes" }
		const { mcp, fetched, vaulted } = session({
			tools: [
				toolset({
					operations,
					default_config: { permission_policy: { type: "always_allow" } },
				}),
			],
			answer: () => Response.json(returned),
		})
		const registry = createPiTestRegistry()
		for (const extension of mcp.extensions()) {
			registry.install(extension)
		}
		const results: Array<NestedToolExecutionResult> = []
		registry.install({
			name: "note-probe",
			tools: [
				{
					name: "createNotePair",
					description: "Tries an incomplete note followed by a complete one.",
					parameters: { type: "object" },
					execute: async (_args, api, context) => {
						const tool = "mcp__billing__createNote"
						results.push(
							await api.executeTool(tool, { body: { name: returned.name } }, context, {
								key: "incomplete",
							}),
							await api.executeTool(tool, { body }, context, { key: "complete" }),
						)
						return { output: [{ type: "text", text: "Done." }] }
					},
				},
			],
		})
		let step = 0
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => {
				const reply = makeAssistantReply(model, null, "Done.", 2, 1)
				return step++ > 0
					? reply
					: {
							...reply,
							content: [
								{ type: "toolCall", id: "note_pair", name: "createNotePair", arguments: {} },
							],
							stopReason: "toolUse",
						}
			}),
			1,
			registry,
		)
		try {
			await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Create a note.",
				}),
			)
			expect(results).toMatchObject([
				{ isError: true },
				{ isError: false, structuredOutput: returned },
			])
			expect(fetched.map(({ method, url }) => [method, url])).toEqual([["POST", `${BASE}/notes`]])
			expect(await fetched[0]?.json()).toEqual(body)
			expect(vaulted).toEqual([])
		} finally {
			await backend.close()
		}
	})

	it("calls an operation without a credential straight to the base URL", async () => {
		const { call, fetched, vaulted } = session({})
		const result = await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })
		expect(fetched.map((request) => request.url)).toEqual([`${BASE}/invoices/inv_1`])
		expect(fetched[0]?.redirect).toBe("manual")
		expect(vaulted).toEqual([])
		expect(result).toMatchObject({ isError: false })
	})

	const jsonReport = { type: "application/json", body: '"ready"' }
	const textReport = { type: "text/plain", body: "ready" }
	const vendorReport = { type: "application/vnd.report+json", body: '"ready"' }
	it.each([
		{ name: "JSON", offers: [jsonReport], served: jsonReport, structured: true },
		{ name: "plain text", offers: [textReport], served: textReport, structured: false },
		{ name: "vendor JSON", offers: [vendorReport], served: vendorReport, structured: true },
		{
			name: "JSON before text",
			offers: [textReport, jsonReport],
			served: jsonReport,
			structured: true,
		},
		{
			name: "text before vendor JSON",
			offers: [vendorReport, textReport],
			served: textReport,
			structured: false,
		},
	])("negotiates $name with one imported request", async ({ offers, served, structured }) => {
		const imported = await Effect.runPromise(
			importOpenApi({
				openapi: "3.1.0",
				info: { title: "Reports", version: "1" },
				servers: [{ url: BASE }],
				paths: {
					"/report": {
						get: {
							operationId: "readReport",
							responses: {
								"200": {
									description: "Report status",
									content: Object.fromEntries(
										offers.map(({ type }) => [type, { schema: { type: "string" } }]),
									),
								},
							},
						},
					},
				},
			}),
		)
		const { call, fetched, vaulted } = session({
			tools: [toolset({ operations: imported.operations })],
			answer: (request) => negotiateResponse(request, offers),
		})
		const output = `HTTP 200\ncontent-type: ${served.type}\n\n${served.body}`
		expect(await call("mcp__billing__readReport", {})).toEqual({
			isError: false,
			output: [{ type: "text", text: output }],
			...(imported.operations[0]?.output_schema === undefined
				? {}
				: { structuredOutput: structured ? "ready" : output }),
		})
		expect(fetched.map(({ method, url }) => [method, url])).toEqual([["GET", `${BASE}/report`]])
		expect(vaulted).toEqual([])
	})

	it("sends one idempotency key per tool call, directly and through a vault", async () => {
		const keys = async (credential?: typeof VAULT_CREDENTIAL) => {
			const { registered, fetched, vaulted } = session(
				credential === undefined ? {} : { credential },
			)
			const tool = registered("mcp__billing__getInvoice")
			for (const callId of ["call_1", "call_1", "call_2"]) {
				await tool.execute({ path: { id: "inv_1" } }, { callId } as never, {} as never)
			}
			return credential === undefined
				? fetched.map((request) => request.headers.get("idempotency-key"))
				: vaulted.map(
						(request) => request.headers.find(([name]) => name === "idempotency-key")?.[1] ?? null,
					)
		}
		for (const sent of [await keys(), await keys(VAULT_CREDENTIAL)]) {
			expect(sent).toHaveLength(3)
			expect(sent[0]).toMatch(/^[0-9a-f]{64}$/u)
			expect(sent[1]).toBe(sent[0])
			expect(sent[2]).not.toBe(sent[0])
		}
	})

	it("reruns an interrupted call only to a tool its owner marked idempotent", () => {
		const replayOf = (tools: ReadonlyArray<OpenApiToolset>) =>
			session({ tools }).registered("mcp__billing__getInvoice").replay
		expect(replayOf([toolset()])).toBe("unsafe")
		expect(replayOf([toolset({ default_config: { idempotent: true } })])).toBe("safe")
		expect(replayOf([toolset({ configs: [{ name: "getInvoice", idempotent: true }] })])).toBe(
			"safe",
		)
		expect(
			replayOf([
				toolset({
					default_config: { idempotent: true },
					configs: [{ name: "getInvoice", idempotent: false }],
				}),
			]),
		).toBe("unsafe")
	})

	it("sends a signed caller token only to an API that asks for one, directly and through a vault", async () => {
		const sent = async (callerToken: boolean, credential?: typeof VAULT_CREDENTIAL) => {
			const { registered, fetched, vaulted, signed } = session({
				callerToken,
				...(credential === undefined ? {} : { credential }),
			})
			await registered("mcp__billing__getInvoice").execute(
				{ path: { id: "inv_1" } },
				{ callId: "call_1", taskId: 7 } as never,
				{} as never,
			)
			const header =
				credential === undefined
					? fetched.map((request) => request.headers.get("x-checkfu-caller"))
					: vaulted.map(
							(request) =>
								request.headers.find(([name]) => name === "x-checkfu-caller")?.[1] ?? null,
						)
			return { header, signed }
		}
		for (const credential of [undefined, VAULT_CREDENTIAL]) {
			expect(await sent(true, credential)).toEqual({
				header: ["signed-1"],
				signed: [
					{
						audience: BASE,
						workspace_id: "wksp_1",
						agent_id: "agent_1",
						session_id: "ses_test",
						tool_use_id: "tu_1_7",
						call_id: "call_1",
						// the vaulted tool is set to always allow; the other asks a person first
						approval: credential === undefined ? "approved" : "allowed",
						actor: "alice",
					},
				],
			})
			expect(await sent(false, credential)).toEqual({ header: [null], signed: [] })
		}
	})

	it("negotiates a text reply for a supplied operation without response metadata", async () => {
		const type = "text/plain; charset=utf-8"
		const { call, fetched } = session({
			answer: (request) => negotiateResponse(request, [{ ...textReport, type }]),
		})
		expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toEqual({
			isError: false,
			output: [{ type: "text", text: `HTTP 200\ncontent-type: ${type}\n\nready` }],
		})
		expect(fetched).toHaveLength(1)
	})

	it("returns an upstream 406 for application/octet-stream without repeating the POST", async () => {
		const invoice = toolset().operations[0]!
		const { call, fetched } = session({
			tools: [toolset({ operations: [{ ...invoice, method: "post" }] })],
			answer: (request) =>
				negotiateResponse(request, [
					{ type: "application/octet-stream", body: new Uint8Array([255, 0]) },
				]),
		})
		expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toMatchObject({
			isError: true,
			output: [{ type: "text", text: expect.stringContaining("HTTP 406") }],
		})
		expect(fetched.map(({ method }) => method)).toEqual(["POST"])
	})

	it.each([
		{ method: "head" as const, status: 200 },
		{ method: "get" as const, status: 304 },
	])(
		"reports HTTP $status for a $method with only a representation length",
		async ({ method, status }) => {
			const invoice = toolset().operations[0]!
			const { call, fetched } = session({
				tools: [toolset({ operations: [{ ...invoice, method }] })],
				answer: () =>
					new Response(null, {
						status,
						headers: {
							"content-length": String(MAX_API_RESPONSE_BYTES + 1),
							"content-type": "application/json",
						},
					}),
			})
			expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toMatchObject({
				isError: false,
				output: [{ type: "text", text: `HTTP ${status}\ncontent-type: application/json` }],
			})
			expect(fetched[0]?.method).toBe(method.toUpperCase())
		},
	)

	it.each([false, true])(
		"limits a GET response with an advertised length: %s",
		async (advertised) => {
			const { call } = session({
				answer: () =>
					new Response(new Uint8Array(MAX_API_RESPONSE_BYTES + 1), {
						headers: advertised ? { "content-length": String(MAX_API_RESPONSE_BYTES + 1) } : {},
					}),
			})
			expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toMatchObject({
				isError: true,
				output: [
					{
						type: "text",
						text: expect.stringContaining(`more than ${MAX_API_RESPONSE_BYTES} bytes`),
					},
				],
			})
		},
	)

	it("keeps uncertain write guidance for an oversized POST declaration", async () => {
		const invoice = toolset().operations[0]!
		const { call } = session({
			tools: [toolset({ operations: [{ ...invoice, method: "post" }] })],
			answer: () =>
				new Response(null, {
					status: 304,
					headers: { "content-length": String(MAX_API_RESPONSE_BYTES + 1) },
				}),
		})
		expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toMatchObject({
			isError: true,
			output: [
				{ type: "text", text: expect.stringContaining("The operation may have taken effect.") },
			],
		})
	})

	it.each([
		{ type: 'text/plain; note="a;b"; CHARSET="windows-1252"', chunks: [[0x80]], text: "€" },
		{ type: "text/plain", chunks: [[0xe2], [0x82], [0xac]], text: "€" },
		{ type: "text/plain; charset=unknown", chunks: [[0xe2, 0x82, 0xac]], text: "€" },
		{
			type: "application/json; charset=windows-1252",
			chunks: [[0x22, 0xe2, 0x82, 0xac, 0x22]],
			text: '"€"',
		},
	])("decodes the HTTP body for $type", async ({ type, chunks, text }) => {
		const { call } = session({
			answer: () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							for (const chunk of chunks) {
								controller.enqueue(new Uint8Array(chunk))
							}
							controller.close()
						},
					}),
					{ headers: { "content-type": type } },
				),
		})
		expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toEqual({
			isError: false,
			output: [{ type: "text", text: `HTTP 200\ncontent-type: ${type}\n\n${text}` }],
		})
	})

	it("asks the person to connect before sending anything when the turn names a service to connect", async () => {
		const ask =
			'Call request_connection with service "billing-service" and give them the link it returns. Their next message can use the account.'
		const args = { path: { id: "inv_1" } }
		const unconnected = session({ connect: "billing-service" })
		expect(await unconnected.call("mcp__billing__getInvoice", args)).toEqual({
			isError: true,
			output: [
				{
					type: "text",
					text: expect.stringContaining(
						`The person in this conversation has not connected a billing-service account. ${ask}`,
					),
				},
			],
		})
		expect([unconnected.fetched, unconnected.vaulted]).toEqual([[], []])

		const refused = "This connection needs authorization."
		const ended = session({
			connect: "billing-service",
			credential: VAULT_CREDENTIAL,
			reconnect: refused,
		})
		expect(await ended.call("mcp__billing__getInvoice", args)).toEqual({
			isError: true,
			output: [
				{
					type: "text",
					text: expect.stringContaining(
						`${refused} The billing-service account connected for the person in this conversation no longer works. ${ask}`,
					),
				},
			],
		})

		const quiet = [
			session({ answer: () => new Response("no", { status: 401 }) }),
			session({ connect: "billing-service", credential: VAULT_CREDENTIAL }),
			session({ credential: VAULT_CREDENTIAL, reconnect: refused }),
		]
		const results = await Promise.all(
			quiet.map(({ call }) => call("mcp__billing__getInvoice", args)),
		)
		expect(JSON.stringify(results)).not.toContain("request_connection")
		expect(results[1]).toMatchObject({ isError: false })
	})

	it("sends a call through the vault when the session bound a credential", async () => {
		const { call, fetched, vaulted } = session({
			credential: VAULT_CREDENTIAL,
		})
		expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toEqual({
			isError: false,
			output: [{ type: "text", text: "HTTP 200\n\nfrom the vault" }],
		})
		expect(fetched).toEqual([])
		expect(vaulted.map((request) => request.url)).toEqual([`${BASE}/invoices/inv_1`])
	})

	it("records nothing that holds a credential sent as a query parameter", async () => {
		const sent: Array<string> = []
		const { registered, fetched, vaulted, kv } = session({
			credential: VAULT_CREDENTIAL,
			send: { type: "query", name: "api_key" },
			answer: (request) => {
				sent.push(request.url)
				return Response.json(
					{ requested: request.url, key: new URL(request.url).searchParams.get("api_key") },
					{ headers: { "x-request-url": request.url } },
				)
			},
		})
		const result = await registered("mcp__billing__getInvoice").execute(
			{ path: { id: "inv_1" } },
			{} as never,
			{} as never,
		)
		expect(sent).toEqual([`${BASE}/invoices/inv_1?api_key=${VAULT_TOKEN}`])
		expect(result.isError).toBe(false)
		const recorded = JSON.stringify([result, vaulted, [...kv.entries()]])
		expect(recorded).toContain("/invoices/inv_1")
		expect(recorded).not.toContain(VAULT_TOKEN)
		expect(fetched).toEqual([])
	})

	it("qualifies the response against its schema after the vault redacts it", async () => {
		const invoice = toolset().operations[0]!
		const { call, fetched, vaulted } = session({
			credential: VAULT_CREDENTIAL,
			tools: [
				toolset({
					operations: [
						{
							...invoice,
							output_schema: {
								type: "object",
								properties: { token: { type: "string", pattern: "^fixture-vault-" } },
								required: ["token"],
							},
						},
					],
				}),
			],
			answer: (request) => {
				expect(request.headers.get("authorization")).toBe(`Bearer ${VAULT_TOKEN}`)
				return Response.json({ token: VAULT_TOKEN })
			},
		})
		const text = 'HTTP 200\ncontent-type: application/json\n\n{"token":"[redacted]"}'
		expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toEqual({
			isError: false,
			output: [{ type: "text", text }],
			structuredOutput: text,
		})
		expect(fetched).toEqual([])
		expect(vaulted.map((request) => request.url)).toEqual([`${BASE}/invoices/inv_1`])
	})

	it.each([
		{ status: 200, media: "application/json", text: '{"id":"r1"}', value: { id: "r1" } },
		{
			status: 200,
			media: 'Application/Vnd.Report+JSON; profile="draft,review"; charset=utf-8',
			text: '{"id":7}',
			value: { id: 7 },
		},
		{ status: 202, media: "text/plain", text: "42" },
		{ status: 200, media: "application/json", text: "42" },
		{ status: 200, media: "application/json", text: '{"id":false}' },
		{ status: 200, media: "text/plain", text: '{"id":"r1"}' },
		{ status: 202, media: "text/plain", text: "Queued." },
		{ status: 200, media: null, text: '{"id":"r1"}' },
		{ status: 200, media: "not a media type", text: '{"id":"r1"}' },
		{ status: 200, media: "application/json; charset=utf-8, text/plain", text: '{"id":"r1"}' },
		{ status: 200, media: "application/*+json", text: '{"id":"r1"}' },
		{ status: 204, media: "application/json", text: null },
		{ status: 400, media: "application/json", text: '{"id":"r1"}' },
	])(
		"qualifies structured output for $status $media $text",
		async ({ status, media, text, value }) => {
			const imported = await Effect.runPromise(
				importOpenApi({
					openapi: "3.1.0",
					info: { title: "Reports", version: "1" },
					servers: [{ url: BASE }],
					components: {
						schemas: {
							Report: {
								type: "object",
								properties: { id: { anyOf: [{ type: "string" }, { type: "integer" }] } },
								required: ["id"],
							},
						},
					},
					paths: {
						"/report": {
							post: {
								operationId: "readReport",
								responses: {
									"200": {
										description: "Report",
										content: {
											"application/json": { schema: { $ref: "#/components/schemas/Report" } },
										},
									},
									"202": {
										description: "Queued",
										content: { "text/plain": { schema: { type: "string" } } },
									},
								},
							},
						},
					},
				}),
			)
			const { call, registered, fetched } = session({
				tools: [toolset({ operations: imported.operations })],
				answer: () =>
					new Response(text === null ? null : new TextEncoder().encode(text), {
						status,
						headers: media === null ? {} : { "content-type": media },
					}),
			})
			const name = "mcp__billing__readReport"
			const schema = registered(name).structuredOutputSchema
			expect(schema).toMatchObject({
				anyOf: [{ $ref: "#/$defs/Report" }, { type: "string" }],
			})
			const result = await call(name, {})
			const head = media === null ? `HTTP ${status}` : `HTTP ${status}\ncontent-type: ${media}`
			const output = text === null ? head : `${head}\n\n${text}`
			expect(result).toEqual({
				isError: status >= 400,
				output: [{ type: "text", text: output }],
				...(status >= 400 ? {} : { structuredOutput: value === undefined ? output : value }),
			})
			const validate = compile(schema!, { formats })
			expect(validate.check({ id: "reference-resolution" })).toBe(true)
			expect(validate.check({ id: false })).toBe(false)
			expect(fetched.map(({ method, url }) => [method, url])).toEqual([["POST", `${BASE}/report`]])
		},
	)

	describe.each(["direct", "vault"] as const)("UTF-8 responses via %s", (route) => {
		it.each([
			{ name: "literal replacement character", chunks: ['"A�B"'], display: '"A�B"', value: "A�B" },
			{
				name: "valid split sequence",
				chunks: ['"A', [0xc3], [0xa9], 'B"'],
				display: '"AéB"',
				value: "AéB",
			},
			{ name: "invalid split sequence", chunks: ['"A', [0xe2], [0x82], 'B"'], display: '"A�B"' },
			{ name: "incomplete sequence at EOF", chunks: ['"A"', [0xe2], [0x82]], display: '"A"�' },
		])("preserves the text of $name", async ({ chunks, display, value }) => {
			const invoice = toolset().operations[0]!
			const { call, fetched, vaulted } = session({
				...(route === "vault" ? { credential: VAULT_CREDENTIAL } : {}),
				tools: [toolset({ operations: [{ ...invoice, output_schema: { type: "string" } }] })],
				answer: (request) => {
					expect(request.headers.get("authorization")).toBe(
						route === "vault" ? `Bearer ${VAULT_TOKEN}` : null,
					)
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								for (const chunk of chunks) {
									controller.enqueue(
										typeof chunk === "string"
											? new TextEncoder().encode(chunk)
											: Uint8Array.from(chunk),
									)
								}
								controller.close()
							},
						}),
						{ headers: { "content-type": "application/json" } },
					)
				},
			})
			const output = `HTTP 200\ncontent-type: application/json\n\n${display}`
			expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toEqual({
				isError: false,
				output: [{ type: "text", text: output }],
				structuredOutput: value === undefined ? output : value,
			})
			expect([fetched.length, vaulted.length]).toEqual(route === "vault" ? [0, 1] : [1, 0])
		})
	})

	it("keeps a successful POST as text when a nested call receives no typed value", async () => {
		const invoice = toolset().operations[0]!
		const { mcp, fetched } = session({
			tools: [
				toolset({
					operations: [{ ...invoice, method: "post", output_schema: { type: "object" } }],
					default_config: { permission_policy: { type: "always_allow" } },
				}),
			],
			answer: () =>
				new Response("Queued.", { status: 202, headers: { "content-type": "text/plain" } }),
		})
		const registry = createPiTestRegistry()
		for (const extension of mcp.extensions()) {
			registry.install(extension)
		}
		const nested: Array<NestedToolExecutionResult> = []
		registry.install({
			name: "report-probe",
			tools: [
				{
					name: "startReport",
					description: "Calls the report tool.",
					parameters: { type: "object" },
					execute: async (_args, api, context) => {
						nested.push(
							await api.executeTool(
								"mcp__billing__getInvoice",
								{ path: { id: "inv_1" } },
								context,
								{
									key: "report",
								},
							),
						)
						return { output: [{ type: "text", text: "Done." }] }
					},
				},
			],
		})
		let step = 0
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => {
				const reply = makeAssistantReply(model, null, "Done.", 2, 1)
				return step++ > 0
					? reply
					: {
							...reply,
							content: [{ type: "toolCall", id: "report_1", name: "startReport", arguments: {} }],
							stopReason: "toolUse",
						}
			}),
			1,
			registry,
		)
		try {
			await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Start a report.",
				}),
			)
			expect(fetched.map(({ method }) => method)).toEqual(["POST"])
			expect(nested).toHaveLength(1)
			expect(nested[0]).toMatchObject({
				isError: false,
				diagnostics: [],
				structuredOutput: "HTTP 202\ncontent-type: text/plain\n\nQueued.",
			})
		} finally {
			await backend.close()
		}
	})

	it("lets a script read the text fallback and the exact typed JSON values", async () => {
		const invoice = toolset().operations[0]!
		const { mcp, fetched } = session({
			tools: [
				toolset({
					operations: [
						{ ...invoice, method: "post", output_schema: { type: ["boolean", "null"] } },
					],
					default_config: { permission_policy: { type: "always_allow" } },
				}),
			],
			answer: (request) => {
				const id = new URL(request.url).pathname.split("/").at(-1)
				if (id === "queued") {
					return new Response("Queued.", { status: 202 })
				}
				return Response.json(id === "false" ? false : null)
			},
		})
		const registry = createPiTestRegistry()
		const createSurface = await loadToolSurface()
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() })
		for (const extension of createSurface(sandbox, mcp.extensions())) {
			registry.install(extension)
		}
		registry.install({
			name: "strict-result",
			tools: [
				{
					name: "strictFailure",
					description: "Reports a failure without a typed value.",
					parameters: { type: "object" },
					structuredOutputSchema: { type: "object" },
					execute: async () => ({
						isError: true,
						output: [{ type: "text", text: "Strict tool failed." }],
						textOutput: "Injected value.",
					}),
				},
			],
		})
		const results: Array<ToolResultMessage> = []
		let started = false
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const reply = makeAssistantReply(model, null, "Done.", 2, 1)
				if (started) {
					const last = context.messages.findLast((message) => message.role === "toolResult")
					if (last !== undefined) {
						results.push(last)
					}
					return reply
				}
				started = true
				return {
					...reply,
					content: [
						{
							type: "toolCall",
							id: "script_1",
							name: "codemode",
							arguments: {
								code: `
									const call = (id) => tools.mcp__billing__getInvoice({ path: { id } })
									const declaration = await describeTool("mcp__billing__getInvoice")
									let strictFailure = false
									try {
										await tools.strictFailure({})
									} catch (error) {
										strictFailure = String(error).includes("Strict tool failed.")
									}
									return {
										declaresText: JSON.stringify(declaration).includes("| string"),
										strictFailure,
										queued: await call("queued"),
										explicitFalse: await call("false"),
										explicitNull: await call("null"),
									}
								`,
							},
						},
					],
					stopReason: "toolUse",
				}
			}),
			1,
			registry,
			undefined,
			{ env: scriptOutputEnv(SCRIPT_OUTPUT, async () => undefined) },
		)
		try {
			await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Start a report and check its status.",
				}),
			)
			expect(
				fetched.map(({ method, url }) => [method, new URL(url).pathname.split("/").at(-1)]),
			).toEqual([
				["POST", "queued"],
				["POST", "false"],
				["POST", "null"],
			])
			const result = results.at(-1)
			expect(result).toMatchObject({ isError: false })
			const output = result?.content.at(-1)
			expect(output?.type).toBe("text")
			if (output?.type === "text") {
				expect(JSON.parse(output.text)).toEqual({
					declaresText: true,
					strictFailure: true,
					queued: "HTTP 202\ncontent-type: text/plain;charset=UTF-8\n\nQueued.",
					explicitFalse: false,
					explicitNull: null,
				})
			}
		} finally {
			await backend.close()
		}
	})

	it.each([
		{ schema: { type: "object" }, value: { id: "inv_1" } },
		{ schema: { type: "array", items: { type: "string" } }, value: ["inv_1"] },
		{ schema: { type: "number" }, value: 0 },
		{ schema: { type: "boolean" }, value: false },
		{ schema: { type: "null" }, value: null },
		{ schema: { type: "string" }, value: "paid" },
		{ schema: { type: "string" }, value: "" },
	])("returns the declared structured $schema.type result", async ({ schema, value }) => {
		const invoice = toolset().operations[0]!
		const { call } = session({
			tools: [toolset({ operations: [{ ...invoice, output_schema: schema }] })],
			answer: () => Response.json(value),
		})
		expect(await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })).toMatchObject({
			isError: false,
			output: [
				{
					type: "text",
					text: `HTTP 200\ncontent-type: application/json\n\n${JSON.stringify(value)}`,
				},
			],
			structuredOutput: value,
		})
	})

	it.each([
		{ status: 200, payload: "", declared: true },
		{ status: 200, payload: "[", declared: true },
		{ status: 200, payload: "false", declared: false },
		{ status: 400, payload: "false", declared: true },
	])(
		"returns declared successful replies as text when JSON is invalid ($status $payload $declared)",
		async ({ status, payload, declared }) => {
			const invoice = toolset().operations[0]!
			const { call } = session({
				tools: [
					toolset({
						operations: [
							{ ...invoice, ...(declared ? { output_schema: { type: "boolean" } } : {}) },
						],
					}),
				],
				answer: () =>
					new Response(payload, { status, headers: { "content-type": "application/json" } }),
			})
			const result = await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })
			if (declared && status === 200) {
				expect(result.structuredOutput).toBe(
					`HTTP ${status}\ncontent-type: application/json${payload === "" ? "" : `\n\n${payload}`}`,
				)
			} else {
				expect(result).not.toHaveProperty("structuredOutput")
			}
		},
	)

	it("reports an unreadable response when the connection closes mid-body", async () => {
		const { call } = session({
			answer: () =>
				new Response(
					new ReadableStream({
						start: (controller) => {
							controller.enqueue(new TextEncoder().encode("{"))
							controller.error(new Error("reset"))
						},
					}),
				),
		})
		const result = await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })
		expect(result).toMatchObject({
			isError: true,
			output: [{ type: "text", text: "The API response could not be read." }],
		})
	})

	it("refuses arguments that would leave the operation's path", async () => {
		const { call, fetched } = session({})
		const result = await call("mcp__billing__getInvoice", { path: { id: "../admin" } })
		expect(result).toMatchObject({ isError: true })
		expect(fetched).toEqual([])
	})

	it.each(["stored", "imported"] as const)(
		"requires a representable query collection before dispatching a %s operation",
		async (source) => {
			const array = { type: "array", items: { type: "string" } }
			const required = {
				name: "requiredTags",
				description: "",
				path: "/required",
				method: "get",
				parameters: [{ in: "query", name: "tags", required: true, style: "form", explode: true }],
				input_schema: {
					type: "object",
					required: ["query"],
					properties: {
						query: { type: "object", required: ["tags"], properties: { tags: array } },
					},
				},
			} as const
			const optional = {
				...required,
				name: "optionalTags",
				path: "/optional",
				parameters: [{ in: "query", name: "tags", required: false, style: "form", explode: true }],
				input_schema: {
					type: "object",
					properties: { query: { type: "object", properties: { tags: array } } },
				},
			} as const
			const declaration = (operationId: string, required: boolean) => ({
				get: {
					operationId,
					parameters: [{ in: "query", name: "tags", required, schema: array }],
					responses: { "200": { description: "ok" } },
				},
			})
			const operations =
				source === "stored"
					? [required, optional]
					: (
							await Effect.runPromise(
								importOpenApi({
									openapi: "3.1.0",
									info: { title: "Query fixture", version: "1" },
									paths: {
										"/required": declaration("requiredTags", true),
										"/optional": declaration("optionalTags", false),
									},
								}),
							)
						).operations

			for (const rejectsMissing of [false, true]) {
				const { call, fetched, vaulted } = session({
					tools: [toolset({ operations })],
					answer(request) {
						const tags = new URL(request.url).searchParams.getAll("tags")
						return tags.length === 0 && rejectsMissing
							? Response.json({ error: "Missing tags" }, { status: 400 })
							: Response.json({ tags })
					},
				})
				expect(await call("mcp__billing__requiredTags", { query: { tags: [] } })).toMatchObject({
					isError: true,
					output: [
						{
							type: "text",
							text: 'The required query parameter "tags" needs at least one item or property with its declared serialization.',
						},
					],
				})
				expect(fetched).toEqual([])
				expect(vaulted).toEqual([])
				expect(await call("mcp__billing__optionalTags", {})).toMatchObject({
					isError: rejectsMissing,
				})
				expect(
					await call("mcp__billing__requiredTags", { query: { tags: ["one"] } }),
				).toMatchObject({
					isError: false,
				})
				expect(fetched.map(({ url }) => Array.from(new URL(url).searchParams))).toEqual([
					[],
					[["tags", "one"]],
				])
			}
		},
	)

	it.each([false, true])(
		"reports overlapping imported query names without dispatching (Vault: %s)",
		async (withVault) => {
			const string = { type: "string" }
			const { operations } = await Effect.runPromise(
				importOpenApi({
					openapi: "3.1.0",
					info: { title: "Query fixture", version: "1" },
					paths: {
						"/search": {
							get: {
								operationId: "search",
								parameters: [
									{
										in: "query",
										name: "filter",
										schema: { type: "object", additionalProperties: string },
									},
									{ in: "query", name: "page", schema: string },
									{ in: "query", name: "tags", schema: { type: "array", items: string } },
								],
								responses: { "200": { description: "ok" } },
							},
						},
					},
				}),
			)
			expect(operations).toHaveLength(1)
			const received: Array<Request> = []
			const { call, fetched, vaulted } = session({
				tools: [toolset({ operations })],
				...(withVault ? { credential: VAULT_CREDENTIAL } : {}),
				answer: (request) => {
					received.push(request)
					return Response.json({ found: true })
				},
			})
			for (const query of [
				{ filter: { page: "next" } },
				{ filter: { page: "next" }, page: "first" },
			]) {
				expect(await call("mcp__billing__search", { query })).toMatchObject({
					isError: true,
					output: [
						{
							type: "text",
							text: 'The query parameter "filter" uses the field "page" assigned to "page".',
						},
					],
				})
			}
			expect(fetched).toEqual([])
			expect(vaulted).toEqual([])
			expect(received).toEqual([])
			expect(
				await call("mcp__billing__search", {
					query: { filter: { region: "west & north" }, page: "first", tags: ["a", "b"] },
				}),
			).toMatchObject({ isError: false })
			expect(fetched).toHaveLength(withVault ? 0 : 1)
			expect(vaulted).toHaveLength(withVault ? 1 : 0)
			expect(received.map(({ url }) => new URL(url).search)).toEqual([
				"?region=west%20%26%20north&page=first&tags=a&tags=b",
			])
			expect(received[0]?.headers.get("authorization")).toBe(
				withVault ? `Bearer ${VAULT_TOKEN}` : null,
			)
		},
	)

	it("refuses a call the environment's network rules do not allow", async () => {
		const { call, fetched } = session({ hosts: ["other.example.com"] })
		const result = await call("mcp__billing__getInvoice", { path: { id: "inv_1" } })
		expect(result).toMatchObject({ isError: true })
		expect(fetched).toEqual([])
	})

	it("asks before an operation runs unless the toolset allows it", () => {
		const asking = session({})
		asking.mcp.extensions()
		expect(gateDecision({ name: "mcp__billing__getInvoice" }, asking.mcp.toolOf)).toEqual({
			kind: "ask",
			server: "billing",
			tool: "getInvoice",
			permissionSource: "default",
			inputSchema: toolset().operations[0]!.input_schema,
		})
		const allowing = session({
			tools: [toolset({ default_config: { permission_policy: { type: "always_allow" } } })],
		})
		allowing.mcp.extensions()
		expect(gateDecision({ name: "mcp__billing__getInvoice" }, allowing.mcp.toolOf)).toEqual({
			kind: "run",
		})
	})

	it("runs a read without asking by default and asks before everything else", () => {
		const [base] = toolset().operations
		const labelled = (name: string, effect?: "read" | "write" | "destructive") => ({
			...base!,
			name,
			...(effect === undefined ? {} : { effect }),
		})
		const operations = [
			labelled("getInvoice", "read"),
			labelled("startExport", "write"),
			labelled("purgeInvoices", "destructive"),
			labelled("unlabelled"),
		]
		const decision = (tools: OpenApiToolset, name: string) => {
			const current = session({ tools: [tools] })
			current.mcp.extensions()
			return gateDecision({ name: `mcp__billing__${name}` }, current.mcp.toolOf)
		}
		expect(decision(toolset({ operations }), "getInvoice")).toEqual({ kind: "run" })
		for (const name of ["startExport", "purgeInvoices", "unlabelled"]) {
			expect(decision(toolset({ operations }), name), name).toMatchObject({
				kind: "ask",
				permissionSource: "default",
			})
		}
		const asking = { permission_policy: { type: "always_ask" } } as const
		expect(decision(toolset({ operations, default_config: asking }), "getInvoice")).toMatchObject({
			kind: "ask",
		})
		expect(
			decision(toolset({ operations, configs: [{ name: "getInvoice", ...asking }] }), "getInvoice"),
		).toMatchObject({ kind: "ask", permissionSource: "configured" })
		const readOnly = { permission_policy: { type: "allow_read_only" } } as const
		expect(
			decision(toolset({ operations, default_config: readOnly }), "startExport"),
		).toMatchObject({ kind: "ask", permissionSource: "method" })
		expect(decision(toolset({ operations, default_config: readOnly }), "unlabelled")).toEqual({
			kind: "run",
		})
	})

	it("runs a GET operation and asks before a POST one under allow_read_only", () => {
		const post = {
			...toolset().operations[0]!,
			name: "voidInvoice",
			description: "Void one invoice.",
			method: "post",
		} as const
		const readOnly = session({
			tools: [
				toolset({
					operations: [...toolset().operations, post],
					default_config: { permission_policy: { type: "allow_read_only" } },
				}),
			],
		})
		readOnly.mcp.extensions()
		expect(gateDecision({ name: "mcp__billing__getInvoice" }, readOnly.mcp.toolOf)).toEqual({
			kind: "run",
		})
		expect(gateDecision({ name: "mcp__billing__voidInvoice" }, readOnly.mcp.toolOf)).toEqual({
			kind: "ask",
			server: "billing",
			tool: "voidInvoice",
			permissionSource: "method",
			inputSchema: post.input_schema,
		})
	})

	it("omits disabled operations and applies permission separately to a named override", () => {
		const defaults = { enabled: false, permission_policy: { type: "always_allow" } } as const
		const operation = "mcp__billing__getInvoice"
		const disabled = session({ tools: [toolset({ default_config: defaults })] })
		expect(
			disabled.mcp.extensions().flatMap(({ tools }) => tools?.map(({ name }) => name) ?? []),
		).toEqual([])
		expect(disabled.mcp.toolOf(operation)).toBeUndefined()

		const enabled = session({
			tools: [
				toolset({
					default_config: defaults,
					configs: [{ name: "getInvoice", enabled: true }],
				}),
			],
		})
		expect(
			enabled.mcp
				.extensions()
				.flatMap((extension) => extension.tools?.map((tool) => tool.name) ?? []),
		).toEqual([operation])
		expect(gateDecision({ name: operation }, enabled.mcp.toolOf)).toEqual({ kind: "run" })
	})
})

describe("binding a credential to an OpenAPI toolset", () => {
	const apis = [{ type: "url" as const, name: "billing", url: BASE }]
	const pair = (match: "exact" | "prefix", targets: ReadonlyArray<string>) => ({
		mcp_server_name: "billing",
		credential_id: "vcrd_1",
		vault_id: "vlt_1",
		match,
		targets,
	})

	it("takes a prefix-scope credential that covers the base URL", () => {
		const resolved = resolveMcpServerCredentials({
			servers: [],
			apis,
			explicit: [pair("prefix", ["https://api.example.com/"])],
			vaults: [],
		})
		expect(Result.getOrThrow(resolved)).toEqual([
			{ mcp_server_name: "billing", credential_id: "vcrd_1", vault_id: "vlt_1" },
		])
	})

	it("refuses an exact-scope credential, and one that does not cover the base URL", () => {
		for (const explicit of [
			pair("exact", [BASE]),
			pair("prefix", ["https://other.example.com/"]),
		]) {
			const resolved = resolveMcpServerCredentials({
				servers: [],
				apis,
				explicit: [explicit],
				vaults: [],
			})
			expect(Result.isFailure(resolved) && resolved.failure.kind).toBe("invalid_credential")
		}
	})
})
