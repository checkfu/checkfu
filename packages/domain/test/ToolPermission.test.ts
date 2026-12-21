import { describe, expect, it } from "@effect/vitest"
import { configuredToolPermission } from "../src/Mcp/ToolPermission.ts"

const readOnly = { default_config: { permission_policy: { type: "allow_read_only" } } } as const

describe("configured tool permission", () => {
	it("shows the same family approval and default exception as the session", () => {
		const tools = {
			configs: [
				{ match: "prefix", name: "get", permission_policy: { type: "always_allow" } },
				{ match: "exclude", name: "getSecret" },
			],
		} as const
		expect(configuredToolPermission(tools, "getInvoice")).toBe("allow")
		expect(configuredToolPermission(tools, "getSecret")).toBe("ask")
	})
	it.each([
		["get", "allow"],
		["head", "allow"],
		["post", "ask"],
		["delete", "ask"],
		[undefined, "read_only"],
	] as const)("under allow_read_only, method %s shows %s", (method, shown) => {
		expect(configuredToolPermission(readOnly, "op", method)).toBe(shown)
	})

	it.each([
		["get", "read", "allow"],
		["get", "write", "ask"],
		["post", "write", "ask"],
		["delete", "destructive", "ask"],
		["get", undefined, "ask"],
	] as const)("with no policy, a %s operation labelled %s shows %s", (method, effect, shown) => {
		expect(configuredToolPermission(undefined, "op", method, effect)).toBe(shown)
		expect(configuredToolPermission({ default_config: {} }, "op", method, effect)).toBe(shown)
	})

	it("never loosens a configured policy for a read", () => {
		const asking = { default_config: { permission_policy: { type: "always_ask" } } } as const
		expect(configuredToolPermission(asking, "op", "get", "read")).toBe("ask")
		expect(configuredToolPermission(readOnly, "op", "get", "write")).toBe("ask")
		expect(configuredToolPermission(undefined, "tool")).toBe("ask")
	})

	it("keeps the two existing policies and disabled tools", () => {
		expect(
			configuredToolPermission(
				{ default_config: { permission_policy: { type: "always_allow" } } },
				"op",
				"post",
			),
		).toBe("allow")
		expect(configuredToolPermission({ default_config: {} }, "op", "get")).toBe("ask")
		expect(
			configuredToolPermission(
				{ default_config: { ...readOnly.default_config, enabled: false } },
				"op",
				"get",
			),
		).toBeNull()
	})
})
