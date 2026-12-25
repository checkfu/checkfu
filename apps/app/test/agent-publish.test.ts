// @vitest-environment happy-dom
import type { JsonAgent } from "@checkfu/sdk/client"
import { BrowserHost } from "effect/ui/html"
import { fireEvent, waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { AgentPage } from "../src/pages/Agent.ts"
import { mountView, stubApi, type } from "./native-dom.ts"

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
const openAgent = async () => {
	const page = await mountView("/agents/" + id, (container) =>
		BrowserHost.mountEffect(
			AgentPage,
			{ _tag: "AgentDetail", params: { id }, search: {} },
			container,
		),
	)
	const press = async (name: string) =>
		fireEvent.click(await page.findByRole("button", { name }, { timeout: 10_000 }))
	const instructions = () =>
		page.findByLabelText<HTMLTextAreaElement>("System prompt", {}, { timeout: 10_000 })
	return { page, press, instructions }
}

it("refreshes the Agent after a draft and publish without an uncovered query write", async () => {
	let current = reporter
	const system = "Publish me"
	using warn = vi.spyOn(console, "warn")
	stubApi(({ method, path }) => {
		if (path === "/auth/session") {
			return signedIn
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
	const { page, press, instructions } = await openAgent()
	try {
		await press("Edit")
		await type(await instructions(), system)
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

it("says why a save was refused and allows another one when the version is still the latest", async () => {
	const refusal = "Finish the running experiment before publishing."
	let current = reporter
	let refused = true
	stubApi(({ method, path }) => {
		if (path === "/auth/session") {
			return signedIn
		}
		if (!path.startsWith("/v1/agents/" + id)) {
			return { body: { data: [], next_page: null } }
		}
		if (method === "POST") {
			if (refused) {
				return { status: 409, body: { error: { type: "conflict_error", message: refusal } } }
			}
			current = { ...current, system: "Second text", version: 2 }
		}
		return { body: current }
	})
	const { page, press, instructions } = await openAgent()
	try {
		await press("Edit")
		await type(await instructions(), "Second text")
		await press("Save new version")
		await page.findByText(refusal)
		refused = false
		await press("Check latest version")
		await waitFor(() =>
			expect(
				page.getByRole<HTMLButtonElement>("button", { name: "Save new version" }).disabled,
			).toBe(false),
		)
		expect((await instructions()).value).toBe("Second text")
		await press("Save new version")
		await page.findByText("v2")
		expect(current.version).toBe(2)
	} finally {
		await page.unmount()
	}
}, 30_000)
