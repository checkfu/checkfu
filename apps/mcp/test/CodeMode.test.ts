import { describe, expect, it } from "vitest"
import {
	CODE_MODE_TOOLS,
	findMatchingOperation,
	makeCodeModeMcp,
	normalizeApiPath,
} from "../src/CodeMode.ts"
import { GENERATED_TOOLS } from "../src/generated/Tools.ts"

describe("Code Mode MCP (search, execute_read, execute_write, message)", () => {
	it("exposes its 4 tools with total descriptor payload under 6 KB", () => {
		expect(CODE_MODE_TOOLS.map((t) => t.name)).toEqual([
			"search",
			"execute_read",
			"execute_write",
			"message",
		])
		expect(CODE_MODE_TOOLS[0]?.readOnly).toBe(true)
		expect(CODE_MODE_TOOLS[1]?.readOnly).toBe(true)
		expect(CODE_MODE_TOOLS[2]?.readOnly).toBe(false)

		const bytes = new TextEncoder().encode(JSON.stringify(CODE_MODE_TOOLS)).byteLength
		expect(bytes).toBeLessThan(6 * 1024)
	})

	it("searches Forge-generated OpenAPI endpoints and returns compact descriptors", () => {
		const mcp = makeCodeModeMcp(GENERATED_TOOLS, async () => ({ status: 200, body: {} }))
		const results = mcp.search({ query: "session", method: "POST", limit: 5 })
		expect(results.total).toBeGreaterThan(0)
		expect(results.total).toBeLessThanOrEqual(5)
		expect(results.endpoints.every((e) => e.method === "POST")).toBe(true)
		expect(results.endpoints.every((e) => !("inputSchema" in e))).toBe(true)
	})

	it("permits GET/HEAD on execute_read and strictly rejects writes", async () => {
		const called: Array<{ readonly method: string; readonly path: string }> = []
		const mcp = makeCodeModeMcp(GENERATED_TOOLS, async (call) => {
			called.push({ method: call.method, path: call.path })
			return { status: 200, body: { ok: true } }
		})

		const ok = await mcp.executeRead({
			calls: [{ method: "GET", path: "/v1/sessions", query: { limit: 10 } }],
		})
		expect(ok).toEqual([{ method: "GET", path: "/v1/sessions", status: 200, body: { ok: true } }])

		for (const writeMethod of ["POST", "PUT", "PATCH", "DELETE"]) {
			await expect(
				mcp.executeRead({ calls: [{ method: writeMethod, path: "/v1/sessions" }] }),
			).rejects.toThrow(/execute_read refuses non-read method/)
		}
		expect(called).toEqual([{ method: "GET", path: "/v1/sessions" }])
	})

	it("enforces declared { method, path }[] manifest at runtime on execute_write before issuing any call", async () => {
		const called: Array<{ readonly method: string; readonly path: string }> = []
		const mcp = makeCodeModeMcp(GENERATED_TOOLS, async (call) => {
			called.push({ method: call.method, path: call.path })
			return { status: 201, body: { id: "sess_1" } }
		})

		// Allowed when declared explicitly.
		const created = await mcp.executeWrite({
			endpoints: [{ method: "POST", path: "/v1/sessions" }],
			calls: [{ method: "POST", path: "/v1/sessions", body: { agent: "agnt_1" } }],
		})
		expect(created).toEqual([
			{ method: "POST", path: "/v1/sessions", status: 201, body: { id: "sess_1" } },
		])
		expect(called).toHaveLength(1)

		// Blocked if second call in batch is undeclared -> ZERO calls in that batch execute!
		await expect(
			mcp.executeWrite({
				endpoints: [{ method: "POST", path: "/v1/sessions" }],
				calls: [
					{ method: "POST", path: "/v1/sessions", body: { agent: "agnt_1" } },
					{ method: "DELETE", path: "/v1/sessions/sess_1" },
				],
			}),
		).rejects.toThrow(/Undeclared write call blocked/)
		expect(called).toHaveLength(1)

		// Path traversal blocked even if disguised.
		await expect(
			mcp.executeWrite({
				endpoints: [{ method: "POST", path: "/v1/sessions" }],
				calls: [{ method: "POST", path: "/v1/sessions/../agents" }],
			}),
		).rejects.toThrow(/non-canonical API path/)
		expect(called).toHaveLength(1)
	})

	it("rejects backslash traversal, encoded path delimiters/dots, semicolons, control characters, and non-canonical URLs", async () => {
		const called: Array<{ readonly method: string; readonly path: string }> = []
		const mcp = makeCodeModeMcp(GENERATED_TOOLS, async (call) => {
			called.push({ method: call.method, path: call.path })
			return { status: 200, body: { ok: true } }
		})

		const badPaths = [
			String.raw`/v1/agents/x\..\..\sessions`,
			String.raw`/v1/agents/x\..\..\..\internal`,
			"/v1/agents/foo%2fbar",
			"/v1/agents/foo%2Fbar",
			"/v1/agents/foo%5cbar",
			"/v1/agents/foo%5Cbar",
			"/v1/agents/%2e%2e/sessions",
			"/v1/agents/x%2e/y",
			"/v1/agents/%2E",
			"/v1/agents/foo;bar=1",
			"/v1/agents/foo%3bbar=1",
			"/v1/agents/foo%3Bbar=1",
			"/v1/agents/foo%00bar",
			"/v1/agents/foo\u0000bar",
			"/v1/agents/foo\nbar",
			"/v1/agents/foo bar",
		]

		for (const badPath of badPaths) {
			expect(
				() => normalizeApiPath(badPath),
				`normalizeApiPath(${JSON.stringify(badPath)})`,
			).toThrow(/Invalid or non-canonical API path/)
			await expect(
				mcp.executeRead({ calls: [{ method: "GET", path: badPath }] }),
				`executeRead(${JSON.stringify(badPath)})`,
			).rejects.toThrow(/Invalid or non-canonical API path/)
			await expect(
				mcp.executeWrite({
					endpoints: [{ method: "POST", path: badPath }],
					calls: [{ method: "POST", path: badPath }],
				}),
				`executeWrite(${JSON.stringify(badPath)})`,
			).rejects.toThrow(/Invalid or non-canonical API path/)
		}
		expect(called).toEqual([])
	})

	it("matches catalog operation templates by preferring literal segments over wildcards regardless of order", () => {
		const catalog = [
			{ method: "DELETE", path: "/v1/api-keys/{api_key_id}" },
			{ method: "POST", path: "/v1/automations/{automation_id}" },
			{ method: "POST", path: "/v1/automations/test" },
			{ method: "GET", path: "/v1/{section}/items" },
			{ method: "GET", path: "/v1/agents/{item_id}" },
		] as const

		expect(findMatchingOperation(catalog, "DELETE", "/v1/api-keys/key_123")).toEqual({
			method: "DELETE",
			path: "/v1/api-keys/{api_key_id}",
		})
		expect(findMatchingOperation(catalog, "POST", "/v1/automations/test")).toEqual({
			method: "POST",
			path: "/v1/automations/test",
		})
		expect(findMatchingOperation(catalog, "POST", "/v1/automations/auto_123")).toEqual({
			method: "POST",
			path: "/v1/automations/{automation_id}",
		})
		// Equal literal count tie-breaks left-to-right (earlier literal beats earlier wildcard).
		expect(findMatchingOperation(catalog, "GET", "/v1/agents/items")).toEqual({
			method: "GET",
			path: "/v1/agents/{item_id}",
		})
	})
})
