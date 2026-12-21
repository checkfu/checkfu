import { describe, expect, it } from "vitest"
import { mcpPermission } from "../src/Pi/PiActions.ts"
import { continuationOf } from "../src/Pi/PiMcp.ts"
import { builtinPermission, builtinToolOf, canPrewarm } from "../src/Protocol/BuiltinTools.ts"

const reads = { name: "search", annotations: { readOnlyHint: true } }
const writes = { name: "save", annotations: { readOnlyHint: false, destructiveHint: false } }
const wipes = { name: "wipe", annotations: { destructiveHint: true } }
const bare = { name: "bare" }
const catalog = { name: "docs", catalog: true }
const elsewhere = { name: "docs", catalog: false }
const toolset = { type: "mcp_toolset", mcp_server_name: "docs" } as const

describe("connector approval rules", () => {
	const allow = { permission_policy: { type: "always_allow" } } as const
	const ask = { permission_policy: { type: "always_ask" } } as const
	const tools = [
		{
			...toolset,
			default_config: ask,
			configs: [
				{ name: "save", match: "prefix", ...allow },
				{ name: "save_secret", match: "prefix", ...ask },
				{ name: "save_draft", match: "exclude" },
				{ name: "save_secret_copy", ...allow },
				{ name: "save_other", enabled: false },
			],
		},
	] as const
	it("uses exact policies, exclusions and the longest prefix before defaults", () => {
		expect(mcpPermission(tools, elsewhere, { name: "save_file" })).toEqual({
			permission: "allow",
			source: "configured",
			permissionRule: { name: "save", match: "prefix" },
		})
		expect(mcpPermission(tools, elsewhere, { name: "save_draft" })).toEqual({
			permission: "ask",
			source: "default",
			permissionRule: { name: "save_draft", match: "exclude" },
		})
		expect(mcpPermission(tools, elsewhere, { name: "save_secret_key" })?.permission).toBe("ask")
		expect(mcpPermission(tools, elsewhere, { name: "save_secret_copy" })?.permission).toBe("allow")
		expect(mcpPermission(tools, elsewhere, { name: "save_other" })).toBeNull()
		expect(mcpPermission(tools, elsewhere, reads)?.permission).toBe("ask")
	})
	it("never expands a saved literal name into an approval", () => {
		expect(
			mcpPermission([{ ...toolset, configs: [{ name: "save*", ...allow }] }], elsewhere, writes)
				?.permission,
		).toBe("ask")
	})
})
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

describe("the answers a person's result gives an MCP call paused for input", () => {
	const one = { input_requests: { seat: { method: "elicitation/create" } }, request_state: "s1" }
	const two = {
		input_requests: {
			seat: { method: "elicitation/create" },
			meal: { method: "elicitation/create" },
		},
	}
	it("takes one elicitation result for a server that asked one thing", () => {
		expect(
			continuationOf(one, JSON.stringify({ action: "accept", content: { seat: "12A" } })),
		).toEqual({
			inputResponses: { seat: { action: "accept", content: { seat: "12A" } } },
			requestState: "s1",
		})
	})
	it("takes results keyed as the server keyed its requests, and declines a key left out", () => {
		expect(continuationOf(two, JSON.stringify({ seat: { action: "cancel" } }))).toEqual({
			inputResponses: { seat: { action: "cancel" }, meal: { action: "decline" } },
		})
	})
	it("declines every request for text that is not a result, or no answer", () => {
		expect(continuationOf(one, "window please").inputResponses).toEqual({
			seat: { action: "decline" },
		})
		expect(continuationOf(two, undefined).inputResponses).toEqual({
			seat: { action: "decline" },
			meal: { action: "decline" },
		})
	})
})

it("prewarms only at the configured time for an allowed command", () => {
	expect(canPrewarm(undefined, "bash")).toBe(true)
	expect(canPrewarm(undefined, "process_start")).toBe(true)
	expect(canPrewarm(undefined, "read")).toBe(false)
	expect(canPrewarm(undefined)).toBe(false)
	expect(canPrewarm({ prewarm: "never" }, "bash")).toBe(false)
	expect(canPrewarm({ prewarm: "at_turn_start" }, "bash")).toBe(false)
	expect(canPrewarm({ prewarm: "at_turn_start" })).toBe(true)
	expect(canPrewarm({ prewarm: "at_turn_start", default: { enabled: false } })).toBe(false)
	expect(canPrewarm({ tools: { bash: { policy: "always_ask" } } }, "bash")).toBe(false)
	expect(canPrewarm({ tools: { process_start: { enabled: false } } }, "process_start")).toBe(false)
})
