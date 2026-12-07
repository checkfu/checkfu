import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type { AgentTool } from "@checkfu/domain/Mcp/McpServers"
import { declaredTools } from "../src/Http/AgentToolInputs.ts"

const readOnly = { permission_policy: { type: "allow_read_only" } } as const
const operation = {
	name: "list",
	description: "List items.",
	method: "get",
	path: "/items",
	parameters: [],
	input_schema: { type: "object", properties: {} },
} as const

describe("agent tool inputs", () => {
	it.effect.each<readonly [string, AgentTool]>([
		["an MCP default", { type: "mcp_toolset", mcp_server_name: "docs", default_config: readOnly }],
		[
			"an MCP tool",
			{ type: "mcp_toolset", mcp_server_name: "docs", configs: [{ name: "search", ...readOnly }] },
		],
		[
			"an OpenAPI default",
			{
				type: "openapi_toolset",
				name: "api",
				base_url: "https://api.example.com",
				operations: [operation],
				default_config: readOnly,
			},
		],
	])("refuses allow_read_only on %s until the harnesses support it", ([, tool]) =>
		Effect.gen(function* () {
			const failure = yield* Effect.flip(
				declaredTools([tool], ["docs"]).pipe(Effect.annotateLogs("request_id", "req_test")),
			)
			expect(JSON.stringify(failure)).toContain(
				"allow_read_only permission policy is not available",
			)
		}),
	)

	it.effect("keeps accepting the two existing policies", () =>
		Effect.gen(function* () {
			const tools: ReadonlyArray<AgentTool> = [
				{
					type: "mcp_toolset",
					mcp_server_name: "docs",
					default_config: { permission_policy: { type: "always_allow" } },
					configs: [{ name: "delete", permission_policy: { type: "always_ask" } }],
				},
			]
			expect((yield* declaredTools(tools, ["docs"])).tools).toEqual(tools)
		}),
	)
})
