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

		expect(byName.get("decisions_createDecisions")?.idempotencyKey).toBeUndefined()
		expect(byName.get("delegate_task")).toMatchObject({
			idempotencyKey: "optional",
			idempotent: false,
		})
		expect(byName.get("agents_createAgent")).toMatchObject({
			idempotencyKey: "optional",
			method: "POST",
			path: "/v1/agents",
			readOnly: false,
		})
		expect(byName.get("artifacts_deleteArtifactIfVersion")).toMatchObject({
			method: "DELETE",
			path: "/v1/artifacts/{artifact_id}/delete_if_version",
			destructive: true,
			readOnly: false,
			idempotent: true,
		})
		expect(byName.get("sessions_listEvents")).toMatchObject({
			method: "GET",
			path: "/v1/sessions/{session_id}/events",
			readOnly: true,
			idempotent: true,
		})
		expect(tools.every((tool) => !("inputSchema" in tool))).toBe(true)

		expect(
			tools.filter((tool) => tool.idempotent && !tool.readOnly).map((tool) => tool.name),
		).toEqual([
			"agents_archiveAgent",
			"agents_putAgentByKey",
			"artifacts_deleteArtifact",
			"artifacts_deleteArtifactIfVersion",
			"automationRuns_deleteDelivery",
			"automations_archiveAutomation",
			"automations_clearDecisionLabels",
			"automations_updateSample",
			"environments_archiveEnvironment",
			"environments_deleteEnvironment",
			"environments_deleteRunnerKey",
			"evalSets_delete",
			"files_completeUpload",
			"files_createUpload",
			"files_deleteFile",
			"inbound_bindings_revokeMcpEventSubscription",
			"memoryStores_archiveMemoryStore",
			"memoryStores_deleteMemoryStore",
			"oauthClients_deleteOAuthClient",
			"providerCredentials_deleteProviderCredential",
			"sessions_archiveSession",
			"sessions_cancelInput",
			"sessions_deleteSession",
			"sessions_deleteWorkspaceFile",
			"vaults_archiveCredential",
			"vaults_archiveVault",
			"vaults_createConnectSession",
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
			"automations_testTools",
			"environments_importDockerfile",
			"inbound_bindings_discoverMcpEvents",
		])

		expect(
			tools.filter((tool) => !tool.readOnly && !tool.destructive).map((tool) => tool.name),
		).toEqual([
			"agents_createAgent",
			"agents_message",
			"agents_putAgentByKey",
			"agents_testInstructionSuggestions",
			"artifacts_createArtifact",
			"artifacts_createArtifactVersion",
			"automations_createAutomation",
			"automations_restoreDraft",
			"automations_saveDraft",
			"automations_testAutomation",
			"environments_createEnvironment",
			"evalRuns_create",
			"evalSets_create",
			"evalSets_update",
			"inbound_bindings_createMcpEventSubscription",
			"issues_update",
			"memoryStores_createMemory",
			"memoryStores_createMemoryStore",
			"runs_batch",
			"runs_create",
			"sessions_addResource",
			"sessions_compact",
			"sessions_createBrowserLiveView",
			"sessions_createRun",
			"sessions_createSession",
			"sessions_createToken",
			"sessions_forkSession",
			"sessions_importHistory",
			"sessions_replayTurn",
			"sessions_steerInput",
			"vaults_createConnectSession",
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
		expect(exposed).toEqual({
			name: "agents_searchAgents",
			title: "Search agents",
			description: "Search agents",
			method: "GET",
			path: "/v1/agents",
			readOnly: true,
			query: "{ limit?: integer }",
			queryFields: "limit: Page size",
			idempotent: true,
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
		expect(retryable).toBeDefined()

		const mandatory = project(
			withOperation("/v1/agents", "post", {
				...exposed,
				parameters: [
					{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string" } },
				],
			}),
		).find((tool) => tool.name === "agents_searchAgents")
		expect(mandatory?.idempotent).toBe(true)
		expect(mandatory?.idempotencyKey).toBe("required")
		const unkeyed = project(withOperation("/v1/agents", "post", exposed))
		expect(unkeyed[0]?.idempotencyKey).toBeUndefined()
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

	it("validates referenced component schemas and rejects unresolved $refs", () => {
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
		expect(tool).toBeDefined()
		expect("inputSchema" in (tool ?? {})).toBe(false)

		const validRefDoc = JSON.parse(openApiJson) as {
			components: { schemas: Record<string, Json> }
		}
		delete validRefDoc.components.schemas["SessionEvent"]
		expect(() => projectMcpTools(parse(openApiJson), JSON.stringify(validRefDoc))).toThrow(
			/unresolved schema reference #\/components\/schemas\/SessionEvent/,
		)
	})

	it("validates secret fields wherever in the body they appear, refusing required secrets and open objects", () => {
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
						name: { type: "string", description: "Words to look for" },
						token: { ...secret, description: "Never offered" },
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
		expect(tool).toMatchObject({ bodyFields: "name: Words to look for" })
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
		expect(referenced).toBeDefined()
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
		expect(inObject).toBeDefined()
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
		expect(composed?.body).toBe("{ name: string }")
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
		expect(collected?.body).toBe("{ name: string }")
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

	it("emits one compact module that carries the API version and endpoint descriptors without inputSchema", () => {
		const openApiJson = exportDeterministicOpenApiJson()
		const forge = parse(openApiJson)
		const files = generateMcpFiles(forge, openApiJson)
		expect(files.map((file) => file.path)).toEqual(["Excluded.ts", "Tools.ts"])
		const content = files[1]?.content ?? ""
		expect(content).toContain(`GENERATED_API_VERSION = "${forge.version}"`)
		expect(content).toContain('"name": "sessions_sendSessionEvents"')
		expect(content).not.toContain('"inputSchema"')
		expect(content.split("\n").length).toBeLessThan(2500)
	})
})
