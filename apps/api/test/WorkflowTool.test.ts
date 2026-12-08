import {
	DEFAULT_WORKSPACE_ID,
	MAX_AUTOMATION_TOOL_OUTPUT_BYTES,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type { OpenApiToolset } from "@checkfu/sdk/Schemas"
import type { WorkflowToolRequest } from "@checkfu/domain/Automation/WorkflowTool.external"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeAutomationTool } from "../src/Workflow/AutomationTool.ts"
import { makeAutomationHttp } from "../src/Workflow/AutomationHttp.ts"
import { sessionAutomationScriptTool } from "../src/Workflow/SessionAutomationPermissions.ts"
import { TestRuntimeContext } from "./helpers/ApiHarness.ts"

it.effect("does not dispatch workflow requests without an available workspace credential", () =>
	Effect.gen(function* () {
		const workspace_id = WorkspaceId.make("ws_workflow")
		const credential = { vault_id: "vault_fixture", credential_id: "cred_fixture" }
		const hasCredential = (workspace: string, pair: typeof credential) => {
			expect(workspace).toBe(workspace_id)
			expect(pair).toMatchObject(credential)
			return Effect.succeed(false)
		}
		const dispatch = () => Effect.die("Unexpected outbound workflow request")
		const tools = makeAutomationTool(
			{ mcpList: dispatch, mcpCall: dispatch, apiCall: dispatch },
			hasCredential,
		)
		const http = yield* makeAutomationHttp({ hasCredential, send: dispatch })
		const toolRefusal = yield* Effect.flip(
			tools.call({
				call_id: "run/tool",
				workspace_id,
				request: {
					...credential,
					target: { type: "mcp", url: "https://tools.example.com/mcp", name: "echo" },
					arguments: {},
				},
			}),
		)
		expect(toolRefusal.error_type).toBe("tool_credential_unavailable")
		const httpRefusal = yield* Effect.flip(
			http.send({
				call_id: "run/http",
				workspace_id,
				request: { url: "https://tools.example.com/", method: "POST", headers: [], credential },
			}),
		)
		expect(httpRefusal.error_type).toBe("http_credential_unavailable")
	}).pipe(Effect.provide(TestRuntimeContext)),
)

it.effect(
	"preserves uncertainty for a dispatched MCP write and keeps explicit refusals distinct",
	() =>
		Effect.gen(function* () {
			const dispatched: Array<string> = []
			const tools = makeAutomationTool(
				{
					mcpList: () =>
						Effect.succeed({
							ok: true,
							tools: [{ name: "create_issue", description: "Create an issue.", inputSchema: {} }],
						}),
					mcpCall: (_vault, _credential, _name, _url, _tool, _input, callId) => {
						dispatched.push(callId)
						if (callId === "run/lost-rpc") {
							return Effect.die(new Error("Private relay disconnected"))
						}
						return Effect.succeed({
							ok: false,
							kind: "connection",
							message: "The tool did not return a result.",
							...(callId === "run/lost-reply" ? { unconfirmed: true } : {}),
						})
					},
					apiCall: () => Effect.die("Unexpected OpenAPI call"),
				},
				() => Effect.succeed(true),
			)
			const request = {
				target: { type: "mcp", url: "https://tools.example.com/mcp", name: "create_issue" },
				vault_id: "vault_fixture",
				credential_id: "cred_fixture",
				arguments: { title: "An issue" },
			} satisfies WorkflowToolRequest
			for (const call_id of ["run/lost-rpc", "run/lost-reply"]) {
				const outcome = yield* Effect.flip(
					tools.call({ call_id, workspace_id: DEFAULT_WORKSPACE_ID, request }),
				)
				expect(outcome).toMatchObject({
					error_type: "tool_outcome_unconfirmed",
					message:
						"Check the tool destination to confirm whether the previous request took effect.",
				})
			}
			const refused = yield* Effect.flip(
				tools.call({ call_id: "run/refused", workspace_id: DEFAULT_WORKSPACE_ID, request }),
			)
			expect(refused.error_type).toBe("tool_failed")
			expect(dispatched).toEqual(["run/lost-rpc", "run/lost-reply", "run/refused"])
		}).pipe(Effect.provide(TestRuntimeContext)),
)

