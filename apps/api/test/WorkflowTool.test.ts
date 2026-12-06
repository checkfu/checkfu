import { MAX_AUTOMATION_TOOL_OUTPUT_BYTES } from "@checkfu/sdk/Schemas"
import type { WorkflowToolRequest } from "@checkfu/domain/Automation/WorkflowTool.external"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeAutomationTool } from "../src/Workflow/AutomationTool.ts"
import { TestRuntimeContext } from "./helpers/ApiHarness.ts"

it.effect(
	"preserves uncertainty for a dispatched MCP write and keeps explicit refusals distinct",
	() =>
		Effect.gen(function* () {
			const dispatched: Array<string> = []
			const tools = makeAutomationTool({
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
			})
			const request = {
				target: { type: "mcp", url: "https://tools.example.com/mcp", name: "create_issue" },
				vault_id: "vault_fixture",
				credential_id: "cred_fixture",
				arguments: { title: "An issue" },
			} satisfies WorkflowToolRequest
			for (const call_id of ["run/lost-rpc", "run/lost-reply"]) {
				const outcome = yield* Effect.flip(tools.call({ call_id, request }))
				expect(outcome).toMatchObject({
					error_type: "tool_outcome_unconfirmed",
					message:
						"Check the tool destination to confirm whether the previous request took effect.",
				})
			}
			const refused = yield* Effect.flip(tools.call({ call_id: "run/refused", request }))
			expect(refused.error_type).toBe("tool_failed")
			expect(dispatched).toEqual(["run/lost-rpc", "run/lost-reply", "run/refused"])
		}).pipe(Effect.provide(TestRuntimeContext)),
)

it.effect("builds a scoped OpenAPI request and refuses invalid path and query arguments", () =>
	Effect.gen(function* () {
		const dispatched: Array<ReadonlyArray<unknown>> = []
		const tools = makeAutomationTool({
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
		})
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
		expect(yield* tools.call({ call_id: "run/get", request })).toEqual({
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
		const overflow = yield* Effect.flip(tools.call({ call_id: "run/large", request }))
		expect(overflow.error_type).toBe("tool_result_too_large")
		expect(dispatched).toHaveLength(2)
	}).pipe(Effect.provide(TestRuntimeContext)),
)
