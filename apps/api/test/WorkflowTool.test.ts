import {
	DEFAULT_WORKSPACE_ID,
	MAX_AUTOMATION_TOOL_OUTPUT_BYTES,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type { OpenApiToolset } from "@checkfu/sdk/Schemas"
import type { WorkflowToolRequest } from "@checkfu/domain/Automation"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	makeAutomationTool,
	previewAutomationOpenApiRequest,
} from "../src/Workflow/AutomationTool.ts"
import { makeAutomationHttp } from "../src/Workflow/AutomationHttp.ts"
import { sessionAutomationScriptTool } from "../src/Workflow/SessionAutomationPermissions.ts"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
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
			{
				mcpList: dispatch,
				mcpCall: dispatch,
				apiCall: dispatch,
				apiCallWithFixedHeaders: dispatch,
			},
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

it.effect("names the credential to reconnect when its sign-in no longer works", () =>
	Effect.gen(function* () {
		const credential = { vault_id: "vault_fixture", credential_id: "cred_fixture" }
		const refusal = "This credential's OAuth tokens no longer work."
		let reconnect = true
		const http = yield* makeAutomationHttp({
			hasCredential: () => Effect.succeed(true),
			send: () =>
				Effect.succeed({ ok: false, message: refusal, ...(reconnect ? { reconnect } : {}) }),
		})
		const send = Effect.flip(
			http.send({
				call_id: "run/http",
				workspace_id: WorkspaceId.make("ws_workflow"),
				request: { url: "https://tools.example.com/", method: "GET", headers: [], credential },
			}),
		)
		const ended = yield* send
		expect(ended.error_type).toBe("http_credential_reconnect_required")
		expect(ended.message).toContain("Credential cred_fixture needs to be reconnected")
		expect(ended.retryable).toBeUndefined()
		reconnect = false
		expect(yield* send).toMatchObject({ error_type: "http_failed", retryable: true })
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
					apiCallWithFixedHeaders: () => Effect.die("Unexpected fixed headers"),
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

it.effect("rejects a mismatching fixed OpenAPI header before preview or dispatch", () =>
	Effect.gen(function* () {
		const calls: Array<string> = []
		let legacyCalls = 0
		const sent: Array<string | null> = []
		const vault = makeVaultApi(
			{
				read: (credentialId) => ({
					token: "fixture-credential",
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: ["https://tools.example.com/inventory"] },
						send: {
							type: "header",
							name: credentialId === "collision" ? "X-Api-Version" : "Authorization",
							value: "{token}",
						},
					},
				}),
				ended: () => false,
			},
			async (input) => {
				sent.push((input as Request).headers.get("x-api-version"))
				return Response.json({})
			},
		)
		const tools = makeAutomationTool(
			{
				mcpList: () => Effect.die("Unexpected MCP list"),
				mcpCall: () => Effect.die("Unexpected MCP call"),
				apiCall: () =>
					Effect.sync(() => {
						legacyCalls++
						return { ok: false, message: "Unexpected legacy OpenAPI call." }
					}),
				apiCallWithFixedHeaders: (_vault, credential, outgoing, expected, key, limit) =>
					Effect.promise(async () => {
						calls.push(key)
						if (key === "run/old-worker") {
							throw new Error("The private method is unavailable.")
						}
						return vault(credential, outgoing, undefined, undefined, limit, expected)
					}),
			},
			() => Effect.succeed(true),
		)
		const request = {
			target: {
				type: "openapi",
				url: "https://tools.example.com/",
				operation: {
					name: "read_inventory",
					description: "Read the inventory.",
					method: "get",
					path: "/inventory",
					parameters: [
						{
							name: "x-api-version",
							in: "header",
							required: true,
							style: "simple",
							explode: false,
						},
					],
					input_schema: {
						properties: { headers: { properties: { "x-api-version": { const: "fixture-v1" } } } },
					},
				},
			},
			vault_id: "vault_fixture",
			credential_id: "cred_fixture",
			arguments: { headers: { "x-api-version": "fixture-v2" } },
		} satisfies WorkflowToolRequest
		const preview = yield* Effect.result(previewAutomationOpenApiRequest(request))
		const execution = yield* Effect.result(
			tools.call({ call_id: "run/fixed", workspace_id: DEFAULT_WORKSPACE_ID, request }),
		)
		expect({ preview, execution, calls }).toMatchObject({
			preview: { _tag: "Failure", failure: { error_type: "tool_arguments_invalid" } },
			execution: { _tag: "Failure", failure: { error_type: "tool_arguments_invalid" } },
			calls: [],
		})
		const correct = { ...request, arguments: { headers: { "x-api-version": "fixture-v1" } } }
		expect(yield* previewAutomationOpenApiRequest(correct)).toMatchObject({
			header_names: ["x-api-version", "accept"],
		})
		expect(
			yield* tools.call({
				call_id: "run/correct",
				workspace_id: DEFAULT_WORKSPACE_ID,
				request: correct,
			}),
		).toEqual({ output: { status: 200, body: {} } })
		expect(
			yield* Effect.flip(
				tools.call({
					call_id: "run/collision",
					workspace_id: DEFAULT_WORKSPACE_ID,
					request: { ...correct, credential_id: "collision" },
				}),
			),
		).toMatchObject({ error_type: "tool_fixed_header_refused" })
		expect(
			yield* Effect.flip(
				tools.call({
					call_id: "run/old-worker",
					workspace_id: DEFAULT_WORKSPACE_ID,
					request: correct,
				}),
			),
		).toMatchObject({ error_type: "tool_failed" })
		const legacy = makeAutomationTool(
			{
				mcpList: () => Effect.die("Unexpected MCP list"),
				mcpCall: () => Effect.die("Unexpected MCP call"),
				apiCall: () =>
					Effect.sync(() => {
						legacyCalls++
						return { ok: false, message: "Unexpected legacy OpenAPI call." }
					}),
			},
			() => Effect.succeed(true),
		)
		expect(
			yield* Effect.flip(
				legacy.call({
					call_id: "run/legacy",
					workspace_id: DEFAULT_WORKSPACE_ID,
					request: correct,
				}),
			),
		).toMatchObject({ error_type: "tool_failed" })
		expect(sent).toEqual(["fixture-v1"])
		expect(legacyCalls).toBe(0)
		expect(calls).toEqual(["run/correct", "run/collision", "run/old-worker"])
		const jsonHeader = {
			...correct,
			target: {
				...correct.target,
				operation: {
					...correct.target.operation,
					parameters: correct.target.operation.parameters.map((parameter) => ({
						...parameter,
						style: "json" as const,
					})),
				},
			},
		}
		expect(yield* previewAutomationOpenApiRequest(jsonHeader)).toMatchObject({
			header_names: ["x-api-version", "accept"],
		})
		expect(
			yield* tools.call({
				call_id: "run/json",
				workspace_id: DEFAULT_WORKSPACE_ID,
				request: jsonHeader,
			}),
		).toEqual({ output: { status: 200, body: {} } })
		expect(sent).toEqual(["fixture-v1", '"fixture-v1"'])
	}).pipe(Effect.provide(TestRuntimeContext)),
)

it.effect("builds a scoped OpenAPI request and refuses invalid path and query arguments", () =>
	Effect.gen(function* () {
		const dispatched: Array<ReadonlyArray<unknown>> = []
		const tools = makeAutomationTool(
			{
				mcpList: () => Effect.die("Unexpected MCP list"),
				mcpCall: () => Effect.die("Unexpected MCP call"),
				apiCallWithFixedHeaders: () => Effect.die("Unexpected fixed headers"),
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
	const limited = {
		...configuration,
		tools: [
			{
				type: "mcp_toolset",
				mcp_server_name: credential.mcp_server_name,
				configs: [
					{ match: "prefix", name: "get_", permission_policy: { type: "always_allow" } },
					{ match: "exclude", name: "get_secret" },
				],
			},
		],
	} as const
	expect(
		sessionAutomationScriptTool(configuration, limited, credential, "get_status"),
	).toBeDefined()
	expect(
		sessionAutomationScriptTool(configuration, limited, credential, "get_secret"),
	).toBeUndefined()
	expect(
		sessionAutomationScriptTool(limited, configuration, credential, "get_secret"),
	).toBeUndefined()
})
