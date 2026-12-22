// @vitest-environment happy-dom
import type { JsonAgent } from "@checkfu/sdk/client"
import { BrowserHost } from "effect/ui/html"
import { fireEvent, waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { AgentPage } from "../src/pages/Agent.ts"
import { mountView, stubApi, type } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it("refreshes the Agent after a draft and publish without an uncovered query write", async () => {
	const at = "2026-12-11T00:00:00Z"
	const id = "agent_reporter"
	let current: JsonAgent = {
		id,
		type: "agent",
		metadata: {},
		draft: null,
		harness: "pi",
		name: "Reporter",
		version: 1,
		model: { id: "fixture-model" },
		system: "Original",
		description: null,
		mcp_servers: [],
		skills: [],
		subagents: null,
		tools: [],
		created_at: at,
		updated_at: at,
		archived_at: null,
	}
	const system = "Publish me"
	using warn = vi.spyOn(console, "warn")
	stubApi(({ method, path }) => {
		if (path === "/auth/session") {
			return {
				status: 204,
				body: null,
				headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-dashboard-scope" },
			}
		}
		if (path.startsWith("/v1/agents/" + id)) {
			if (method === "POST") {
				current = !path.endsWith("/publish")
					? { ...current, draft: { base_version: 1, updated_at: at, changes: { system } } }
					: { ...current, system, version: current.version + 1, draft: null }
			}
			return { body: current }
		}
		return { body: { data: [], next_page: null } }
	})
	const page = await mountView("/agents/" + id, (container) =>
		BrowserHost.mountEffect(
			AgentPage,
			{ _tag: "AgentDetail", params: { id }, search: {} },
			container,
		),
	)
	try {
		const press = async (name: string) =>
			fireEvent.click(await page.findByRole("button", { name }, { timeout: 10_000 }))
		await press("Edit")
		await type(
			await page.findByLabelText<HTMLTextAreaElement>("System prompt", {}, { timeout: 10_000 }),
			system,
		)
		await press("Save draft")
		await page.findByText("Unpublished draft")
		expect(current.version).toBe(1)
		expect(page.container.textContent).toContain("Original")
		await press("Edit")
		await press("Publish")
		await waitFor(() => expect(page.queryByText("Unpublished draft")).toBeNull(), {
			timeout: 10_000,
		})
		await page.findByText(system)
		expect(current.version).toBe(2)
		expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("dashboard/WriteAgent"))
	} finally {
		await page.unmount()
	}
}, 30_000)
