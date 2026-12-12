import { describe, expect, it } from "vitest"
import { mcpPermission } from "../src/Pi/PiActions.ts"
import { builtinPermission, builtinToolOf } from "../src/Protocol/BuiltinTools.ts"

const reads = { name: "search", annotations: { readOnlyHint: true } }
const writes = { name: "save", annotations: { readOnlyHint: false, destructiveHint: false } }
const wipes = { name: "wipe", annotations: { destructiveHint: true } }
const bare = { name: "bare" }
const catalog = { name: "docs", catalog: true }
const elsewhere = { name: "docs", catalog: false }
const toolset = { type: "mcp_toolset", mcp_server_name: "docs" } as const

describe("an MCP tool's permission with no policy", () => {
	it("runs a read-only tool from a catalog server without asking", () => {
		expect(mcpPermission([toolset], catalog, reads)).toEqual({
			permission: "allow",
			source: "annotation",
		})
		expect(mcpPermission([], catalog, reads)).toEqual({ permission: "allow", source: "annotation" })
	})

	it("asks before the same tool from any other server, and before every other catalog tool", () => {
		for (const tool of [reads, writes, wipes, bare]) {
			expect(mcpPermission([toolset], elsewhere, tool), tool.name).toEqual({
				permission: "ask",
				source: "default",
			})
		}
		for (const tool of [writes, wipes, bare]) {
			expect(mcpPermission([toolset], catalog, tool), tool.name).toEqual({
				permission: "ask",
				source: "default",
			})
		}
	})

	it("never loosens a configured policy for a catalog read", () => {
		const asking = { permission_policy: { type: "always_ask" } } as const
		expect(mcpPermission([{ ...toolset, default_config: asking }], catalog, reads)).toEqual({
			permission: "ask",
			source: "default",
		})
		expect(
			mcpPermission([{ ...toolset, configs: [{ name: "search", ...asking }] }], catalog, reads),
		).toEqual({ permission: "ask", source: "configured" })
		expect(
			mcpPermission([{ ...toolset, default_config: { enabled: false } }], catalog, reads),
		).toBeNull()
	})
})

describe("send_channel_message's permission", () => {
	it("asks by default, with or without an agent toolset, until a policy allows it", () => {
		const asks = { server: "builtin", tool: "send_channel_message", permission: "ask" }
		expect(builtinToolOf(undefined, "send_channel_message")).toEqual(asks)
		expect(builtinToolOf({}, "send_channel_message")).toEqual(asks)
		expect(builtinToolOf(undefined, "bash")).toBeUndefined()
		expect(
			builtinPermission(
				{ tools: { send_channel_message: { policy: "always_allow" } } },
				"send_channel_message",
			),
		).toBe("allow")
		expect(
			builtinPermission(
				{ tools: { send_channel_message: { enabled: false } } },
				"send_channel_message",
			),
		).toBeNull()
	})
})
