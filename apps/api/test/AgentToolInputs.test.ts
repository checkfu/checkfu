import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type { AgentTool } from "@checkfu/domain/Mcp/McpServers"
import * as ConfigProvider from "effect/ConfigProvider"
import { declaredMcpServers, declaredTools } from "../src/Http/AgentToolInputs.ts"
import { makeMcpNetwork } from "../src/Connection/McpDestination.ts"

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

describe("MCP destination admission", () => {
	const server = (url: string) => ({ type: "url" as const, name: "operator", url })
	it.effect.each([
		"http://169.254.169.254/",
		"http://10.0.0.1/",
		"https://tools.customer.internal/mcp",
		"https://2130706433/mcp",
		"http://localhost:8080/mcp",
	])("refuses %s in hosted mode before saving", (url) =>
		Effect.gen(function* () {
			const failure = yield* Effect.flip(
				declaredMcpServers([server(url)]).pipe(Effect.annotateLogs("request_id", "req_test")),
			)
			expect(JSON.stringify(failure)).toContain("MCP server needs a public HTTPS address")
		}),
	)
	it.effect("permits the existing HTTP loopback form in local workerd only", () =>
		Effect.gen(function* () {
			const saved = [server("http://127.0.0.1:8080/mcp"), server("https://mcp.vendor.example/mcp")]
			expect((yield* declaredMcpServers(saved)).servers).toEqual(saved)
			const failure = yield* Effect.flip(
				declaredMcpServers([server("https://192.168.3.3/mcp")]).pipe(
					Effect.annotateLogs("request_id", "req_test"),
				),
			)
			expect(JSON.stringify(failure)).toContain("MCP server needs a public HTTPS address")
		}).pipe(
			Effect.provideService(
				ConfigProvider.ConfigProvider,
				ConfigProvider.fromUnknown({ CHECKFU_WEBHOOK_LOCAL_RUNTIME: "local-workerd" }),
			),
		),
	)
})

it("checks every MCP network destination and refuses HTTP redirects", async () => {
	const seen: Array<{ address: string; redirect: string | undefined }> = []
	const network = makeMcpNetwork(async (input, init) => {
		seen.push({ address: String(input), redirect: init?.redirect })
		return new Response(null, { status: 302, headers: { location: "https://other.example/mcp" } })
	}, false)
	await expect(network("https://169.254.169.254/mcp")).rejects.toThrow("public HTTPS address")
	expect(seen).toEqual([])
	await expect(network("https://vendor.example/mcp", { redirect: "follow" })).rejects.toThrow(
		"redirected",
	)
	expect(seen).toEqual([{ address: "https://vendor.example/mcp", redirect: "manual" }])
})
