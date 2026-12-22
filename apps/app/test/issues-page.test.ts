// @vitest-environment happy-dom
import { waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { click, mountRoute, stubApi } from "./native-dom.ts"

const issue = (status: string, fields: Partial<Record<"agent_version", number>> = {}) => ({
	type: "issue",
	id: "iss_0123456789abcdef01234567",
	agent_id: "agnt_support",
	agent_version: 2,
	error_type: "model_overloaded_error",
	title: "model_overloaded_error in version 2",
	status,
	resolution_note: null,
	occurrences: 4,
	first_seen_at: "2026-12-19T10:00:00.000Z",
	last_seen_at: "2026-12-19T11:00:00.000Z",
	status_changed_at: null,
	created_at: "2026-12-19T10:30:00.000Z",
	example_runs: [
		{
			run_id: "srun_sesn_beta_4",
			session_id: "sesn_beta",
			finished_at: "2026-12-19T11:00:00.000Z",
		},
	],
	...fields,
})

afterEach(() => {
	vi.unstubAllGlobals()
})

it("lists failure issues, filters them to one agent version, and resolves one", async () => {
	const asked: Array<string> = []
	const updates: Array<unknown> = []
	let status = "open"
	stubApi(({ path, method, body }) => {
		const url = new URL(path, "https://dashboard.test")
		if (url.pathname === "/auth/session") {
			return { body: {} }
		}
		if (url.pathname === "/v1/issues/iss_0123456789abcdef01234567" && method === "POST") {
			updates.push(body)
			status = "resolved"
			return { body: issue(status) }
		}
		if (url.pathname !== "/v1/issues") {
			throw new Error(`Unexpected request ${path}`)
		}
		asked.push(url.search)
		return { body: { data: [issue(status)], next_page: null } }
	})
	const page = await mountRoute("/issues")
	const table = await page.findByRole("table", { name: "Issues" })
	await within(table).findByText("Open")
	expect(within(table).getByText("4")).toBeDefined()
	expect(
		within(table)
			.getByRole("link", { name: "Failed runs with model_overloaded_error" })
			.getAttribute("href"),
	).toBe(
		"/runs?status=failed&agent_id=agnt_support&agent_version=2&error_type=model_overloaded_error",
	)

	await click(within(table).getByRole("link", { name: "Filter to agent agnt_support version 2" }))
	await waitFor(() => {
		expect(page.location().url).toBe("/issues?agent_id=agnt_support&agent_version=2")
	})
	await waitFor(() => {
		expect(asked).toContain("?agent_id=agnt_support&agent_version=2")
	})

	const filtered = await page.findByRole("table", { name: "Issues" })
	await click(
		await within(filtered).findByRole("button", {
			name: "Resolve model_overloaded_error in version 2",
		}),
	)
	await within(await page.findByRole("table", { name: "Issues" })).findByText("Resolved")
	expect(updates).toEqual([{ status: "resolved" }])
	expect(
		within(await page.findByRole("table", { name: "Issues" })).getByRole("button", {
			name: "Reopen model_overloaded_error in version 2",
		}),
	).toBeDefined()
})
