import { describe, expect, it } from "vitest"
import { browserExtension } from "../src/Pi/PiBrowser.ts"
import {
	browserPermission,
	browserToolOf,
	browserToolsetOf,
	enabledBrowserTools,
	liveViewOf,
} from "../src/Protocol/BrowserTools.ts"
import type { BrowserToolsetConfig } from "../src/Protocol/BrowserTools.ts"

const toolset = (rest: Omit<BrowserToolsetConfig, "type"> = {}): BrowserToolsetConfig => ({
	type: "browser_toolset",
	...rest,
})

describe("browser toolset", () => {
	it("is off unless the agent declares it", () => {
		expect(browserToolsetOf([{ type: "agent_toolset" }])).toBeUndefined()
		expect(enabledBrowserTools(undefined)).toEqual([])
		expect(browserPermission(undefined, "browser")).toBeNull()
		expect(browserToolOf(undefined, "request_browser_handoff")).toBeUndefined()
	})

	it("runs the browser without asking by default and always asks for a handoff", () => {
		const declared = browserToolsetOf([{ type: "agent_toolset" }, toolset()])
		expect(enabledBrowserTools(declared)).toEqual(["browser", "request_browser_handoff"])
		expect(browserPermission(declared, "browser")).toBe("allow")
		expect(browserToolOf(declared, "browser")).toBeUndefined()
		expect(browserToolOf(declared, "request_browser_handoff")).toEqual({
			server: "builtin",
			tool: "request_browser_handoff",
			permission: "ask",
		})
		expect(browserToolOf(declared, "bash")).toBeUndefined()
	})

	it("keeps a handoff asking even when its policy says always_allow", () => {
		const declared = toolset({
			default_config: { permission_policy: { type: "always_allow" } },
			configs: [{ name: "request_browser_handoff", permission_policy: { type: "always_allow" } }],
		})
		expect(browserPermission(declared, "request_browser_handoff")).toBe("ask")
	})

	it("lets a named config override the default for one tool", () => {
		const asks = toolset({ default_config: { permission_policy: { type: "always_ask" } } })
		expect(browserPermission(asks, "browser")).toBe("ask")
		const mixed = toolset({
			default_config: { enabled: false },
			configs: [{ name: "browser", enabled: true }],
		})
		expect(enabledBrowserTools(mixed)).toEqual(["browser"])
		const noHandoff = toolset({ configs: [{ name: "request_browser_handoff", enabled: false }] })
		expect(enabledBrowserTools(noHandoff)).toEqual(["browser"])
		expect(browserToolOf(noHandoff, "request_browser_handoff")).toBeUndefined()
	})

	it("offers tools that say there is no browser on a deployment without the bindings", async () => {
		const extension = browserExtension(["browser", "request_browser_handoff"], undefined)
		expect(extension.tools?.map((tool) => tool.name)).toEqual([
			"browser",
			"request_browser_handoff",
		])
		for (const tool of extension.tools ?? []) {
			const result = await tool.execute({}, {} as never, {} as never)
			expect(result).toMatchObject({ isError: true })
		}
		expect(browserExtension(["browser"], undefined).tools).toHaveLength(1)
	})
})

describe("browser live view", () => {
	it("shows nothing when the browser never started or has closed", () => {
		expect(liveViewOf(undefined)).toEqual({ tabs: [], expires_in_ms: 0 })
		expect(liveViewOf({ targets: [], expiresInMs: 300_000 })).toEqual({
			tabs: [],
			expires_in_ms: 0,
		})
	})

	it("shows the pages the agent used, not the blank first tab or workers", () => {
		const view = liveViewOf({
			expiresInMs: 300_000,
			targets: [
				{ targetId: "blank", url: "https://live/blank", pageUrl: "about:blank", type: "page" },
				{
					targetId: "worker",
					url: "https://live/worker",
					pageUrl: "https://shop.test/sw.js",
					type: "service_worker",
				},
				{
					targetId: "shop",
					url: "https://live/shop",
					pageUrl: "https://shop.test/",
					title: "Shop",
					type: "page",
				},
			],
		})
		expect(view).toEqual({
			tabs: [
				{ id: "shop", url: "https://live/shop", page_url: "https://shop.test/", title: "Shop" },
			],
			expires_in_ms: 300_000,
		})
	})

	it("shows the blank tab when it is the only one, so a person can still take over", () => {
		expect(
			liveViewOf({
				expiresInMs: 1000,
				targets: [{ targetId: "blank", url: "https://live/blank", pageUrl: "about:blank" }],
			}).tabs.map((tab) => tab.id),
		).toEqual(["blank"])
	})
})