it.effect("builds a scoped OpenAPI request and refuses invalid path and query arguments", () =>
	Effect.gen(function* () {
		const dispatched: Array<ReadonlyArray<unknown>> = []
		const tools = makeAutomationTool(
			{
				mcpList: () => Effect.die("Unexpected MCP list"),
				mcpCall: () => Effect.die("Unexpected MCP call"),
				apiCall: (vault, credential, request, key, authorization, limit) =>
					Effect.sync(() => {
						dispatched.push([vault, credential, request, key, authorization, limit])
						if (key === "run/large") {
							return { ok: false, message: "The response was too large.", too_large: true }
						}
						return {
							ok: true,
							status: 200,
							content_type: "application/json",
							location: null,
							body: '{"state":"open"}',
						}
					}),
			},
			() => Effect.succeed(true),
		)
		const request = {
			target: {
				type: "openapi",
				url: "https://tools.example.com/v1",
				operation: {
					name: "get_issue",
					description: "Read an issue.",
					method: "get",
					path: "/issues/{id}",
					parameters: [{ name: "id", in: "path", required: true, style: "simple", explode: false }],
					input_schema: {},
				},
			},
			vault_id: "vault_fixture",
			credential_id: "cred_fixture",
			arguments: { path: { id: 42 } },
		} satisfies WorkflowToolRequest
		expect(
			yield* tools.call({ call_id: "run/get", workspace_id: DEFAULT_WORKSPACE_ID, request }),
		).toEqual({
			output: { status: 200, body: { state: "open" } },
		})
		expect(dispatched).toEqual([
			[
				"vault_fixture",
				"cred_fixture",
				{
					method: "GET",
					url: "https://tools.example.com/v1/issues/42",
					headers: [
						[
							"accept",
							"application/json, text/*;q=0.9, application/*;q=0.8, application/octet-stream;q=0",
						],
					],
				},
				"run/get",
				undefined,
				MAX_AUTOMATION_TOOL_OUTPUT_BYTES,
			],
		])
		const refused = yield* Effect.flip(
			tools.call({
				call_id: "run/invalid",
				workspace_id: DEFAULT_WORKSPACE_ID,
				request: {
					...request,
					arguments: { path: { id: "../secret" } },
				},
			}),
		)
		expect(refused.error_type).toBe("tool_arguments_invalid")
		const conflictingQuery = yield* Effect.flip(
			tools.call({
				call_id: "run/conflicting-query",
				workspace_id: DEFAULT_WORKSPACE_ID,
				request: {
					...request,
					target: {
						...request.target,
						operation: {
							...request.target.operation,
							parameters: [
								...request.target.operation.parameters,
								{ name: "filter", in: "query", required: false, style: "form", explode: true },
								{ name: "page", in: "query", required: false, style: "form", explode: false },
							],
						},
					},
					arguments: { ...request.arguments, query: { filter: { page: "unexpected" } } },
				},
			}),
		)
		expect(conflictingQuery.error_type).toBe("tool_arguments_invalid")
		expect(dispatched).toHaveLength(1)
		const overflow = yield* Effect.flip(
			tools.call({ call_id: "run/large", workspace_id: DEFAULT_WORKSPACE_ID, request }),
		)
		expect(overflow.error_type).toBe("tool_result_too_large")
		expect(dispatched).toHaveLength(2)
	}).pipe(Effect.provide(TestRuntimeContext)),
)

it("keeps Automation management out of Session follow-up OpenAPI tools", () => {
	const credential = {
		mcp_server_name: "status",
		vault_id: "vlt_fixture",
		credential_id: "vcrd_fixture",
	}
	const resolve = (base_url: string, path: string) => {
		const toolset: OpenApiToolset = {
			type: "openapi_toolset",
			name: credential.mcp_server_name,
			base_url,
			operations: [
				{
					name: "update_record",
					description: "Update one record.",
					method: "post",
					path,
					parameters: [
						{ name: "resource", in: "path", required: true, style: "simple", explode: false },
					],
					input_schema: {},
				},
			],
			default_config: { permission_policy: { type: "always_allow" } },
		}
		const configuration = { mcp_servers: [], tools: [toolset] }
		return sessionAutomationScriptTool(configuration, configuration, credential, "update_record")
	}
	const base = "https://tools.example.com/v1/"
	expect(resolve(base, "/automations")).toBeUndefined()
	expect(resolve(base, "/{resource}")).toBeUndefined()
	expect(resolve(base, "/issues/{resource}")).toBeDefined()
})

it("keeps managed Automation runs out of Session follow-up MCP tools", () => {
	const credential = {
		mcp_server_name: "operations",
		vault_id: "vlt_fixture",
		credential_id: "vcrd_fixture",
	}
	const configuration = {
		mcp_servers: [
			{
				type: "url" as const,
				name: credential.mcp_server_name,
				url: "https://tools.example.com/mcp",
			},
		],
		tools: [
			{
				type: "mcp_toolset" as const,
				mcp_server_name: credential.mcp_server_name,
				default_config: { permission_policy: { type: "always_allow" as const } },
			},
		],
	}
	expect(
		sessionAutomationScriptTool(configuration, configuration, credential, "automationRuns_rerun"),
	).toBeUndefined()
	expect(
		sessionAutomationScriptTool(configuration, configuration, credential, "get_status"),
	).toBeDefined()
})
