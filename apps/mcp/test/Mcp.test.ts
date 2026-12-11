import { MAX_AGENT_BODY_BYTES, MAX_REQUEST_BODY_BYTES } from "@checkfu/api/Http/HttpHelpers"
import { MAX_EVENTS_BODY_BYTES } from "@checkfu/sdk/Limits"
import { ClientEventId } from "@checkfu/api/Http/Api"
import { ArtifactVersionFromString } from "@checkfu/sdk/Api"
import {
	ArtifactContentType,
	ArtifactPath,
	MAX_ARTIFACT_BODY_BYTES,
	MAX_ARTIFACT_CONTENT_TYPE_LENGTH,
	MAX_INLINE_FILE_BYTES,
	MAX_ARTIFACT_PATH_LENGTH,
	MAX_INLINE_TOTAL_BYTES,
	MemoryIndexEntry,
} from "@checkfu/sdk/Schemas"
import { MAX_AGENT_SYSTEM_LENGTH } from "@checkfu/domain/Agent"
import { describe, expect, it } from "@effect/vitest"
import type * as McpClient from "effect/ai/McpClient"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"
import { GENERATED_TOOLS } from "../src/generated/Tools.ts"
import {
	ApiBinding,
	PATH_SEGMENT_PATTERN,
	PATH_VALUE_PATTERN,
	importInputSchema,
	makeToolHandler,
} from "../src/GeneratedRuntime.ts"
import { CREDENTIAL_CHECK_PATH, MAX_MCP_BODY_BYTES, makeMcpWebHandler } from "../src/Server.ts"
import {
	MCP_ORIGIN,
	MCP_URL,
	MemoryIndexInTest,
	TEST_API_KEY,
	makeTestServer,
} from "./helpers/McpHarness.ts"

type ToolArguments = NonNullable<Parameters<McpClient.McpClient["callTool"]>[0]["arguments"]>

type Argument =
	| string
	| number
	| boolean
	| ReadonlyArray<Argument>
	| { readonly [key: string]: Argument }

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

const callToolRequest = (name: string, args: Argument, headers: Record<string, string>) =>
	new Request(MCP_URL, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": "2026-07-28",
			"mcp-method": "tools/call",
			"mcp-name": name,
			...headers,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args, _meta: CLIENT_META },
		}),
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

const isList = (value: Argument): value is ReadonlyArray<Argument> => Array.isArray(value)

const withUnknownField = (value: Argument): Array<Argument> => {
	if (isList(value)) {
		return value.flatMap((item, index) =>
			withUnknownField(item).map((changed) => value.with(index, changed)),
		)
	}
	if (typeof value !== "object") {
		return []
	}
	return [
		{ ...value, unknown_field: true },
		...Object.entries(value).flatMap(([key, child]) =>
			withUnknownField(child).map((changed) => ({ ...value, [key]: changed })),
		),
	]
}

const Structured = Schema.Record(Schema.String, Schema.Unknown)

const ErrorEnvelope = Schema.fromJsonString(
	Schema.Struct({
		type: Schema.Literal("error"),
		error: Schema.Struct({ type: Schema.String, message: Schema.String }),
		request_id: Schema.optionalKey(Schema.String),
	}),
)

const isCredentialCheck = (input: RequestInfo | URL) =>
	new URL(typeof input === "string" ? input : "href" in input ? input.href : input.url).pathname ===
	CREDENTIAL_CHECK_PATH

const afterCredentialCheck = (reply: () => Promise<Response>) => ({
	fetch: ((input) =>
		isCredentialCheck(input)
			? Promise.resolve(Response.json({ type: "authentication_verified" }))
			: reply()) satisfies typeof globalThis.fetch,
})

const callTool = (client: McpClient.McpClient, name: string, args: ToolArguments) =>
	Effect.gen(function* () {
		const tools = yield* client.listTools()
		const tool = tools.find((candidate) => candidate.name === name)
		if (tool === undefined) {
			return yield* Effect.die(new Error(`Unknown tool ${name}`))
		}
		return yield* client.callTool({ tool, arguments: args })
	})

const callOk = (client: McpClient.McpClient, name: string, args: ToolArguments) =>
	Effect.gen(function* () {
		const result = yield* callTool(client, name, args)
		expect(result.isError).toBe(false)
		return yield* Schema.decodeUnknownEffect(Structured)(result.structuredContent)
	})

const callError = (client: McpClient.McpClient, name: string, args: ToolArguments) =>
	Effect.gen(function* () {
		const result = yield* callTool(client, name, args)
		expect(result.isError).toBe(true)
		expect(result.structuredContent).toBeUndefined()
		const [block] = result.content
		return yield* Schema.decodeUnknownEffect(ErrorEnvelope)(
			block?.type === "text" ? block.text : undefined,
		)
	})

