import { parse } from "@cloudflare/forge"
import type { Json } from "@cloudflare/forge"
import { describe, expect, it } from "@effect/vitest"
import { generateMcpFiles, projectMcpTools } from "../src/McpTransformer.ts"
import { exportDeterministicOpenApiJson } from "../src/OpenApiExport.ts"

type Operation = Record<string, Json>

const emptyOpenApi = JSON.stringify({
	openapi: "3.1.0",
	info: { title: "Checkfu", version: "1.0.0" },
	paths: {},
	components: { schemas: {} },
})

const withOperation = (
	path: string,
	method: string,
	operation: Operation,
	document = emptyOpenApi,
): string => {
	const spec = JSON.parse(document) as {
		paths: Record<string, Record<string, Json>>
	}
	spec.paths[path] = { ...spec.paths[path], [method]: operation }
	return JSON.stringify(spec)
}

const searchAgents = {
	operationId: "agents.search",
	summary: "Search agents",
	description: "Search agents",
	"x-forge-group-name": "agents",
	"x-forge-method-name": "search",
	parameters: [
		{
			name: "limit",
			in: "query",
			required: false,
			description: "Page size",
			schema: { type: "integer" },
		},
	],
	responses: {
		"200": {
			description: "Success",
			content: { "application/json": { schema: { type: "object" } } },
		},
	},
} satisfies Operation

const project = (openApiJson: string) => {
	const forge = parse(openApiJson)
	return projectMcpTools(forge, openApiJson)
}

