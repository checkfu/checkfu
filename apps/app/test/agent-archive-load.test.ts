// @vitest-environment happy-dom
import type { JsonAgent } from "@checkfu/sdk/client"
import { BrowserHost } from "effect/ui/html"
import { fireEvent } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { AgentPage } from "../src/pages/Agent.ts"
import { mountView, stubApi } from "./native-dom.ts"

const chunk = vi.hoisted(() => ({ missing: true }))
vi.mock("../src/resource-writes-api.ts", async (original) => {
	if (chunk.missing) {
		throw new Error("Failed to fetch dynamically imported module")
	}
	return original()
})

afterEach(() => vi.unstubAllGlobals())

const at = "2026-12-11T00:00:00Z"
const id = "agent_reporter"
const reporter: JsonAgent = {
	id,
	type: "agent",
	metadata: {},
	draft: null,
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
const signedIn = {
	status: 204,
	body: null,
	headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-dashboard-scope" },
}

it("says that nothing was archived when the archive code cannot load and archives on the next try", async () => {
	let current = reporter
	const archives: Array<string> = []
	stubApi(({ method, path }) => {
		if (path === "/auth/session") {
			return signedIn
		}
		if (!path.startsWith("/v1/agents/" + id)) {
			return { body: { data: [], next_page: null } }
		}
		if (method === "POST") {
			archives.push(path)
			current = { ...current, archived_at: at }
		}
		return { body: current }
	})
	const page = await mountView("/agents/" + id, (container) =>
		BrowserHost.mountEffect(
			AgentPage,
			{ _tag: "AgentDetail", params: { id }, search: {} },
			container,
		),
	)
	const press = async (name: string) =>
		fireEvent.click(await page.findByRole("button", { name }, { timeout: 10_000 }))
	try {
		await press("Archive")
		await press("Archive agent")
		await page.findByText("Could not load the archive action. Nothing was archived. Try again.")
		expect(archives).toEqual([])
		chunk.missing = false
		await press("Archive")
		await press("Archive agent")
		await page.findByText("Archived", {}, { timeout: 10_000 })
		expect(archives).toHaveLength(1)
		expect(page.container.textContent).not.toContain("Could not load the archive action")
	} finally {
		await page.unmount()
	}
}, 30_000)