describe("Checkfu MCP server", { timeout: 30_000 }, () => {
	it.live("lists one tool per exposed API operation under the established names", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const client = yield* server.connect()
			expect(client.serverInfo?.name).toBe("checkfu")

			const tools = yield* client.listTools()
			expect(tools.map((tool) => tool.name)).toEqual([
				"agents_archiveAgent",
				"agents_createAgent",
				"agents_getAgent",
				"agents_listAgents",
				"agents_listVersions",
				"agents_updateAgent",
				"artifacts_addDocument",
				"artifacts_createArtifact",
				"artifacts_createArtifactLink",
				"artifacts_createArtifactVersion",
				"artifacts_deleteArtifact",
				"artifacts_deleteDocument",
				"artifacts_getArtifact",
				"artifacts_getArtifactFile",
				"artifacts_getArtifactVersion",
				"artifacts_getDatabase",
				"artifacts_getDocument",
				"artifacts_inspectSkill",
				"artifacts_listArtifactVersions",
				"artifacts_listArtifacts",
				"artifacts_listDocuments",
				"artifacts_publishArtifact",
				"artifacts_putDocument",
				"artifacts_unpublishArtifact",
				"automationRuns_cancel",
				"automationRuns_deleteDelivery",
				"automationRuns_delivery",
				"automationRuns_labelDecision",
				"automationRuns_list",
				"automationRuns_recover",
				"automationRuns_rerun",
				"automationRuns_resolveApproval",
				"automationRuns_retrieve",
				"automationRuns_stepOutput",
				"automations_archiveAutomation",
				"automations_calibration",
				"automations_clearDecisionLabels",
				"automations_createAutomation",
				"automations_discardDraft",
				"automations_getAutomation",
				"automations_getAutomationVersion",
				"automations_getRun",
				"automations_listAutomations",
				"automations_listRuns",
				"automations_pauseAutomation",
				"automations_publishDraft",
				"automations_resetState",
				"automations_restoreDraft",
				"automations_retrieveDraft",
				"automations_retrieveSample",
				"automations_retrieveState",
				"automations_runAutomation",
				"automations_runWithInput",
				"automations_saveDraft",
				"automations_testAutomation",
				"automations_testTools",
				"automations_unpauseAutomation",
				"automations_updateAutomation",
				"automations_updateSample",
				"environments_archiveEnvironment",
				"environments_createEnvironment",
				"environments_createRunnerKey",
				"environments_deleteEnvironment",
				"environments_deleteRunnerKey",
				"environments_getEnvironment",
				"environments_listEnvironments",
				"environments_updateEnvironment",
				"files_deleteFile",
				"files_getFile",
				"files_listFiles",
				"inbound_bindings_createMcpEventSubscription",
				"inbound_bindings_discoverMcpEvents",
				"inbound_bindings_getBinding",
				"inbound_bindings_getMcpEventSubscription",
				"inbound_bindings_listBindings",
				"inbound_bindings_listMcpEventProfiles",
				"inbound_bindings_listMcpEventSubscriptions",
				"inbound_bindings_revokeMcpEventSubscription",
				"memoryStores_archiveMemoryStore",
				"memoryStores_createMemory",
				"memoryStores_createMemoryStore",
				"memoryStores_deleteMemory",
				"memoryStores_deleteMemoryStore",
				"memoryStores_getMemory",
				"memoryStores_getMemoryStore",
				"memoryStores_listMemories",
				"memoryStores_listMemoryStores",
				"memoryStores_updateMemory",
				"memoryStores_updateMemoryStore",
				"models_getModel",
				"models_listModels",
				"providerCredentials_deleteProviderCredential",
				"providerCredentials_getProviderCredential",
				"providerCredentials_listProviderCredentials",
				"sessions_addResource",
				"sessions_archiveSession",
				"sessions_createSession",
				"sessions_deleteResource",
				"sessions_deleteSession",
				"sessions_getOutputs",
				"sessions_getResource",
				"sessions_getSession",
				"sessions_getUsage",
				"sessions_listEvents",
				"sessions_listOutputHistory",
				"sessions_listResources",
				"sessions_listSessions",
				"sessions_listUsageRequests",
				"sessions_selectRuntime",
				"sessions_sendSessionEvents",
				"sessions_updateSession",
				"vaults_archiveCredential",
				"vaults_archiveVault",
				"vaults_createVault",
				"vaults_deleteCredential",
				"vaults_deleteVault",
				"vaults_getCredential",
				"vaults_getVault",
				"vaults_listCredentials",
				"vaults_listVaults",
				"vaults_updateVault",
				"webhooks_createWebhook",
				"webhooks_deleteWebhook",
				"webhooks_getDelivery",
				"webhooks_getWebhook",
				"webhooks_listDeliveries",
				"webhooks_listWebhooks",
				"webhooks_pauseWebhook",
				"webhooks_redeliver",
				"webhooks_resumeWebhook",
				"webhooks_rotateWebhookSecret",
				"webhooks_testWebhook",
				"webhooks_updateWebhook",
				"workspaces_archiveWorkspace",
				"workspaces_createWorkspace",
				"workspaces_deleteWorkspace",
				"workspaces_getWorkspace",
				"workspaces_listWorkspaces",
				"workspaces_restoreWorkspace",
				"workspaces_updateWorkspace",
			])
			expect(tools.map((tool) => tool.inputSchema)).toEqual(
				GENERATED_TOOLS.map((tool) => tool.inputSchema),
			)

			const hints = Object.fromEntries(
				tools.map((tool) => [
					tool.name,
					[
						tool.annotations?.readOnlyHint ? "read-only" : "writes",
						tool.annotations?.destructiveHint ? "destructive" : "additive",
						tool.annotations?.idempotentHint ? "repeatable" : "not repeatable",
					].join(", "),
				]),
			)
			expect(hints).toEqual({
				agents_archiveAgent: "writes, destructive, repeatable",
				agents_createAgent: "writes, additive, not repeatable",
				agents_getAgent: "read-only, additive, repeatable",
				agents_listAgents: "read-only, additive, repeatable",
				agents_listVersions: "read-only, additive, repeatable",
				agents_updateAgent: "writes, destructive, not repeatable",
				artifacts_addDocument: "writes, additive, not repeatable",
				artifacts_createArtifact: "writes, additive, not repeatable",
				artifacts_createArtifactLink: "writes, additive, not repeatable",
				artifacts_createArtifactVersion: "writes, additive, not repeatable",
				artifacts_deleteArtifact: "writes, destructive, repeatable",
				artifacts_deleteDocument: "writes, destructive, repeatable",
				artifacts_getArtifact: "read-only, additive, repeatable",
				artifacts_getArtifactFile: "read-only, additive, repeatable",
				artifacts_getArtifactVersion: "read-only, additive, repeatable",
				artifacts_getDatabase: "read-only, additive, repeatable",
				artifacts_getDocument: "read-only, additive, repeatable",
				artifacts_inspectSkill: "read-only, additive, repeatable",
				artifacts_listArtifactVersions: "read-only, additive, repeatable",
				artifacts_listArtifacts: "read-only, additive, repeatable",
				artifacts_listDocuments: "read-only, additive, repeatable",
				artifacts_publishArtifact: "writes, destructive, not repeatable",
				artifacts_putDocument: "writes, destructive, repeatable",
				artifacts_unpublishArtifact: "writes, destructive, not repeatable",
				automationRuns_cancel: "writes, destructive, not repeatable",
				automationRuns_deleteDelivery: "writes, destructive, repeatable",
				automationRuns_delivery: "read-only, additive, repeatable",
				automationRuns_labelDecision: "writes, destructive, not repeatable",
				automationRuns_list: "read-only, additive, repeatable",
				automationRuns_recover: "writes, destructive, not repeatable",
				automationRuns_rerun: "writes, destructive, not repeatable",
				automationRuns_resolveApproval: "writes, destructive, not repeatable",
				automationRuns_retrieve: "read-only, additive, repeatable",
				automationRuns_stepOutput: "read-only, additive, repeatable",
				automations_archiveAutomation: "writes, destructive, repeatable",
				automations_calibration: "read-only, additive, repeatable",
				automations_clearDecisionLabels: "writes, destructive, repeatable",
				automations_createAutomation: "writes, additive, not repeatable",
				automations_discardDraft: "writes, destructive, not repeatable",
				automations_getAutomation: "read-only, additive, repeatable",
				automations_getAutomationVersion: "read-only, additive, repeatable",
				automations_getRun: "read-only, additive, repeatable",
				automations_listAutomations: "read-only, additive, repeatable",
				automations_listRuns: "read-only, additive, repeatable",
				automations_pauseAutomation: "writes, destructive, not repeatable",
				automations_publishDraft: "writes, destructive, not repeatable",
				automations_resetState: "writes, destructive, not repeatable",
				automations_restoreDraft: "writes, additive, not repeatable",
				automations_retrieveDraft: "read-only, additive, repeatable",
				automations_retrieveSample: "read-only, additive, repeatable",
				automations_retrieveState: "read-only, additive, repeatable",
				automations_runAutomation: "writes, destructive, not repeatable",
				automations_runWithInput: "writes, destructive, not repeatable",
				automations_saveDraft: "writes, additive, not repeatable",
				automations_testAutomation: "read-only, additive, not repeatable",
				automations_testTools: "read-only, additive, not repeatable",
				automations_unpauseAutomation: "writes, destructive, not repeatable",
				automations_updateAutomation: "writes, destructive, not repeatable",
				automations_updateSample: "writes, destructive, repeatable",
				environments_archiveEnvironment: "writes, destructive, repeatable",
				environments_createEnvironment: "writes, additive, not repeatable",
				environments_createRunnerKey: "writes, destructive, not repeatable",
				environments_deleteEnvironment: "writes, destructive, repeatable",
				environments_deleteRunnerKey: "writes, destructive, repeatable",
				environments_getEnvironment: "read-only, additive, repeatable",
				environments_listEnvironments: "read-only, additive, repeatable",
				environments_updateEnvironment: "writes, destructive, not repeatable",
				files_deleteFile: "writes, destructive, repeatable",
				files_getFile: "read-only, additive, repeatable",
				files_listFiles: "read-only, additive, repeatable",
				inbound_bindings_createMcpEventSubscription: "writes, additive, not repeatable",
				inbound_bindings_discoverMcpEvents: "read-only, additive, not repeatable",
				inbound_bindings_getBinding: "read-only, additive, repeatable",
				inbound_bindings_getMcpEventSubscription: "read-only, additive, repeatable",
				inbound_bindings_listBindings: "read-only, additive, repeatable",
				inbound_bindings_listMcpEventProfiles: "read-only, additive, repeatable",
				inbound_bindings_listMcpEventSubscriptions: "read-only, additive, repeatable",
				inbound_bindings_revokeMcpEventSubscription: "writes, destructive, repeatable",
				memoryStores_archiveMemoryStore: "writes, destructive, repeatable",
				memoryStores_createMemory: "writes, additive, not repeatable",
				memoryStores_createMemoryStore: "writes, additive, not repeatable",
				memoryStores_deleteMemory: "writes, destructive, not repeatable",
				memoryStores_deleteMemoryStore: "writes, destructive, repeatable",
				memoryStores_getMemory: "read-only, additive, repeatable",
				memoryStores_getMemoryStore: "read-only, additive, repeatable",
				memoryStores_listMemories: "read-only, additive, repeatable",
				memoryStores_listMemoryStores: "read-only, additive, repeatable",
				memoryStores_updateMemory: "writes, destructive, not repeatable",
				memoryStores_updateMemoryStore: "writes, destructive, not repeatable",
				models_getModel: "read-only, additive, repeatable",
				models_listModels: "read-only, additive, repeatable",
				providerCredentials_deleteProviderCredential: "writes, destructive, repeatable",
				providerCredentials_getProviderCredential: "read-only, additive, repeatable",
				providerCredentials_listProviderCredentials: "read-only, additive, repeatable",
				sessions_addResource: "writes, additive, not repeatable",
				sessions_archiveSession: "writes, destructive, repeatable",
				sessions_createSession: "writes, additive, not repeatable",
				sessions_deleteResource: "writes, destructive, not repeatable",
				sessions_deleteSession: "writes, destructive, repeatable",
				sessions_getOutputs: "read-only, additive, repeatable",
				sessions_getResource: "read-only, additive, repeatable",
				sessions_getSession: "read-only, additive, repeatable",
				sessions_getUsage: "read-only, additive, repeatable",
				sessions_listEvents: "read-only, additive, repeatable",
				sessions_listOutputHistory: "read-only, additive, repeatable",
				sessions_listSessions: "read-only, additive, repeatable",
				sessions_listResources: "read-only, additive, repeatable",
				sessions_listUsageRequests: "read-only, additive, repeatable",
				sessions_selectRuntime: "writes, destructive, not repeatable",
				sessions_sendSessionEvents: "writes, destructive, not repeatable",
				sessions_updateSession: "writes, destructive, not repeatable",
				vaults_archiveCredential: "writes, destructive, repeatable",
				vaults_archiveVault: "writes, destructive, repeatable",
				vaults_createVault: "writes, additive, not repeatable",
				vaults_deleteCredential: "writes, destructive, repeatable",
				vaults_deleteVault: "writes, destructive, repeatable",
				vaults_getCredential: "read-only, additive, repeatable",
				vaults_getVault: "read-only, additive, repeatable",
				vaults_listCredentials: "read-only, additive, repeatable",
				vaults_listVaults: "read-only, additive, repeatable",
				vaults_updateVault: "writes, destructive, not repeatable",
				webhooks_createWebhook: "writes, additive, not repeatable",
				webhooks_deleteWebhook: "writes, destructive, repeatable",
				webhooks_getDelivery: "read-only, additive, repeatable",
				webhooks_getWebhook: "read-only, additive, repeatable",
				webhooks_listDeliveries: "read-only, additive, repeatable",
				webhooks_listWebhooks: "read-only, additive, repeatable",
				webhooks_pauseWebhook: "writes, destructive, repeatable",
				webhooks_redeliver: "writes, destructive, not repeatable",
				webhooks_resumeWebhook: "writes, destructive, repeatable",
				webhooks_rotateWebhookSecret: "writes, destructive, not repeatable",
				webhooks_testWebhook: "writes, destructive, not repeatable",
				webhooks_updateWebhook: "writes, destructive, not repeatable",
				workspaces_archiveWorkspace: "writes, destructive, repeatable",
				workspaces_createWorkspace: "writes, additive, not repeatable",
				workspaces_deleteWorkspace: "writes, destructive, repeatable",
				workspaces_getWorkspace: "read-only, additive, repeatable",
				workspaces_listWorkspaces: "read-only, additive, repeatable",
				workspaces_restoreWorkspace: "writes, destructive, repeatable",
				workspaces_updateWorkspace: "writes, destructive, not repeatable",
			})
		}).pipe(Effect.scoped),
	)

	it("offers no tool that takes a credential's secret", () => {
		const names = GENERATED_TOOLS.map((tool) => tool.name)
		expect(names).not.toContain("vaults_createCredential")
		expect(names).not.toContain("vaults_updateCredential")
		expect(names).not.toContain("automationRuns_resume")
		expect(
			GENERATED_TOOLS.filter((tool) => JSON.stringify(tool.inputSchema).includes('"token"')),
		).toEqual([])
	})

	it.live("round-trips Agent tool settings and resource metadata", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const client = yield* server.connect()
			const tools = [
				{
					type: "mcp_toolset",
					mcp_server_name: "docs",
					default_config: { enabled: false },
					configs: [{ name: "search", enabled: true, permission_policy: { type: "always_allow" } }],
				},
			]
			const agent = yield* callOk(client, "agents_createAgent", {
				body: {
					name: "Documentation",
					model: "gpt-6.2-sol",
					mcp_servers: [{ type: "url", name: "docs", url: "https://docs.example/mcp" }],
					metadata: { team: "docs" },
					tools,
				},
			})
			expect(agent["tools"]).toEqual(tools)
			const saved = yield* callOk(client, "agents_getAgent", { path: { agent_id: agent["id"] } })
			expect(saved["tools"]).toEqual(tools)
			expect(saved["metadata"]).toEqual({ team: "docs" })

			const environment = yield* callOk(client, "environments_createEnvironment", {
				body: { name: "Cloud", config: { type: "cloud" }, metadata: { team: "docs" } },
			})
			const updated = yield* callOk(client, "environments_updateEnvironment", {
				path: { environment_id: environment["id"] },
				body: { version: 1, metadata: { team: null, region: "west" } },
			})
			expect(updated["metadata"]).toEqual({ region: "west" })
		}).pipe(Effect.scoped),
	)

	it.live("runs a conversation end to end through tools", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const client = yield* server.connect()

			const agentInput = {
				body: { name: "Assistant", model: "gpt-6.2-sol" },
				idempotency_key: "create-agent-1",
			}
			const agent = yield* callOk(client, "agents_createAgent", agentInput)
			const retried = yield* callOk(client, "agents_createAgent", agentInput)
			expect(retried["id"]).toBe(agent["id"])

			const environment = yield* callOk(client, "environments_createEnvironment", {
				body: { name: "default" },
			})
			const session = yield* callOk(client, "sessions_createSession", {
				body: { agent: agent["id"], environment_id: environment["id"] },
			})
			const path = { session_id: session["id"] }
			expect(yield* callOk(client, "sessions_getSession", { path })).toMatchObject({
				id: session["id"],
				agent: { id: agent["id"], version: 1 },
			})

			yield* callOk(client, "sessions_sendSessionEvents", {
				path,
				body: {
					events: [{ type: "user.message", content: [{ type: "text", text: "Hello Checkfu!" }] }],
				},
			})
			const events = yield* callOk(client, "sessions_listEvents", {
				path,
				query: { limit: 50, order: "asc" },
			}).pipe(
				Effect.filterOrFail(
					(page) => JSON.stringify(page["data"]).includes("Echo: Hello Checkfu!"),
					() => "agent reply not listed yet",
				),
				Effect.retry(Schedule.max([Schedule.spaced("20 millis"), Schedule.recurs(200)])),
			)
			expect(new URL(server.apiRequests.at(-1)?.url ?? MCP_ORIGIN).searchParams.get("limit")).toBe(
				"50",
			)
			const foundAgents = yield* callOk(client, "agents_listAgents", {
				query: { include_archived: true, name: " ASSISTANT " },
			})
			expect(foundAgents["data"]).toEqual([expect.objectContaining({ id: agent["id"] })])
			expect(
				new URL(server.apiRequests.at(-1)?.url ?? MCP_ORIGIN).searchParams.get("include_archived"),
			).toBe("true")
			const unknownModel = yield* callError(client, "models_getModel", {
				path: { model_id: "lab/not-in-suggestions" },
			})
			expect(new URL(server.apiRequests.at(-1)?.url ?? MCP_ORIGIN).pathname).toBe(
				"/v1/models/lab%2Fnot-in-suggestions",
			)
			expect(unknownModel.error.type).toBe("not_found_error")
			const foundEnvironments = yield* callOk(client, "environments_listEnvironments", {
				query: { name: "DEFAULT" },
			})
			expect(foundEnvironments["data"]).toEqual([
				expect.objectContaining({ id: environment["id"] }),
			])
			const missingEnvironments = yield* callOk(client, "environments_listEnvironments", {
				query: { name: "another workspace" },
			})
			expect(missingEnvironments["data"]).toEqual([])
			expect(events["next_page"]).toBeNull()
			const filtered = yield* callOk(client, "sessions_listEvents", {
				path,
				query: { types: ["user.message", "agent.message"] },
			})
			expect(filtered["data"]).toEqual([
				expect.objectContaining({ type: "user.message" }),
				expect.objectContaining({ type: "agent.message" }),
			])
			const readSpans = Schema.decodeUnknownEffect(
				Schema.Tuple([
					Schema.Struct({ type: Schema.Literal("span.model_request_start"), id: Schema.String }),
					Schema.Struct({
						type: Schema.Literal("span.model_request_end"),
						start_event_id: Schema.String,
					}),
				]),
			)
			const [start, end] = yield* callOk(client, "sessions_listEvents", {
				path,
				query: { types: ["span.model_request_start", "span.model_request_end"] },
			}).pipe(
				Effect.flatMap((page) => readSpans(page["data"])),
				Effect.retry(Schedule.max([Schedule.spaced("20 millis"), Schedule.recurs(200)])),
			)
			expect(end.start_event_id).toBe(start.id)
		}).pipe(Effect.scoped),
	)

	it.live("returns API and argument errors as tool errors", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const client = yield* server.connect()

			const missing = yield* callError(client, "agents_getAgent", {
				path: { agent_id: "agent_missing" },
			})
			expect(missing.error.type).toBe("not_found_error")
			expect(missing.request_id).toMatch(/^req_/)

			const before = server.apiRequests.length
			for (const agent_id of ["..", "a/b", String.raw`a\b`]) {
				const refused = yield* callError(client, "agents_getAgent", { path: { agent_id } })
				expect([agent_id, refused.error.type]).toEqual([agent_id, "invalid_request_error"])
				expect(refused.error.message).toContain('["path"]["agent_id"]')
			}
			for (const run of ["0", "01", "1.5", "a/b"]) {
				const refused = yield* callError(client, "automations_getRun", {
					path: { automation_id: "auto_1", run },
				})
				expect([run, refused.error.type]).toEqual([run, "invalid_request_error"])
				expect(refused.error.message).toContain('["path"]["run"]')
			}
			const illFormed = yield* callError(client, "agents_getAgent", {
				path: { agent_id: "agent_\uD800" },
			})
			expect(illFormed.error).toEqual({
				type: "invalid_request_error",
				message: 'Expected well-formed Unicode\n  at ["path"]["agent_id"]',
			})
			const illFormedQuery = yield* callError(client, "sessions_listEvents", {
				path: { session_id: "sess_1" },
				query: { page: "\uD800" },
			})
			expect(illFormedQuery.error.message).toContain('["query"]["page"]')
			expect(server.apiRequests.length).toBe(before)
		}).pipe(Effect.scoped),
	)

	it.live("rejects arguments its published schema rejects instead of dropping them", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const client = yield* server.connect()
			const body = { name: "Assistant", model: "gpt-6.2-sol" }

			const session = { session_id: "sess_1" }
			const cases: ReadonlyArray<readonly [string, ToolArguments, string]> = [
				["agents_createAgent", { body, idempotencyKey: "retry-1" }, '["idempotencyKey"]'],
				["agents_createAgent", { body, path: { agent_id: "agent_1" } }, '["path"]'],
				["agents_createAgent", { body, path: {} }, '["path"]'],
				["agents_createAgent", { body, query: { limit: "5" } }, '["query"]'],
				["agents_createAgent", { body: { ...body, sytem: "Be brief." } }, '["body"]["sytem"]'],
				["agents_createAgent", { body: { ...body, name: "" } }, '["body"]["name"]'],
				["agents_createAgent", {}, '["body"]'],
				["agents_getAgent", {}, '["path"]'],
				["agents_getAgent", { path: { agent_id: "" } }, '["path"]["agent_id"]'],
				["agents_getAgent", { path: { agent_id: "a", other: "b" } }, '["path"]["other"]'],
				["agents_getAgent", { path: { agent_id: "a" }, body: {} }, '["body"]'],
				[
					"agents_getAgent",
					{ path: { agent_id: "a" }, query: { version: 0 } },
					'["query"]["version"]',
				],
				[
					"agents_archiveAgent",
					{ path: { agent_id: "a" }, idempotency_key: "k" },
					'["idempotency_key"]',
				],
				["sessions_listEvents", { path: session, query: { limt: "5" } }, '["query"]["limt"]'],
				["sessions_listEvents", { path: session, query: { limit: "50" } }, '["query"]["limit"]'],
				["sessions_listEvents", { path: session, query: { limit: 101 } }, '["query"]["limit"]'],
				[
					"sessions_listOutputHistory",
					{ path: session, query: { limit: "5" } },
					'["query"]["limit"]',
				],
				[
					"sessions_listOutputHistory",
					{ path: session, query: { limit: 11 } },
					'["query"]["limit"]',
				],
				[
					"sessions_listUsageRequests",
					{ path: session, query: { limit: "5" } },
					'["query"]["limit"]',
				],
				[
					"sessions_listUsageRequests",
					{ path: session, query: { limit: 101 } },
					'["query"]["limit"]',
				],
				[
					"agents_listAgents",
					{ query: { include_archived: "true" } },
					'["query"]["include_archived"]',
				],
				["sessions_listEvents", { path: session, query: { order: "up" } }, '["query"]["order"]'],
			]
			for (const [name, args, location] of cases) {
				const refused = yield* callError(client, name, args)
				expect([name, args, refused.error.type]).toEqual([name, args, "invalid_request_error"])
				expect(refused.error.message).toContain(location)
			}
			expect(server.apiRequests.length).toBe(0)
		}).pipe(Effect.scoped),
	)

	it.live(
		"refuses an unknown field at every object of every tool's arguments",
		() =>
			Effect.gen(function* () {
				const server = yield* makeTestServer
				const client = yield* server.connect()

				const model = { id: "gpt-6.2-sol" }
				const config = { type: "cloud", networking: { type: "unrestricted" } }
				const agent = { path: { agent_id: "agent_1" } }
				const environment = { path: { environment_id: "env_1" } }
				const session = { path: { session_id: "sess_1" } }
				const automation = { path: { automation_id: "auto_1" } }
				const artifact = { path: { artifact_id: "art_1" } }
				const file = { path: { file_id: "file_1" } }
				const artifactVersion = { path: { artifact_id: "art_1", version: 1 } }
				const collection = { path: { artifact_id: "art_1", collection: "votes" } }
				const document = {
					path: { artifact_id: "art_1", collection: "votes", document_id: "vote-1" },
				}
				const webhook = { path: { webhook_id: "whe_1" } }
				const webhookDelivery = { path: { webhook_id: "whe_1", delivery_id: "wdel_1" } }
				const files = [{ path: "index.html", content: "<h1>Hello</h1>", encoding: "utf8" }]
				const vault = { path: { vault_id: "vault_1" } }
				const credential = { path: { vault_id: "vault_1", credential_id: "cred_1" } }
				const providerCredential = { path: { credential_id: `pcrd_${"0".repeat(32)}` } }
				const store = { path: { memory_store_id: "memstore_1" } }
				const memory = { path: { memory_store_id: "memstore_1", memory_id: "mem_1" } }
				const calls = {
					agents_archiveAgent: agent,
					agents_createAgent: { body: { name: "Assistant", model, system: "Be brief." } },
					agents_getAgent: agent,
					agents_listAgents: { query: { limit: 5, include_archived: true } },
					agents_listVersions: { ...agent, query: { limit: 2 } },
					agents_updateAgent: { ...agent, body: { version: 1, model } },
					artifacts_addDocument: { ...collection, body: { data: "a" } },
					artifacts_createArtifact: { body: { name: "Report", files } },
					artifacts_createArtifactLink: { ...artifactVersion, body: { expires_in: 600 } },
					artifacts_createArtifactVersion: { ...artifact, body: { version: 1, files } },
					artifacts_deleteArtifact: artifact,
					artifacts_deleteDocument: document,
					artifacts_getArtifact: artifact,
					artifacts_getArtifactFile: { ...artifactVersion, query: { file: "index.html" } },
					artifacts_getArtifactVersion: artifactVersion,
					artifacts_getDatabase: artifact,
					artifacts_getDocument: document,
					artifacts_inspectSkill: { ...artifact, query: { version: 1 } },
					artifacts_listArtifactVersions: { ...artifact, query: { limit: 2 } },
					artifacts_listArtifacts: { query: { limit: 5, order: "desc" } },
					artifacts_listDocuments: { ...collection, query: { limit: 5 } },
					artifacts_publishArtifact: { ...artifact, body: { version: 1 } },
					artifacts_putDocument: { ...document, body: { data: "a" } },
					artifacts_unpublishArtifact: artifact,
					automationRuns_cancel: {
						path: { automation_run_id: "arun_auto_1_1" },
						query: { node: "review" },
					},
					automationRuns_deleteDelivery: { path: { automation_run_id: "arun_auto_1_1" } },
					automationRuns_delivery: { path: { automation_run_id: "arun_auto_1_1" } },
					automationRuns_labelDecision: {
						path: { automation_run_id: "arun_auto_1_1", node: "review" },
						body: { expected_exit: "yes" },
					},
					automationRuns_list: { query: { automation_id: "auto_1", trigger_type: "manual" } },
					automationRuns_recover: { path: { automation_run_id: "arun_auto_1_1" } },
					automationRuns_rerun: { path: { automation_run_id: "arun_auto_1_1" } },
					automationRuns_resolveApproval: {
						path: { automation_run_id: "arun_auto_1_1" },
						body: { node: "review", resolution: "approved" },
					},
					automationRuns_retrieve: { path: { automation_run_id: "arun_auto_1_1" } },
					automationRuns_stepOutput: { path: { automation_run_id: "arun_auto_1_1", position: 1 } },
					automations_archiveAutomation: automation,
					automations_calibration: { path: { automation_id: "auto_1", node: "review" } },
					automations_clearDecisionLabels: { path: { automation_id: "auto_1", node: "review" } },
					automations_createAutomation: {
						body: {
							name: "Morning report",
							agent: { type: "agent", id: "agent_1", version: 1 },
							environment_id: "env_1",
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Report." }] },
							],
							schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
						},
						idempotency_key: "create-morning-report",
					},
					automations_discardDraft: { ...automation, body: { revision: 1 } },
					automations_getAutomation: automation,
					automations_getAutomationVersion: { path: { automation_id: "auto_1", revision: 1 } },
					automations_getRun: { path: { automation_id: "auto_1", run: 1 } },
					automations_listAutomations: { query: { limit: 5 } },
					automations_listRuns: { ...automation, query: { limit: 5 } },
					automations_pauseAutomation: automation,
					automations_publishDraft: { ...automation, body: { revision: 1 } },
					automations_resetState: automation,
					automations_restoreDraft: {
						...automation,
						body: { revision: 0, base_revision: 2, source_revision: 1 },
					},
					automations_retrieveDraft: automation,
					automations_retrieveSample: automation,
					automations_retrieveState: automation,
					automations_runAutomation: automation,
					automations_runWithInput: { ...automation, body: { input: "Review" } },
					automations_saveDraft: {
						...automation,
						body: {
							revision: 0,
							base_revision: 1,
							definition: {
								name: "Draft report",
								start: "finish",
								nodes: { finish: { type: "end" } },
							},
						},
					},
					automations_testAutomation: {
						body: {
							start: "agent",
							nodes: { agent: { type: "agent" } },
							trigger: { body: "Sample" },
						},
					},
					automations_testTools: { body: { start: "agent", nodes: { agent: { type: "agent" } } } },
					automations_unpauseAutomation: automation,
					automations_updateAutomation: { ...automation, body: { name: "Renamed" } },
					automations_updateSample: {
						...automation,
						body: { revision: 0, run_id: "arun_auto_1_1" },
					},
					environments_archiveEnvironment: environment,
					environments_createEnvironment: { body: { name: "default", config } },
					environments_createRunnerKey: environment,
					environments_deleteEnvironment: environment,
					environments_deleteRunnerKey: environment,
					environments_getEnvironment: environment,
					environments_listEnvironments: { query: { order: "desc" } },
					environments_updateEnvironment: { ...environment, body: { version: 1, config } },
					files_deleteFile: file,
					files_getFile: file,
					files_listFiles: { query: { limit: 5, order: "desc" } },
					inbound_bindings_createMcpEventSubscription: {
						body: {
							automation_id: "auto_0123456789abcdef01234567",
							mcp_server_url: "https://mcp.example.com/events",
							credential: {
								vault_id: "vlt_0123456789abcdef01234567",
								credential_id: "vcrd_0123456789abcdef01234567",
							},
							event: "record.changed",
						},
					},
					inbound_bindings_discoverMcpEvents: {
						body: {
							mcp_server_url: "https://mcp.example.com/events",
							credential: {
								vault_id: "vlt_0123456789abcdef01234567",
								credential_id: "vcrd_0123456789abcdef01234567",
							},
						},
					},
					inbound_bindings_getBinding: { path: { binding_id: "inb_0123456789abcdef01234567" } },
					inbound_bindings_getMcpEventSubscription: {
						path: { binding_id: "inb_0123456789abcdef01234567" },
					},
					inbound_bindings_listBindings: { query: { page: "inb_0123456789abcdef01234567" } },
					inbound_bindings_listMcpEventProfiles: {},
					inbound_bindings_listMcpEventSubscriptions: {
						query: { automation_id: "auto_0123456789abcdef01234567" },
					},
					inbound_bindings_revokeMcpEventSubscription: {
						path: { binding_id: "inb_0123456789abcdef01234567" },
					},
					memoryStores_archiveMemoryStore: store,
					memoryStores_createMemory: {
						...store,
						body: { path: "/notes/todo.md", content: "Ship." },
					},
					memoryStores_createMemoryStore: { body: { name: "Notes" } },
					memoryStores_deleteMemory: memory,
					memoryStores_deleteMemoryStore: store,
					memoryStores_getMemory: memory,
					memoryStores_getMemoryStore: store,
					memoryStores_listMemories: { ...store, query: { path_prefix: "/notes/" } },
					memoryStores_listMemoryStores: { query: { include_archived: true } },
					memoryStores_updateMemory: {
						...memory,
						body: {
							content: "Shipped.",
							precondition: { type: "content_sha256", content_sha256: "a".repeat(64) },
						},
					},
					memoryStores_updateMemoryStore: { ...store, body: { name: "Team notes" } },
					models_getModel: { path: { model_id: "deepseek-flash" } },
					models_listModels: { query: { search: "model", limit: 1 } },
					providerCredentials_deleteProviderCredential: providerCredential,
					providerCredentials_getProviderCredential: providerCredential,
					providerCredentials_listProviderCredentials: { query: { limit: 5 } },
					sessions_addResource: {
						...session,
						body: { type: "file", file_id: "file_1", mount_path: "notes.md" },
					},
					sessions_archiveSession: session,
					sessions_createSession: {
						body: {
							agent: { type: "agent", id: "agent_1", version: 1 },
							environment_id: "env_1",
							resources: [
								{
									type: "github_repository",
									url: "https://github.com/acme/api",
									checkout: { type: "branch", name: "main" },
								},
								{ type: "memory_store", memory_store_id: "memstore_1", access: "read_only" },
							],
						},
					},
					sessions_deleteResource: { path: { session_id: "sess_1", resource_id: "sesrsc_1" } },
					sessions_deleteSession: session,
					sessions_getOutputs: session,
					sessions_getResource: { path: { session_id: "sess_1", resource_id: "sesrsc_1" } },
					sessions_getSession: session,
					sessions_getUsage: session,
					sessions_listEvents: { ...session, query: { limit: 5 } },
					sessions_listOutputHistory: { ...session, query: { limit: 5, order: "asc" } },
					sessions_listResources: session,
					sessions_listSessions: { query: { agent_id: "agent_1", page: "3:sess_1" } },
					sessions_listUsageRequests: { ...session, query: { limit: 5, order: "asc" } },
					sessions_selectRuntime: {
						...session,
						body: { harness: "deepseek", model: "deepseek-flash" },
					},
					sessions_sendSessionEvents: {
						...session,
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "Hello" }] }],
						},
					},
					sessions_updateSession: {
						...session,
						body: {
							title: "Renamed",
							metadata: { ticket: "42" },
							model_spend_limit_micro_usd: 10_000,
						},
					},
					vaults_archiveCredential: credential,
					vaults_archiveVault: vault,
					vaults_createVault: { body: { display_name: "Team" } },
					vaults_deleteCredential: credential,
					vaults_deleteVault: vault,
					vaults_getCredential: credential,
					vaults_getVault: vault,
					vaults_listCredentials: vault,
					vaults_listVaults: { query: { limit: 5, include_archived: true } },
					vaults_updateVault: { ...vault, body: { display_name: "Team" } },
					webhooks_createWebhook: {
						body: { url: "https://hooks.example.com/events", event_types: ["*"] },
					},
					webhooks_deleteWebhook: webhook,
					webhooks_getDelivery: webhookDelivery,
					webhooks_getWebhook: webhook,
					webhooks_listDeliveries: { ...webhook, query: { limit: 5 } },
					webhooks_listWebhooks: { query: { limit: 5, order: "desc" } },
					webhooks_pauseWebhook: webhook,
					webhooks_redeliver: webhookDelivery,
					webhooks_resumeWebhook: webhook,
					webhooks_rotateWebhookSecret: webhook,
					webhooks_testWebhook: webhook,
					webhooks_updateWebhook: {
						...webhook,
						body: { description: "Updated", reactivate: true },
					},
					workspaces_archiveWorkspace: { path: { workspace_id: "ws_test" } },
					workspaces_createWorkspace: {
						body: { name: "Staging", description: "Staging", metadata: { env: "staging" } },
					},
					workspaces_deleteWorkspace: { path: { workspace_id: "ws_test" } },
					workspaces_getWorkspace: { path: { workspace_id: "ws_test" } },
					workspaces_listWorkspaces: { query: { limit: 5, include_archived: true } },
					workspaces_restoreWorkspace: { path: { workspace_id: "ws_test" } },
					workspaces_updateWorkspace: {
						path: { workspace_id: "ws_test" },
						body: { name: "Renamed", description: "Updated", metadata: { env: "prod" } },
					},
				} satisfies Record<string, Argument>
				expect(Object.keys(calls)).toEqual(GENERATED_TOOLS.map((tool) => tool.name))

				let refusals = 0
				for (const [name, valid] of Object.entries(calls)) {
					for (const changed of withUnknownField(valid)) {
						const refused = yield* callError(client, name, changed as ToolArguments)
						expect([name, changed, refused.error.type]).toEqual([
							name,
							changed,
							"invalid_request_error",
						])
						expect(refused.error.message).toContain("unknown_field")
						refusals += 1
					}
				}
				expect(refusals).toBeGreaterThan(40)
				expect(server.apiRequests.length).toBe(0)

				for (const [name, valid] of Object.entries(calls)) {
					const result = yield* callTool(client, name, valid)
					const [block] = result.content
					const refusal = result.isError
						? yield* Schema.decodeUnknownEffect(ErrorEnvelope)(
								block?.type === "text" ? block.text : undefined,
							)
						: undefined
					expect([name, refusal === undefined || refusal.request_id !== undefined]).toEqual([
						name,
						true,
					])
				}
				expect(server.apiRequests.length).toBe(Object.keys(calls).length)
			}).pipe(Effect.scoped),
		90_000,
	)

	const everyByte = Array.from({ length: 256 }, (_, code) => String.fromCodePoint(code))
	const published = (tool: (typeof GENERATED_TOOLS)[number], argument: string) =>
		Schema.Struct({
			properties: Schema.Struct({ [argument]: Schema.Record(Schema.String, Schema.Unknown) }),
		})
			.pipe(Schema.decodeUnknownOption)(tool.inputSchema)
			.pipe(Option.map((schema) => schema.properties[argument] ?? {}))

	it("accepts exactly the retry keys the API accepts that a header carries unchanged", () => {
		const apiAccepts = Schema.is(ClientEventId)
		const headerCarries = (key: string) => /^[\t\u0020-\u007E]*$/u.test(key)
		const keys = [
			"",
			"batch 42",
			"batch\t42",
			"k".repeat(128),
			"k".repeat(129),
			"snow\u2603",
			...everyByte.flatMap((character) => [
				character,
				`${character}k`,
				`k${character}k`,
				`k${character}`,
			]),
		]

		const keyed = GENERATED_TOOLS.flatMap((tool) =>
			Option.match(published(tool, "idempotency_key"), {
				onNone: () => [],
				onSome: (schema) => [[tool.name, schema] as const],
			}),
		)
		expect(keyed.map(([name]) => name)).toEqual([
			"agents_createAgent",
			"artifacts_addDocument",
			"artifacts_createArtifact",
			"artifacts_publishArtifact",
			"artifacts_unpublishArtifact",
			"automationRuns_recover",
			"automationRuns_rerun",
			"automations_createAutomation",
			"automations_runAutomation",
			"automations_runWithInput",
			"environments_createEnvironment",
			"inbound_bindings_createMcpEventSubscription",
			"memoryStores_createMemoryStore",
			"sessions_createSession",
			"sessions_sendSessionEvents",
			"vaults_createVault",
			"webhooks_createWebhook",
			"webhooks_rotateWebhookSecret",
			"workspaces_createWorkspace",
		])
		for (const [name, schema] of keyed) {
			const accepts = Schema.is(
				importInputSchema({ type: "object", properties: { key: schema }, required: ["key"] }),
			)
			const disagreements = keys.filter(
				(key) => accepts({ key }) !== (apiAccepts(key) && headerCarries(key)),
			)
			expect([name, disagreements.map((key) => JSON.stringify(key))]).toEqual([name, []])
		}
	})

	it("publishes the path-segment rule in a form every validator can run", () => {
		const isSegment = (value: string) =>
			value.length > 0 &&
			value !== "." &&
			value !== ".." &&
			!value.includes("/") &&
			!value.includes("\\")
		const isValue = (value: string) => value.length > 0 && value !== "." && value !== ".."
		const pattern = new RegExp(PATH_SEGMENT_PATTERN, "u")
		const valuePattern = new RegExp(PATH_VALUE_PATTERN, "u")
		const values = [
			"",
			"...",
			".a.b",
			"a/b",
			"snow\u2603",
			...everyByte.flatMap((character) => [
				character,
				`${character}k`,
				`k${character}k`,
				`k${character}`,
				`.${character}`,
				`..${character}`,
				`${character}.`,
				`${character}..`,
			]),
		]
		expect(
			values.flatMap((value) =>
				pattern.test(value) === isSegment(value) ? [] : [JSON.stringify(value)],
			),
		).toEqual([])
		expect(
			values.flatMap((value) =>
				valuePattern.test(value) === isValue(value) ? [] : [JSON.stringify(value)],
			),
		).toEqual([])

		const pathParameters = GENERATED_TOOLS.flatMap((tool) =>
			Option.match(published(tool, "path"), {
				onNone: () => [],
				onSome: (schema) =>
					Object.entries(
						Schema.decodeUnknownSync(
							Schema.Struct({
								properties: Schema.Record(
									Schema.String,
									Schema.Union([
										Schema.Struct({ type: Schema.Literal("string"), pattern: Schema.String }),
										Schema.Struct({ type: Schema.Literal("integer") }),
									]),
								),
							}),
						)(schema).properties,
					).flatMap(([name, parameter]) =>
						parameter.type === "string" ? [{ name, pattern: parameter.pattern }] : [],
					),
			}),
		)
		expect(pathParameters.length).toBeGreaterThan(0)
		expect(
			new Set(
				pathParameters.map(
					({ name, pattern }) => `${name === "model_id" ? "model_id" : "other"} ${pattern}`,
				),
			),
		).toEqual(new Set([`model_id ${PATH_VALUE_PATTERN}`, `other ${PATH_SEGMENT_PATTERN}`]))
		expect(JSON.stringify(GENERATED_TOOLS)).not.toMatch(/\(\?<?[=!]/)
	})

	it("accepts exactly the artifact version numbers the API accepts, as integers", () => {
		const apiAccepts = (value: unknown) =>
			typeof value === "number" &&
			Option.isSome(Schema.decodeOption(ArtifactVersionFromString)(String(value)))
		const values = [1, 9, 10, 999_999_999, 0, -1, 1.5, 1_000_000_000, "1", "latest"]
		const tools = GENERATED_TOOLS.filter((tool) => tool.path.includes("{version}"))
		expect(tools.map((tool) => tool.name).sort()).toEqual([
			"artifacts_createArtifactLink",
			"artifacts_getArtifactFile",
			"artifacts_getArtifactVersion",
		])
		for (const tool of tools) {
			const accepts = Schema.is(importInputSchema(Option.getOrThrow(published(tool, "path"))))
			const disagreements = values.filter(
				(version) => accepts({ artifact_id: "art_1", version }) !== apiAccepts(version),
			)
			expect([tool.name, disagreements]).toEqual([tool.name, []])
		}
		expect([1, 999_999_999].every(apiAccepts)).toBe(true)
		expect([0, 1.5, 1_000_000_000, "1"].some(apiAccepts)).toBe(false)
	})

	it("publishes the artifact file path and content-type rules the API applies", () => {
		const emoji = String.fromCodePoint(0x1_f6_00)
		const rules = {
			path: {
				api: ArtifactPath,
				values: [
					"a.txt",
					"a/../b",
					"x".repeat(MAX_ARTIFACT_PATH_LENGTH),
					"x".repeat(MAX_ARTIFACT_PATH_LENGTH + 1),
					emoji.repeat(MAX_ARTIFACT_PATH_LENGTH),
					emoji.repeat(MAX_ARTIFACT_PATH_LENGTH + 1),
				],
			},
			content_type: {
				api: ArtifactContentType,
				values: [
					"plain",
					"ab",
					"a/b",
					"Text/HTML; charset=UTF-8",
					'video/mp4; codecs="avc1.42E01E"',
					"text/html\r\nx: y",
					`text/${String.fromCodePoint(0x1_7f)}tuff`,
					`text/${String.fromCodePoint(0x21_2a)}`,
					`x/${"a".repeat(MAX_ARTIFACT_CONTENT_TYPE_LENGTH - 2)}`,
					`x/${"a".repeat(MAX_ARTIFACT_CONTENT_TYPE_LENGTH - 1)}`,
				],
			},
		}
		const FileShape = Schema.Struct({
			properties: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
		})
		const FileItems = Schema.Struct({
			properties: Schema.Struct({
				body: Schema.Struct({
					properties: Schema.Struct({
						files: Schema.Struct({
							items: Schema.Union([FileShape, Schema.Struct({ anyOf: Schema.Array(FileShape) })]),
						}),
					}),
				}),
			}),
		})
		const uploads = GENERATED_TOOLS.flatMap((tool) =>
			Option.match(Schema.decodeUnknownOption(FileItems)(tool.inputSchema), {
				onNone: () => [],
				onSome: (schema) => {
					const items = schema.properties.body.properties.files.items
					return ("anyOf" in items ? items.anyOf : [items]).map(
						(shape) => [tool.name, shape.properties] as const,
					)
				},
			}),
		)
		expect(uploads.map(([name]) => name)).toEqual([
			"artifacts_createArtifact",
			"artifacts_createArtifact",
			"artifacts_createArtifactVersion",
			"artifacts_createArtifactVersion",
			"artifacts_createArtifactVersion",
		])
		for (const [name, properties] of uploads) {
			expect(properties["path"]?.["maxLength"]).toBe(MAX_ARTIFACT_PATH_LENGTH)
			expect(properties["content_type"]?.["pattern"]).toEqual(expect.any(String))
			for (const [field, { api, values }] of Object.entries(rules)) {
				const accepts = Schema.is(
					importInputSchema({
						type: "object",
						properties: { value: properties[field] ?? {} },
						required: ["value"],
					}),
				)
				const apiAccepts = Schema.is(api)
				const disagreements = values.filter((value) => accepts({ value }) !== apiAccepts(value))
				expect([name, field, disagreements]).toEqual([name, field, []])
			}
		}
		expect(Schema.is(ArtifactPath)(emoji.repeat(MAX_ARTIFACT_PATH_LENGTH))).toBe(true)
		expect(Schema.is(ArtifactPath)(emoji.repeat(MAX_ARTIFACT_PATH_LENGTH + 1))).toBe(false)
	})

	it.live("delivers a retry key to the API unchanged and refuses the rest before any call", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const client = yield* server.connect()
			const body = { name: "Assistant", model: "gpt-6.2-sol" }

			for (const idempotency_key of [" padded", "padded ", "line\nbreak", "caf\u00E9", ""]) {
				const refused = yield* callError(client, "agents_createAgent", { body, idempotency_key })
				expect(refused.error.type).toBe("invalid_request_error")
				expect(refused.error.message).toContain('["idempotency_key"]')
			}
			expect(server.apiRequests.length).toBe(0)

			for (const idempotency_key of ["k", "retry:1/a~b", "batch 42", "batch\t42", "a  b c"]) {
				const created = yield* callOk(client, "agents_createAgent", { body, idempotency_key })
				expect(server.apiRequests.at(-1)?.headers.get("idempotency-key")).toBe(idempotency_key)
				const retried = yield* callOk(client, "agents_createAgent", { body, idempotency_key })
				expect([idempotency_key, retried["id"]]).toEqual([idempotency_key, created["id"]])
			}
		}).pipe(Effect.scoped),
	)

	it.live("forwards the caller's credential to the API and holds none of its own", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer

			const client = yield* server.connect()
			yield* callOk(client, "environments_createEnvironment", { body: { name: "default" } })
			expect(server.apiRequests.at(-1)?.headers.get("authorization")).toBe(`Bearer ${TEST_API_KEY}`)

			const operations = server.apiRequests.length
			const stale = { authorization: "Bearer ck_stale_key" }
			for (const request of [
				listToolsRequest("/mcp", stale),
				callToolRequest("environments_createEnvironment", { body: { name: "default" } }, stale),
			]) {
				const refused = yield* server.fetch(request)
				expect(refused.status).toBe(401)
				expect(refused.headers.get("www-authenticate")).toBe("Bearer")
				expect(yield* Effect.promise(() => refused.json())).toEqual({
					type: "error",
					error: { type: "authentication_error", message: "Invalid or missing API key." },
				})
			}
			expect(server.apiRequests.length).toBe(operations)

			const stranger = yield* Effect.flip(
				Effect.flatMap(server.connect({ apiKey: "ck_stale_key" }), (client) => client.listTools()),
			)
			expect(stranger.reason).toMatchObject({ _tag: "HttpError", status: 401 })

			const accepted = yield* server.fetch(
				callToolRequest(
					"environments_createEnvironment",
					{ body: { name: "default" } },
					{ "x-api-key": TEST_API_KEY },
				),
			)
			expect(accepted.status).toBe(200)
			expect(accepted.headers.get("www-authenticate")).toBeNull()

			const unconfigured = {
				type: "error",
				error: { type: "service_unavailable", message: "API authentication is not configured." },
			}
			const routeMissing = {
				type: "error",
				error: { type: "not_found_error", message: "Route GET /v1/auth/verify not found." },
			}
			const answers: ReadonlyArray<readonly [string, () => Promise<Response>]> = [
				["unreachable", () => Promise.reject(new Error("unreachable"))],
				[
					"503 no key configured",
					() => Promise.resolve(Response.json(unconfigured, { status: 503 })),
				],
				["500", () => Promise.resolve(Response.json({}, { status: 500 }))],
				["429", () => Promise.resolve(Response.json({}, { status: 429 }))],
				[
					"404 from an API without the check",
					() => Promise.resolve(Response.json(routeMissing, { status: 404 })),
				],
				["200 that is not JSON", () => Promise.resolve(new Response("<html>"))],
				["200 that is not the API's", () => Promise.resolve(Response.json({}))],
				["200 with another type", () => Promise.resolve(Response.json({ type: "agent" }))],
			]
			for (const [label, answer] of answers) {
				const unverified = yield* server.fetch(
					listToolsRequest("/mcp", { authorization: `Bearer ${TEST_API_KEY}` }),
					{ fetch: answer },
				)
				expect([label, unverified.status]).toEqual([label, 503])
			}
		}).pipe(Effect.scoped),
	)

	it.live(
		"bounds credential verdict bodies and closes refused responses without tool dispatch",
		() =>
			Effect.gen(function* () {
				const server = yield* makeTestServer
				const headers = { authorization: "Bearer " + TEST_API_KEY }
				const operation = () =>
					callToolRequest("environments_createEnvironment", { body: { name: "denied" } }, headers)
				const verifying = '{"type":"authentication_verified"}'
				const send = (request: Request, response: () => Response) =>
					server.fetch(request, {
						fetch: async (input, init) => {
							const check = new Request(input, init)
							expect(new URL(check.url).pathname).toBe(CREDENTIAL_CHECK_PATH)
							expect(check.headers.get("authorization")).toBe(headers.authorization)
							return response()
						},
					})
				const exact = yield* send(
					listToolsRequest("/mcp", headers),
					() => new Response(verifying.padEnd(4096)),
				)
				expect(exact.status).toBe(200)

				for (const scenario of ["declared", "streamed", "unauthorized", "empty"] as const) {
					let pulls = 0
					let cancelled = 0
					const body = new ReadableStream<Uint8Array>(
						{
							pull: (controller) => {
								pulls += 1
								if (scenario === "empty") {
									if (pulls <= 4100) {
										controller.enqueue(new Uint8Array())
									} else {
										controller.enqueue(new TextEncoder().encode(verifying))
										controller.close()
									}
									return
								}
								controller.enqueue(new Uint8Array(4097))
							},
							cancel: () => {
								cancelled += 1
								return new Promise<void>(() => {})
							},
						},
						{ highWaterMark: 0 },
					)
					const response = yield* send(
						operation(),
						() =>
							new Response(body, {
								status: scenario === "unauthorized" ? 401 : 200,
								...(scenario === "declared" ? { headers: { "content-length": "4097" } } : {}),
							}),
					)
					expect(response.status).toBe(scenario === "unauthorized" ? 401 : 503)
					expect(pulls).toBe({ streamed: 1, declared: 0, unauthorized: 0, empty: 4097 }[scenario])
					expect(cancelled).toBe(1)
					expect(body.locked).toBe(false)
				}
				expect(server.apiRequests).toHaveLength(0)
			}).pipe(Effect.scoped),
	)

	it.live(
		"times out a bound credential request or body and aborts the binding",
		() =>
			Effect.gen(function* () {
				const server = yield* makeTestServer
				const verify = (phase: "headers" | "body") =>
					Effect.gen(function* () {
						let signal: AbortSignal | undefined
						const paths: Array<string> = []
						let cancelled = false
						const body = new ReadableStream<Uint8Array>({
							cancel: () => {
								cancelled = true
								return new Promise<void>(() => {})
							},
						})
						const response = yield* server.fetch(
							callToolRequest(
								"environments_createEnvironment",
								{ body: { name: "denied" } },
								{
									authorization: "Bearer " + TEST_API_KEY,
								},
							),
							{
								fetch: async (input, init) => {
									const check = new Request(input, init)
									signal = check.signal
									paths.push(new URL(check.url).pathname)
									return phase === "headers"
										? await new Promise<Response>(() => {})
										: new Response(body)
								},
							},
						)
						expect(response.status).toBe(503)
						expect(signal?.aborted).toBe(true)
						expect(cancelled).toBe(phase === "body")
						expect(paths).toEqual([CREDENTIAL_CHECK_PATH])
						expect(body.locked).toBe(false)
					})
				yield* Effect.all([verify("headers"), verify("body")], { concurrency: "unbounded" })
				expect(server.apiRequests).toHaveLength(0)
			}).pipe(Effect.scoped),
		12_000,
	)

	it.live("aborts credential verification when the MCP caller disconnects", () => {
		const caller = new AbortController()
		return Effect.gen(function* () {
			const server = yield* makeTestServer
			const bound = Promise.withResolvers<AbortSignal>()
			const paths: Array<string> = []
			const request = new Request(
				callToolRequest(
					"environments_createEnvironment",
					{ body: { name: "denied" } },
					{
						authorization: "Bearer " + TEST_API_KEY,
					},
				),
				{ signal: caller.signal },
			)
			const response = yield* Effect.forkChild(
				server.fetch(request, {
					fetch: async (input, init) => {
						const check = new Request(input, init)
						paths.push(new URL(check.url).pathname)
						bound.resolve(check.signal)
						return new Promise<Response>((_resolve, reject) => {
							check.signal.addEventListener("abort", () => reject(check.signal.reason), {
								once: true,
							})
						})
					},
				}),
			)
			const signal = yield* Effect.promise(() => bound.promise)
			caller.abort()
			const refused = yield* Fiber.join(response).pipe(Effect.timeout("1 second"))
			expect(refused.status).toBe(499)
			expect(signal.aborted).toBe(true)
			expect(paths).toEqual([CREDENTIAL_CHECK_PATH])
		}).pipe(Effect.scoped)
	})

	it.live("requires a credential on every route but the health check", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer

			for (const path of ["/mcp", "/mcp/", "/MCP", "/%6dcp", "//mcp", "/mcp/?x=1"]) {
				const anonymous = yield* server.fetch(listToolsRequest(path))
				expect([path, anonymous.status]).toEqual([path, 401])
				expect(anonymous.headers.get("www-authenticate")).toBe("Bearer")

				expect(anonymous.headers.get("cache-control")).toBe("no-store")

				const admitted = yield* server.fetch(
					listToolsRequest(path, { authorization: `Bearer ${TEST_API_KEY}` }),
				)
				expect([path, admitted.status]).toEqual([path, 200])
				expect(admitted.headers.get("cache-control")).toBe("no-store")
			}
			for (const authorization of ["Bearer", "Bearer ", "bearer", " "]) {
				const empty = yield* server.fetch(listToolsRequest("/mcp", { authorization }))
				expect([authorization, empty.status]).toEqual([authorization, 401])
			}
			expect(server.apiRequests.length).toBe(0)

			for (const path of ["/health", "/health?probe=1"]) {
				const health = yield* server.fetch(new Request(`${MCP_ORIGIN}${path}`))
				expect([path, health.status]).toEqual([path, 200])
				expect(health.headers.get("cache-control")).toBeNull()
			}
			const posted = yield* server.fetch(
				new Request(`${MCP_ORIGIN}/health`, { method: "POST", body: "x".repeat(1024) }),
			)
			expect(posted.status).toBe(401)

			for (const path of ["//", "//health", "//x/health", "/health/"]) {
				const anonymous = yield* server.fetch(new Request(`${MCP_ORIGIN}${path}`))
				expect([path, anonymous.status]).toEqual([path, 401])
			}
			const emptySegment = yield* server.fetch(
				new Request(`${MCP_ORIGIN}//`, { headers: { "x-api-key": TEST_API_KEY } }),
			)
			expect(emptySegment.status).toBe(404)

			const unknown = yield* server.fetch(new Request(`${MCP_ORIGIN}/v1/agents`))
			expect(unknown.status).toBe(401)
			const unknownWithKey = yield* server.fetch(
				new Request(`${MCP_ORIGIN}/v1/agents`, { headers: { "x-api-key": TEST_API_KEY } }),
			)
			expect(unknownWithKey.status).toBe(404)
		}).pipe(Effect.scoped),
	)

	it.live("takes no repository token: a model would have to write it", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const client = yield* server.connect()
			const refused = yield* callError(client, "sessions_createSession", {
				body: {
					agent: { type: "agent", id: "agent_1", version: 1 },
					environment_id: "env_1",
					resources: [
						{
							type: "github_repository",
							url: "https://github.com/acme/api",
							authorization_token: "ghp_written_by_a_model",
						},
					],
				},
			})
			expect(refused.error.type).toBe("invalid_request_error")
			expect(refused.error.message).toContain("authorization_token")
			expect(server.apiRequests.length).toBe(0)
		}).pipe(Effect.scoped),
	)

	it.live("answers an invalid call with its first error, however many it contains", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const invalidBlocks = Array.from({ length: 50_000 }, () => 1)
			const request = callToolRequest(
				"sessions_sendSessionEvents",
				{
					path: { session_id: "sess_1" },
					body: { events: [{ type: "user.message", content: invalidBlocks }] },
				},
				{ authorization: `Bearer ${TEST_API_KEY}` },
			)
			const response = yield* server.fetch(request)
			const text = yield* Effect.promise(() => response.text())
			expect(text).toContain("invalid_request_error")
			expect(text).toContain("content")
			expect(text.length).toBeLessThan(2000)
			expect(server.apiRequests.length).toBe(0)
		}).pipe(Effect.scoped),
	)

	it.live("says a write's outcome is unknown when the API gives no usable reply", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const brokenBody = () =>
				new ReadableStream<Uint8Array>({
					start: (controller) => {
						controller.error(new Error("connection reset"))
					},
				})
			const replies: ReadonlyArray<readonly [string, () => Promise<Response>]> = [
				["no connection", () => Promise.reject(new Error("unreachable"))],
				["body lost", () => Promise.resolve(new Response(brokenBody(), { status: 201 }))],
				["empty body", () => Promise.resolve(new Response("", { status: 201 }))],
				["not JSON", () => Promise.resolve(new Response("<html>", { status: 201 }))],
				["not an object", () => Promise.resolve(new Response("[1,2]", { status: 200 }))],
				["foreign error", () => Promise.resolve(new Response("{}", { status: 502 }))],
			]
			const authorization = `Bearer ${TEST_API_KEY}`
			for (const [label, reply] of replies) {
				const outcome = (request: Request) =>
					server.fetch(request, afterCredentialCheck(reply)).pipe(
						Effect.flatMap((response) => Effect.promise(() => response.text())),
						Effect.map((text) => [label, text.includes('"isError":true'), text] as const),
					)
				const write = yield* outcome(
					callToolRequest(
						"environments_createEnvironment",
						{ body: { name: "default" } },
						{ authorization },
					),
				)
				expect(write.slice(0, 2)).toEqual([label, true])
				expect(write[2]).toContain("whether this call took effect is unknown")
				expect(write[2]).not.toContain("idempotency_key")

				const read = yield* outcome(
					callToolRequest(
						"environments_getEnvironment",
						{ path: { environment_id: "env_1" } },
						{ authorization },
					),
				)
				expect(read.slice(0, 2)).toEqual([label, true])
				expect(read[2]).toContain("Retrying is safe")
			}
		}).pipe(Effect.scoped),
	)

	it.effect("uses one deadline for API headers and body after MCP admission", () => {
		const requests = (["headers", "accepted write", "read", "caller abort"] as const).map(
			(phase) => ({ phase, caller: new AbortController() }),
		)
		return Effect.gen(function* () {
			const clock = yield* Clock.Clock
			const server = yield* Effect.acquireRelease(Effect.sync(makeMcpWebHandler), (handler) =>
				Effect.promise(handler.dispose),
			)
			for (const { phase, caller } of requests) {
				const started = Promise.withResolvers<AbortSignal>()
				const reading = Promise.withResolvers<void>()
				const headers = Promise.withResolvers<Response>()
				yield* Effect.addFinalizer(() => Effect.sync(() => caller.abort()))
				let sent = 0
				let pulled = 0
				let cancelled = 0
				const body = new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							pulled += 1
							if (pulled === 1) {
								controller.enqueue(new TextEncoder().encode('{"type":"environment",'))
								return
							}
							reading.resolve()
							return new Promise<void>(() => {})
						},
						cancel() {
							cancelled += 1
							return new Promise<void>(() => {})
						},
					},
					{ highWaterMark: 0 },
				)
				const request = new Request(
					callToolRequest(
						phase === "read" ? "environments_getEnvironment" : "environments_createEnvironment",
						phase === "read"
							? { path: { environment_id: "env_1" } }
							: { body: { name: "default" } },
						{ authorization: `Bearer ${TEST_API_KEY}` },
					),
					{ signal: caller.signal },
				)
				const binding = Context.make(ApiBinding, {
					fetch: (input, init) => {
						if (isCredentialCheck(input)) {
							return Promise.resolve(Response.json({ type: "authentication_verified" }))
						}
						sent += 1
						started.resolve(new Request(input, init).signal)
						return headers.promise
					},
				}).pipe(Context.add(Clock.Clock, clock))
				const pending = yield* Effect.forkChild(
					Effect.promise(() => server.handler(request, binding)),
				)
				const signal = yield* Effect.promise(() => started.promise)
				yield* TestClock.adjust("40 seconds")
				expect(signal.aborted).toBe(false)
				if (phase !== "headers") {
					headers.resolve(new Response(body, { status: phase === "read" ? 200 : 201 }))
					yield* Effect.promise(() => reading.promise)
				}
				if (phase === "caller abort") {
					caller.abort()
				} else {
					yield* TestClock.adjust("20 seconds")
				}
				const response = yield* TestClock.withLive(
					Fiber.join(pending).pipe(Effect.timeout("1 second")),
				).pipe(Effect.orDie)
				const text = yield* Effect.promise(() => response.text())
				if (phase === "caller abort") {
					expect(response.status).toBe(499)
				} else {
					expect(text).toContain('"isError":true')
					expect(text).toContain(
						{
							headers: "whether this call took effect is unknown",
							"accepted write": "accepted this call",
							read: "Retrying is safe",
						}[phase],
					)
				}
				expect(signal.aborted).toBe(true)
				expect(cancelled).toBe(phase === "headers" ? 0 : 1)
				expect(body.locked).toBe(false)
				expect(sent).toBe(1)
			}
		}).pipe(Effect.scoped)
	})

	it.live("traverses a full store through bounded memory tool pages", () =>
		Effect.gen(function* () {
			const rows = Schema.decodeUnknownEffect(Schema.toCodecJson(Schema.Array(MemoryIndexEntry)))
			const date = "2026-01-01T00:00:00.000Z"
			const entries = yield* rows(
				Array.from({ length: 1000 }, (_, index) => ({
					id: `mem_${String(index).padStart(32, "0")}`,
					path: `/${String(index).padStart(4, "0")}-${'"'.repeat(250)}`,
					content_sha256: "a".repeat(64),
					content_size_bytes: 1,
					created_at: date,
					updated_at: date,
				})),
			)
			const virtualStore = { id: Option.none<string>() }
			const server = yield* makeTestServer.pipe(
				Effect.provideService(MemoryIndexInTest, (index) => ({
					...index,
					waitFor: (ref, where, opts) =>
						ref.id === Option.getOrUndefined(virtualStore.id)
							? Effect.succeed({ entries, layout_version: 1 })
							: index.waitFor(ref, where, opts),
				})),
			)
			const client = yield* server.connect()
			const created = yield* callOk(client, "memoryStores_createMemoryStore", {
				body: { name: "Full store" },
			})
			expect(typeof created.id).toBe("string")
			if (typeof created.id !== "string") {
				return yield* Effect.die("Missing store ID")
			}
			const path = { memory_store_id: created.id }
			yield* callOk(client, "memoryStores_createMemory", {
				path,
				body: { path: "/seed.md", content: "seed" },
			})
			virtualStore.id = Option.some(created.id)
			const pageCodec = Schema.Struct({
				data: Schema.Array(Schema.Struct({ path: Schema.String })),
				next_page: Schema.NullOr(Schema.String),
			})
			const readPage = Schema.decodeUnknownEffect(pageCodec)
			const encountered: Array<string> = []
			let page: string | null = null
			let bytes = 0
			for (let count = 0; count < 10; count++) {
				const body: unknown = yield* callOk(client, "memoryStores_listMemories", {
					path,
					query: { limit: 100, ...(page === null ? {} : { page }) },
				})
				const decoded: typeof pageCodec.Type = yield* readPage(body)
				const wire = JSON.stringify(body)
				expect(wire.length).toBeLessThan(200_000)
				bytes += new TextEncoder().encode(wire).length
				expect(decoded.data).toHaveLength(100)
				encountered.push(...decoded.data.map(({ path }) => path))
				page = decoded.next_page
				expect(page === null).toBe(count === 9)
			}
			expect(bytes).toBeGreaterThan(500_000)
			expect(encountered).toEqual(entries.map(({ path }) => path))
		}).pipe(Effect.scoped),
	)

	it.live("rejects oversized results with a hint tailored to the tool", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const headers = { authorization: `Bearer ${TEST_API_KEY}` }
			const result = (name: string, args: Argument, payload: string, status = 200) =>
				server
					.fetch(
						callToolRequest(name, args, headers),
						afterCredentialCheck(() =>
							Promise.resolve(Response.json({ data: [payload] }, { status })),
						),
					)
					.pipe(Effect.flatMap((response) => Effect.promise(() => response.text())))

			const large = "x".repeat(250_000)
			const list = yield* result("sessions_listEvents", { path: { session_id: "sess_1" } }, large)
			expect(list).toContain('"isError":true')
			expect(list).toContain("invalid_request_error")
			expect(list).toContain("Call again with a smaller limit.")
			expect(list).not.toContain(large)

			const narrow = yield* result(
				"environments_getEnvironment",
				{ path: { environment_id: "env_1" } },
				large,
			)
			expect(narrow).toContain('"isError":true')
			expect(narrow).toContain("Use a narrower request.")

			const write = yield* result(
				"environments_createEnvironment",
				{ body: { name: "default" } },
				large,
				201,
			)
			expect(write).toContain('"isError":true')
			expect(write).toContain("response_too_large")
			expect(write).toContain(
				"The API accepted the request. Read the resource to confirm the result before retrying.",
			)
			expect(write).not.toContain("Use a narrower request.")

			const small = "y".repeat(150_000)
			const success = yield* result(
				"sessions_listEvents",
				{ path: { session_id: "sess_1" } },
				small,
			)
			expect(success).not.toContain('"isError":true')
			expect(success).toContain(small)
		}).pipe(Effect.scoped),
	)

	it.live("counts the result limit in UTF-16 across split UTF-8 characters", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const headers = { authorization: `Bearer ${TEST_API_KEY}` }
			const prefix = '{"data":"'
			const value = "🌱".repeat(99_994) + "x"
			const exact = `${prefix}${value}"}`
			expect(exact.length).toBe(200_000)
			const encoder = new TextEncoder()
			const result = (payload: string) => {
				const bytes = encoder.encode(payload)
				const split = prefix.length + 2
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(bytes.subarray(0, split))
						controller.enqueue(bytes.subarray(split))
						controller.close()
					},
				})
				return server
					.fetch(
						callToolRequest("sessions_listEvents", { path: { session_id: "sess_1" } }, headers),
						afterCredentialCheck(() => Promise.resolve(new Response(stream))),
					)
					.pipe(Effect.flatMap((response) => Effect.promise(() => response.text())))
			}
			const accepted = yield* result(exact)
			expect(accepted).toContain(value)
			expect(accepted).not.toContain('"isError":true')
			const oversize = yield* result(`${exact} `)
			expect(oversize).toContain("200000-character limit")
			expect(oversize).toContain("Call again with a smaller limit.")
			expect(oversize.length).toBeLessThan(5000)
		}).pipe(Effect.scoped),
	)

	it.live("releases oversized streams even when upstream cancellation hangs or fails", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const headers = { authorization: `Bearer ${TEST_API_KEY}` }
			const request = () =>
				callToolRequest("environments_createEnvironment", { body: { name: "default" } }, headers)
			const encoder = new TextEncoder()
			const result = (reply: Response) =>
				server
					.fetch(
						request(),
						afterCredentialCheck(() => Promise.resolve(reply)),
					)
					.pipe(Effect.flatMap((response) => Effect.promise(() => response.text())))
			for (const status of [201, 409]) {
				const payload = encoder.encode(
					'{"type":"error","error":{"type":"conflict_error","message":"' + "x".repeat(200_001),
				)
				let pulls = 0
				let canceled = false
				const stream = new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							pulls += 1
							if (pulls === 1) {
								controller.enqueue(payload)
							} else {
								controller.enqueue(encoder.encode('"}}'))
								controller.close()
							}
						},
						cancel() {
							canceled = true
							return status === 201
								? new Promise<void>(() => {})
								: Promise.reject(new Error("upstream cancellation failed"))
						},
					},
					{ highWaterMark: 0 },
				)
				const text = yield* result(new Response(stream, { status }))
				expect(pulls).toBe(1)
				expect(canceled).toBe(true)
				expect(stream.locked).toBe(false)
				expect(text.length).toBeLessThan(5000)
				expect(text).toContain(
					status === 201
						? "The API accepted the request"
						: "whether this call took effect is unknown",
				)
			}

			const smallError = yield* result(
				Response.json(
					{ type: "error", error: { type: "conflict_error", message: "Already configured." } },
					{ status: 409 },
				),
			)
			expect(smallError).toContain("conflict_error")
			expect(smallError).toContain("Already configured.")

			let pulledPrefix = false
			const broken = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						if (!pulledPrefix) {
							pulledPrefix = true
							controller.enqueue(encoder.encode('{"data":'))
						} else {
							controller.error(new Error("connection dropped while reading"))
						}
					},
				},
				{ highWaterMark: 0 },
			)
			const interruptedWrite = yield* result(new Response(broken, { status: 201 }))
			expect(interruptedWrite).toContain("whether this call took effect is unknown")
			expect(broken.locked).toBe(false)
		}).pipe(Effect.scoped),
	)

	it.live("substitutes every declared path parameter, whatever its name", () =>
		Effect.gen(function* () {
			const urls: Array<string> = []
			const handler = makeToolHandler(
				HttpClient.make((request, url) => {
					urls.push(url.pathname)
					return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})))
				}).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://api.test"))),
				{
					name: "things_getPart",
					title: "Get a part",
					description: "Get a part",
					method: "GET",
					path: "/v1/things/{thing-id}/parts/{part.id}",
					readOnly: true,
					idempotent: true,
					destructive: false,
					inputSchema: {
						type: "object",
						properties: {
							path: {
								type: "object",
								properties: { "thing-id": { type: "string" }, "part.id": { type: "string" } },
								required: ["thing-id", "part.id"],
								additionalProperties: false,
							},
						},
						required: ["path"],
						additionalProperties: false,
					},
				},
			)
			yield* handler({ path: { "thing-id": "t 1", "part.id": "$&" } })
			expect(urls).toEqual(["/v1/things/t%201/parts/%24%26"])
		}),
	)

	it.live("sends each call to the API bound to its own request", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const reached: Array<string> = []
			const binding = (label: string) => ({
				fetch: ((input, init) => {
					reached.push(`${label} ${isCredentialCheck(input) ? "credential check" : "operation"}`)
					return server.apiFetch(input, init)
				}) satisfies typeof globalThis.fetch,
			})
			for (const label of ["first", "second"]) {
				const response = yield* server.fetch(
					callToolRequest(
						"environments_createEnvironment",
						{ body: { name: "default" } },
						{ authorization: `Bearer ${TEST_API_KEY}` },
					),
					binding(label),
				)
				expect(response.status).toBe(200)
			}
			expect(reached).toEqual([
				"first credential check",
				"first operation",
				"second credential check",
				"second operation",
			])
		}).pipe(Effect.scoped),
	)

	it.live("bounds the request body before parsing it", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const authorization = `Bearer ${TEST_API_KEY}`
			const oversized = JSON.stringify({ pad: "x".repeat(MAX_MCP_BODY_BYTES) })

			const declared = yield* server.fetch(
				listToolsRequest(
					"/mcp",
					{ authorization, "content-length": String(oversized.length) },
					oversized,
				),
			)
			expect(declared.status).toBe(413)

			const undeclared = yield* server.fetch(listToolsRequest("/mcp", { authorization }, oversized))
			expect(undeclared.status).toBe(413)
			expect(undeclared.headers.get("cache-control")).toBe("no-store")

			const atTheLimit = yield* server.fetch(
				listToolsRequest("/mcp", { authorization }, LIST_TOOLS.padEnd(MAX_MCP_BODY_BYTES, " ")),
			)
			expect(atTheLimit.status).toBe(200)
			expect(server.apiRequests.length).toBe(0)

			expect(MAX_MCP_BODY_BYTES).toBeGreaterThanOrEqual(
				Math.max(MAX_AGENT_BODY_BYTES, MAX_EVENTS_BODY_BYTES, MAX_REQUEST_BODY_BYTES) + 64 * 1024,
			)
			const client = yield* server.connect()
			const largest = yield* callOk(client, "agents_createAgent", {
				body: {
					name: "Assistant",
					model: "gpt-6.2-sol",
					system: "\u{1F600}".repeat(MAX_AGENT_SYSTEM_LENGTH / 2),
				},
			})
			expect(largest["type"]).toBe("agent")

			expect(MAX_MCP_BODY_BYTES).toBeGreaterThanOrEqual(MAX_ARTIFACT_BODY_BYTES + 64 * 1024)
			const escaped = `${String.fromCodePoint(0x5c)}u0436`.repeat(MAX_INLINE_FILE_BYTES / 2)
			const files = Array.from(
				{ length: MAX_INLINE_TOTAL_BYTES / MAX_INLINE_FILE_BYTES },
				(_, index) => `{"path":"f${index}.txt","content":"${escaped}"}`,
			)
			const upload = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"artifacts_createArtifact","arguments":{"body":{"name":"A","files":[${files.join(",")}]}},"_meta":${JSON.stringify(CLIENT_META)}}}`
			expect(upload.length).toBeGreaterThan(MAX_INLINE_TOTAL_BYTES * 2.9)
			const template = callToolRequest("artifacts_createArtifact", {}, { authorization })
			const uploaded = yield* server.fetch(
				new Request(template.url, { method: "POST", headers: template.headers, body: upload }),
			)
			expect(uploaded.status).toBe(200)
			const uploadedText = yield* Effect.promise(() => uploaded.text())
			expect(uploadedText).toContain(`"total_bytes":${MAX_INLINE_TOTAL_BYTES}`)
		}).pipe(Effect.scoped),
	)

	it.live("serves only the stateless protocol revision", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			const legacy = yield* Effect.result(server.connect({ protocol: McpProtocol.v2025_11_25 }))
			expect(legacy._tag).toBe("Failure")
		}).pipe(Effect.scoped),
	)
})