describe("MCP tool projection", () => {
	it("projects every exposed operation of the Checkfu API into the established tool shape", () => {
		const tools = project(exportDeterministicOpenApiJson())
		const byName = new Map(tools.map((tool) => [tool.name, tool]))

		expect(tools.map((tool) => tool.name)).toEqual([...byName.keys()].toSorted())
		expect(tools.some((tool) => tool.path.endsWith("/events/stream"))).toBe(false)
		expect(tools.some((tool) => tool.path === "/health")).toBe(false)
		expect(tools.filter((tool) => tool.path.startsWith("/v1/inbound_bindings"))).toMatchObject([
			{
				name: "inbound_bindings_createMcpEventSubscription",
				method: "POST",
				readOnly: false,
				destructive: false,
			},
			{ name: "inbound_bindings_discoverMcpEvents", method: "POST", readOnly: true },
			{ name: "inbound_bindings_getBinding", method: "GET", readOnly: true },
			{ name: "inbound_bindings_getMcpEventSubscription", method: "GET", readOnly: true },
			{ name: "inbound_bindings_listBindings", method: "GET", readOnly: true },
			{ name: "inbound_bindings_listMcpEventProfiles", method: "GET", readOnly: true },
			{ name: "inbound_bindings_listMcpEventSubscriptions", method: "GET", readOnly: true },
			{
				name: "inbound_bindings_revokeMcpEventSubscription",
				method: "DELETE",
				readOnly: false,
				destructive: true,
			},
		])

		expect(byName.get("agents_createAgent")).toMatchObject({
			method: "POST",
			path: "/v1/agents",
			readOnly: false,
			destructive: false,
			inputSchema: { required: ["body"], additionalProperties: false },
		})
		expect(Object.keys(byName.get("agents_createAgent")?.inputSchema["properties"] ?? {})).toEqual([
			"body",
			"idempotency_key",
		])
		const listEvents = byName.get("sessions_listEvents")
		expect(listEvents).toMatchObject({
			method: "GET",
			path: "/v1/sessions/{session_id}/events",
			readOnly: true,
			inputSchema: {
				properties: {
					path: {
						properties: {
							session_id: {
								pattern: String.raw`^(?:[^/\\.][^/\\]*|\.[^/\\.][^/\\]*|\.\.[^/\\]+)$`,
							},
						},
						required: ["session_id"],
						additionalProperties: false,
					},
					query: { required: [], additionalProperties: false },
				},
				required: ["path"],
			},
		})
		expect(Object.keys(listEvents?.inputSchema["properties"] ?? {})).toEqual(["path", "query"])
		expect(byName.get("agents_createAgent")?.inputSchema).toMatchObject({
			properties: {
				idempotency_key: {
					type: "string",
					pattern: String.raw`^[!-~](?:[\t -~]*[!-~])?$`,
					minLength: 1,
					maxLength: 128,
				},
			},
		})

		expect(
			tools.filter((tool) => tool.idempotent && !tool.readOnly).map((tool) => tool.name),
		).toEqual([
			"agents_archiveAgent",
			"artifacts_deleteArtifact",
			"artifacts_deleteDocument",
			"artifacts_putDocument",
			"automationRuns_deleteDelivery",
			"automations_archiveAutomation",
			"automations_clearDecisionLabels",
			"automations_updateSample",
			"environments_archiveEnvironment",
			"environments_deleteEnvironment",
			"environments_deleteRunnerKey",
			"files_deleteFile",
			"inbound_bindings_revokeMcpEventSubscription",
			"memoryStores_archiveMemoryStore",
			"memoryStores_deleteMemoryStore",
			"providerCredentials_deleteProviderCredential",
			"sessions_archiveSession",
			"sessions_deleteSession",
			"vaults_archiveCredential",
			"vaults_archiveVault",
			"vaults_deleteCredential",
			"vaults_deleteVault",
			"webhooks_deleteWebhook",
			"webhooks_pauseWebhook",
			"webhooks_resumeWebhook",
			"workspaces_archiveWorkspace",
			"workspaces_deleteWorkspace",
			"workspaces_restoreWorkspace",
		])
		expect(
			tools.filter((tool) => tool.readOnly && !tool.idempotent).map(({ name }) => name),
		).toEqual([
			"automations_testAutomation",
			"automations_testTools",
			"inbound_bindings_discoverMcpEvents",
		])

		expect(
			tools.filter((tool) => !tool.readOnly && !tool.destructive).map((tool) => tool.name),
		).toEqual([
			"agents_createAgent",
			"artifacts_addDocument",
			"artifacts_createArtifact",
			"artifacts_createArtifactLink",
			"artifacts_createArtifactVersion",
			"automations_createAutomation",
			"automations_restoreDraft",
			"automations_saveDraft",
			"environments_createEnvironment",
			"inbound_bindings_createMcpEventSubscription",
			"memoryStores_createMemory",
			"memoryStores_createMemoryStore",
			"sessions_addResource",
			"sessions_createRun",
			"sessions_createSession",
			"sessions_createToken",
			"sessions_forkSession",
			"vaults_createVault",
			"webhooks_createWebhook",
			"workspaces_createWorkspace",
		])
		expect(tools.filter((tool) => tool.readOnly && tool.destructive)).toEqual([])
	})

	it("refuses an operation that has not decided its MCP exposure", () => {
		expect(() => project(withOperation("/v1/agents", "get", searchAgents))).toThrow(
			/GET \/v1\/agents: declare "x-checkfu-mcp"/,
		)
	})

	it("exposes a named operation and leaves out one that opts out", () => {
		const exposed = project(
			withOperation("/v1/agents", "get", {
				...searchAgents,
				"x-checkfu-mcp": { name: "agents_searchAgents" },
			}),
		).find((tool) => tool.name === "agents_searchAgents")
		expect(exposed).toMatchObject({
			readOnly: true,
			inputSchema: {
				properties: {
					query: { properties: { limit: { type: "integer", description: "Page size" } } },
				},
				required: [],
			},
		})

		const hidden = project(
			withOperation("/v1/agents", "get", { ...searchAgents, "x-checkfu-mcp": false }),
		)
		expect(hidden.some((tool) => tool.path === "/v1/agents" && tool.method === "GET")).toBe(false)
	})

	it("refuses duplicate names, invalid names, and success responses that are not a JSON object", () => {
		expect(() =>
			project(
				withOperation(
					"/v1/agents",
					"get",
					{
						...searchAgents,
						"x-checkfu-mcp": { name: "agents_getAgent" },
					},
					exportDeterministicOpenApiJson(),
				),
			),
		).toThrow(/Duplicate MCP tool name "agents_getAgent"/)

		expect(() =>
			project(
				withOperation("/v1/agents", "get", {
					...searchAgents,
					"x-checkfu-mcp": { name: "agents.list" },
				}),
			),
		).toThrow(/is not valid/)

		expect(() =>
			project(
				withOperation("/v1/agents", "get", {
					...searchAgents,
					"x-checkfu-mcp": { name: "agents_searchAgents" },
					responses: {
						"200": {
							description: "Success",
							content: { "text/event-stream": { schema: { type: "string" } } },
						},
					},
				}),
			),
		).toThrow(/MCP tools return a JSON object/)

		const successes: ReadonlyArray<Json> = [
			{ "204": { description: "No content" } },
			{
				"200": {
					description: "Success",
					content: {
						"application/json": { schema: { type: "array", items: { type: "object" } } },
					},
				},
			},
			{
				"200": {
					description: "Success",
					content: { "application/json": { schema: { type: "string" } } },
				},
			},
		]
		for (const responses of successes) {
			expect(() =>
				project(
					withOperation("/v1/agents", "get", {
						...searchAgents,
						"x-checkfu-mcp": { name: "agents_searchAgents" },
						responses,
					}),
				),
			).toThrow(/MCP tools return a JSON object/)
		}
	})

	it("refuses a parameter the runtime would not forward", () => {
		const exposed = { ...searchAgents, "x-checkfu-mcp": { name: "agents_searchAgents" } }
		const cases: ReadonlyArray<readonly [Json, RegExp]> = [
			[
				{ name: "x-tenant", in: "header", required: true, schema: { type: "string" } },
				/cannot send the header parameter "x-tenant"/,
			],
			[
				{ name: "x-trace", in: "header", required: false, schema: { type: "string" } },
				/cannot send the header parameter "x-trace"/,
			],
			[
				{ name: "session", in: "cookie", required: false, schema: { type: "string" } },
				/cannot send the cookie parameter "session"/,
			],
			[
				{
					name: "ids",
					in: "query",
					required: false,
					schema: { type: "array", items: { type: "object" } },
				},
				/cannot send the query parameter "ids"/,
			],
		]
		for (const [parameter, message] of cases) {
			expect(() =>
				project(withOperation("/v1/agents", "get", { ...exposed, parameters: [parameter] })),
			).toThrow(message)
		}

		const patterned = project(
			withOperation("/v1/agents/{agent_id}", "get", {
				...exposed,
				parameters: [
					{
						name: "agent_id",
						in: "path",
						required: true,
						schema: { type: "string", pattern: "^agent_", allOf: [{ minLength: 2 }] },
					},
				],
			}),
		)
		expect(JSON.stringify(patterned)).toContain('"allOf":[{"minLength":2},{"pattern":"^agent_"}]')

		const spec = JSON.parse(withOperation("/v1/agents", "get", exposed)) as {
			paths: Record<string, Record<string, Json>>
		}
		spec.paths["/v1/agents"] = { ...spec.paths["/v1/agents"], parameters: [] }
		expect(() => project(JSON.stringify(spec))).toThrow(
			/parameters declared on the path item are not supported/,
		)

		const retryable = project(
			withOperation("/v1/agents", "get", {
				...exposed,
				parameters: [
					{ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string" } },
				],
			}),
		).find((tool) => tool.name === "agents_searchAgents")
		expect(Object.keys(retryable?.inputSchema["properties"] ?? {})).toEqual(["idempotency_key"])
		expect(retryable?.inputSchema["required"]).toEqual([])

		const mandatory = project(
			withOperation("/v1/agents", "get", {
				...exposed,
				parameters: [
					{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string" } },
				],
			}),
		).find((tool) => tool.name === "agents_searchAgents")
		expect(mandatory?.inputSchema["required"]).toEqual(["idempotency_key"])
	})

	it("keeps a path parameter's own pattern beside the path-segment rule, and publishes a digits-only one as an integer", () => {
		const segment = String.raw`^(?:[^/\\.][^/\\]*|\.[^/\\.][^/\\]*|\.\.[^/\\]+)$`
		const [tool] = project(
			withOperation("/v1/agents/{agent_id}", "get", {
				...searchAgents,
				"x-checkfu-mcp": { name: "agents_getAgent" },
				parameters: [
					{
						name: "agent_id",
						in: "path",
						required: true,
						schema: { type: "string", pattern: "^agent_" },
					},
				],
			}),
		).filter((projected) => projected.name === "agents_getAgent")
		expect(tool?.inputSchema["properties"]).toMatchObject({
			path: {
				properties: {
					agent_id: { type: "string", pattern: segment, allOf: [{ pattern: "^agent_" }] },
				},
			},
		})

		const [named] = project(
			withOperation("/v1/agents/{agent_id}", "get", {
				...searchAgents,
				"x-checkfu-mcp": { name: "agents_getAgent" },
				parameters: [
					{
						name: "agent_id",
						in: "path",
						required: true,
						schema: { type: "string", pattern: "^(1|latest)$" },
					},
				],
			}),
		).filter((projected) => projected.name === "agents_getAgent")
		expect(named?.inputSchema["properties"]).toMatchObject({
			path: {
				properties: {
					agent_id: { type: "string", pattern: segment, allOf: [{ pattern: "^(1|latest)$" }] },
				},
			},
		})

		const [bounded] = project(
			withOperation("/v1/agents/{agent_id}", "get", {
				...searchAgents,
				"x-checkfu-mcp": { name: "agents_getAgent" },
				parameters: [
					{
						name: "agent_id",
						in: "path",
						required: true,
						schema: { type: "string", pattern: String.raw`^[1-9]\d{0,8}$`, maxLength: 2 },
					},
				],
			}),
		).filter((projected) => projected.name === "agents_getAgent")
		expect(bounded?.inputSchema["properties"]).toMatchObject({
			path: { properties: { agent_id: { type: "string", maxLength: 2 } } },
		})

		const version = project(exportDeterministicOpenApiJson()).find(
			(projected) => projected.name === "artifacts_getArtifactVersion",
		)
		expect(version?.inputSchema["properties"]).toMatchObject({
			path: {
				properties: {
					version: { type: "integer", minimum: 1, maximum: 999_999_999 },
				},
			},
		})
	})

	it("publishes bounded numeric and boolean queries while retaining string filters", () => {
		const tool = project(
			withOperation("/v1/agents", "get", {
				...searchAgents,
				"x-checkfu-mcp": { name: "agents_searchAgents" },
				parameters: [
					{
						name: "limit",
						in: "query",
						schema: { type: "string", pattern: String.raw`^(?:[1-9]\d?|100)$` },
					},
					{
						name: "version",
						in: "query",
						schema: { type: "string", pattern: String.raw`^[1-9]\d{0,2}$` },
					},
					{
						name: "include_archived",
						in: "query",
						description: "Include archived results",
						schema: { type: "string", enum: ["false", "true"] },
					},
					{ name: "name", in: "query", schema: { type: "string" } },
					{
						name: "page",
						in: "query",
						schema: { type: "string", pattern: String.raw`^\d{1,15}$` },
					},
				],
			}),
		).find((candidate) => candidate.name === "agents_searchAgents")
		expect(tool?.inputSchema["properties"]).toEqual({
			query: {
				type: "object",
				properties: {
					limit: { type: "integer", minimum: 1, maximum: 100 },
					version: { type: "integer", minimum: 1, maximum: 999 },
					include_archived: { type: "boolean", description: "Include archived results" },
					name: { type: "string" },
					page: { type: "string", pattern: String.raw`^\d{1,15}$` },
				},
				required: [],
				additionalProperties: false,
			},
		})
	})

	it("refuses a request body on GET", () => {
		expect(() =>
			project(
				withOperation("/v1/agents", "get", {
					...searchAgents,
					"x-checkfu-mcp": { name: "agents_searchAgents" },
					requestBody: {
						required: true,
						content: { "application/json": { schema: { type: "object" } } },
					},
				}),
			),
		).toThrow(/GET \/v1\/agents: MCP tools cannot send a request body with GET/)
	})

	it("refuses an input schema the server could publish but not enforce", () => {
		expect(() =>
			project(
				withOperation("/v1/agents/search", "post", {
					...searchAgents,
					"x-checkfu-mcp": { name: "agents_searchAgents" },
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: {
									type: "object",
									if: { required: ["a"] },
									then: { required: ["b"] },
								},
							},
						},
					},
				}),
			),
		).toThrow(
			/POST \/v1\/agents\/search: the MCP server cannot enforce this operation's input schema/,
		)
	})

	it("inlines referenced component schemas as $defs", () => {
		const openApiJson = withOperation(
			"/v1/agents/search",
			"post",
			{
				...searchAgents,
				"x-checkfu-mcp": { name: "agents_searchAgents" },
				requestBody: {
					required: true,
					content: {
						"application/json": { schema: { $ref: "#/components/schemas/SessionEvent" } },
					},
				},
			},
			exportDeterministicOpenApiJson(),
		)
		const tool = project(openApiJson).find((candidate) => candidate.name === "agents_searchAgents")
		expect(tool?.inputSchema).toMatchObject({
			properties: { body: { $ref: "#/$defs/SessionEvent" } },
			required: ["body"],
		})
		expect(JSON.stringify(tool?.inputSchema)).not.toContain("#/components/schemas/")
		expect(Object.keys((tool?.inputSchema["$defs"] ?? {}) as object)).toContain("SessionEvent")
	})

	it("leaves a secret out of a tool's arguments, wherever in the body it is, and refuses a required one", () => {
		const withSearchOperation = (operation: Operation) =>
			withOperation("/v1/agents/search", "post", operation)
		const secret = { type: "string", format: "password" }
		const body = (schema: Json) => ({
			...searchAgents,
			"x-checkfu-mcp": { name: "agents_searchAgents" },
			requestBody: { required: true, content: { "application/json": { schema } } },
		})
		const tool = project(
			withSearchOperation(
				body({
					type: "object",
					properties: {
						name: { type: "string" },
						token: secret,
						sources: {
							type: "array",
							items: {
								anyOf: [
									{
										type: "object",
										properties: { url: { type: "string" }, authorization_token: secret },
										required: ["url"],
										additionalProperties: false,
									},
								],
							},
						},
					},
					required: ["name"],
					additionalProperties: false,
				}),
			),
		).find((candidate) => candidate.name === "agents_searchAgents")
		expect(tool?.inputSchema["properties"]).toMatchObject({
			body: {
				properties: {
					name: { type: "string" },
					sources: {
						items: { anyOf: [{ properties: { url: { type: "string" } }, required: ["url"] }] },
					},
				},
				required: ["name"],
			},
		})
		expect(JSON.stringify(tool?.inputSchema)).not.toContain("token")
		expect(() =>
			project(
				withSearchOperation(
					body({ type: "object", properties: { token: secret }, required: ["token"] }),
				),
			),
		).toThrow(/POST \/v1\/agents\/search: MCP tools cannot take the secret "token"/)
		const withSecretComponent = (schema: Json) => {
			const spec = JSON.parse(withSearchOperation(body(schema))) as {
				components: { schemas: Record<string, Json> }
			}
			spec.components.schemas["Token"] = { $ref: "#/components/schemas/TokenText" }
			spec.components.schemas["TokenText"] = secret
			return JSON.stringify(spec)
		}
		const referenced = project(
			withSecretComponent({
				type: "object",
				properties: { name: { type: "string" }, token: { $ref: "#/components/schemas/Token" } },
				required: ["name"],
				additionalProperties: false,
			}),
		).find((candidate) => candidate.name === "agents_searchAgents")
		expect(JSON.stringify(referenced?.inputSchema)).not.toContain("token")
		expect(JSON.stringify(referenced?.inputSchema)).not.toContain("TokenText")
		expect(() =>
			project(
				withSecretComponent({
					type: "object",
					properties: { token: { $ref: "#/components/schemas/Token" } },
					required: ["token"],
				}),
			),
		).toThrow(/MCP tools cannot take the secret "token"/)
		const withObjectComponent = (credentials: Json) => {
			const spec = JSON.parse(
				withSearchOperation(
					body({
						type: "object",
						properties: {
							name: { type: "string" },
							sources: { type: "array", items: { $ref: "#/components/schemas/Credentials" } },
						},
						required: ["name"],
						additionalProperties: false,
					}),
				),
			) as { components: { schemas: Record<string, Json> } }
			spec.components.schemas["Credentials"] = credentials
			return JSON.stringify(spec)
		}
		const inObject = project(
			withObjectComponent({
				type: "object",
				properties: { url: { type: "string" }, secret_token: secret },
				required: ["url"],
				additionalProperties: false,
			}),
		).find((candidate) => candidate.name === "agents_searchAgents")
		expect(JSON.stringify(inObject?.inputSchema)).toContain("Credentials")
		expect(JSON.stringify(inObject?.inputSchema)).not.toContain("secret_token")
		expect(() =>
			project(
				withObjectComponent({
					type: "object",
					properties: { url: { type: "string" }, secret_token: secret },
					required: ["url", "secret_token"],
				}),
			),
		).toThrow(/MCP tools cannot take the secret "secret_token"/)
		const nullable = { anyOf: [secret, { type: "null" }] }
		const composed = project(
			withSearchOperation(
				body({
					type: "object",
					properties: { name: { type: "string" }, maybe_token: nullable },
					required: ["name"],
					additionalProperties: false,
				}),
			),
		).find((candidate) => candidate.name === "agents_searchAgents")
		expect(JSON.stringify(composed?.inputSchema)).not.toContain("maybe_token")
		expect(() =>
			project(
				withSearchOperation(
					body({
						type: "object",
						properties: { maybe_token: nullable },
						required: ["maybe_token"],
					}),
				),
			),
		).toThrow(/MCP tools cannot take the secret "maybe_token"/)
		const listed = { type: "array", items: secret }
		const collected = project(
			withSearchOperation(
				body({
					type: "object",
					properties: {
						name: { type: "string" },
						tokens: listed,
						by_host: { type: "object", additionalProperties: secret },
					},
					required: ["name"],
					additionalProperties: false,
				}),
			),
		).find((candidate) => candidate.name === "agents_searchAgents")
		expect(JSON.stringify(collected?.inputSchema)).not.toContain("tokens")
		expect(JSON.stringify(collected?.inputSchema)).not.toContain("by_host")
		expect(() =>
			project(
				withSearchOperation(
					body({ type: "object", properties: { tokens: listed }, required: ["tokens"] }),
				),
			),
		).toThrow(/MCP tools cannot take the secret "tokens"/)
		expect(() =>
			project(
				withSearchOperation(
					body({
						type: "object",
						properties: { name: { type: "string" }, token: secret },
						additionalProperties: { type: "string" },
					}),
				),
			),
		).toThrow(/cannot leave out the secret "token" from an object that accepts other keys/)
		expect(() =>
			project(
				withSearchOperation(
					body({ type: "object", properties: { name: { type: "string" }, token: secret } }),
				),
			),
		).toThrow(/cannot leave out the secret "token" from an object that accepts other keys/)
	})

	it("leaves the repository token out of the published session-create tool", () => {
		const created = project(exportDeterministicOpenApiJson()).find(
			(candidate) => candidate.name === "sessions_createSession",
		)
		expect(JSON.stringify(created?.inputSchema)).toContain("github_repository")
		expect(JSON.stringify(created?.inputSchema)).not.toContain("authorization_token")
	}, 30_000)

	it("emits one module that carries the API version and the tool manifest", () => {
		const openApiJson = exportDeterministicOpenApiJson()
		const forge = parse(openApiJson)
		const files = generateMcpFiles(forge, openApiJson)
		expect(files.map((file) => file.path)).toEqual(["Tools.ts"])
		expect(files[0]?.content).toContain(`GENERATED_API_VERSION = "${forge.version}"`)
		expect(files[0]?.content).toContain('"name": "sessions_sendSessionEvents"')
	})
})
