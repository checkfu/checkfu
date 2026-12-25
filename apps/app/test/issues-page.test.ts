// @vitest-environment happy-dom
import { waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { click, mountRoute, press, settle, stubApi, type } from "./native-dom.ts"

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
			status = status === "open" ? "resolved" : "open"
			return { body: issue(status) }
		}
		if (url.pathname === "/v1/agents") {
			return { body: { data: [{ id: "agnt_support", name: "Support" }], next_page: null } }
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

	await click(await within(table).findByRole("link", { name: "Filter to agent Support version 2" }))
	await waitFor(() => {
		expect(page.location().url).toBe("/issues?agent_id=agnt_support&agent_version=2")
	})
	await waitFor(() => {
		expect(asked).toContain("?agent_id=agnt_support&agent_version=2")
	})
	await waitFor(() => expect(document.activeElement?.textContent).toBe("All issues"))

	const filtered = await page.findByRole("table", { name: "Issues" })
	await press(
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
	await waitFor(() => expect(document.activeElement?.textContent).toBe("Add note"))

	await click(page.getByRole("link", { name: "Resolved" }))
	await waitFor(() => expect(page.location().url).toContain("status=resolved"))
	await press(
		await page.findByRole("button", { name: "Reopen model_overloaded_error in version 2" }),
	)
	await waitFor(() => expect(document.activeElement?.textContent).toBe("Resolved"))
	await click(page.getByRole("link", { name: "Clear filters" }))
	await waitFor(() => expect(page.location().url).toBe("/issues"))
	await waitFor(() => expect(document.activeElement?.textContent).toBe("All issues"))
})

const openEditor = async (initial: string | null = null) => {
	let row = { ...issue("open"), resolution_note: initial }
	const updates: Array<unknown> = []
	let refused = false
	stubApi(({ path, method, body }) => {
		if (path === "/auth/session") {
			return { body: {} }
		}
		if (method === "POST") {
			expect(path).toBe("/v1/issues/" + row.id)
			updates.push(body)
			if (refused) {
				return { status: 503, body: { error: { type: "api_error", message: "Try again later" } } }
			}
			if (typeof body === "object" && body !== null) {
				row = { ...row, ...body }
			}
			return { body: row }
		}
		return { body: { data: [row], next_page: null } }
	})
	const page = await mountRoute("/issues")
	const button = (name: RegExp) => page.getByRole<HTMLButtonElement>("button", { name })
	const note = () => page.getByRole<HTMLTextAreaElement>("textbox", { name: "Resolution note" })
	await click(await page.findByRole("button", { name: /^(Add|Edit) note/ }))
	return {
		page,
		updates,
		button,
		note,
		refuse: (value: boolean) => {
			refused = value
		},
		refresh: async (status: string, resolution_note: string | null) => {
			row = { ...row, status, resolution_note }
			await click(button(/^Refresh$/))
		},
	}
}

it("validates the note, submits once and omits it on a one-click reopen", async () => {
	const { page, updates, button, note } = await openEditor()
	expect(document.activeElement).toBe(note())
	const text = "a".repeat(2000)
	await type(note(), text + "!")
	expect(button(/^Resolve and save/).disabled).toBe(true)
	button(/^Resolve and save/).click()
	expect(updates).toEqual([])
	await type(note(), text)
	const save = button(/^Resolve and save/)
	save.click()
	save.click()
	await page.findByText(text)
	expect(updates).toEqual([{ status: "resolved", resolution_note: text }])
	await click(button(/^Reopen /))
	await page.findByRole("button", { name: /^Resolve / })
	expect(updates[1]).toEqual({ status: "open" })
	expect(page.getByText(text)).toBeTruthy()
})

it("keeps a refused draft across a concurrent status change and requires a fresh choice", async () => {
	const { page, updates, button, note, refuse, refresh } = await openEditor("Earlier")
	await type(note(), "Rechecked")
	refuse(true)
	await click(button(/^Ignore and save/))
	await page.findByText("Try again later")
	expect(updates).toEqual([{ status: "ignored", resolution_note: "Rechecked" }])
	expect(note().value).toBe("Rechecked")
	expect(document.activeElement).toBe(note())
	refuse(false)
	await refresh("resolved", "Another operator checked")
	await page.findByText(/Another operator checked/)
	await page.findByRole("button", { name: /^Reopen and save/ })
	expect(page.queryByRole("button", { name: /^Ignore and save/ })).toBeNull()
	expect(note().value).toBe("Rechecked")
	expect(updates).toHaveLength(1)
	await click(button(/^Reopen and save/))
	await page.findByText("Rechecked")
	expect(updates[1]).toEqual({ status: "open", resolution_note: "Rechecked" })
})

it("cancels without saving and clears the note only with an explicit status action", async () => {
	const { page, updates, button, note } = await openEditor("Earlier")
	await type(note(), "discard me")
	await click(button(/^Cancel$/))
	expect(document.activeElement).toBe(button(/^Edit note/))
	expect(updates).toEqual([])
	await click(button(/^Edit note/))
	expect(note().value).toBe("Earlier")
	await type(note(), "")
	expect(updates).toEqual([])
	await click(button(/^Ignore and clear note/))
	await page.findByRole("button", { name: /^Reopen / })
	expect(updates).toEqual([{ status: "ignored", resolution_note: null }])
	expect(page.queryByText("Earlier")).toBeNull()
})

it("leaves the focus where the person moved while a status was being saved", async () => {
	let answer = () => {}
	const saved = new Promise<void>((resolve) => {
		answer = resolve
	})
	let status = "open"
	stubApi(async ({ path, method }) => {
		if (path === "/auth/session") {
			return { body: {} }
		}
		if (method === "POST") {
			await saved
			status = "resolved"
			return { body: issue(status) }
		}
		return { body: { data: [issue(status)], next_page: null } }
	})
	const page = await mountRoute("/issues")
	await press(await page.findByRole("button", { name: /^Resolve / }))
	const refresh = page.getByRole("button", { name: "Refresh" })
	refresh.focus()
	answer()
	await page.findByRole("button", { name: /^Reopen / })
	await new Promise((resolve) => {
		requestAnimationFrame(resolve)
	})
	await settle()
	expect(document.activeElement).toBe(refresh)
})
