// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { choose, mountRoute, settle, stubApi } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

const session = (id: string, title: string) => ({
	id,
	type: "session",
	title,
	status: "idle",
	turn: 1,
	requires_action: false,
	archived_at: null,
	updated_at: "2026-12-18T10:00:00.000Z",
	created_at: "2026-12-18T10:00:00.000Z",
	agent: { id: "agent_1", name: "Reader", version: 1 },
	usage: {},
})

// A server whose session list is answered when the test lets it.
const heldList = (
	answer: (status: string | null) => ReadonlyArray<unknown>,
	nextPage: string | null = null,
) => {
	const waiting: Array<() => void> = []
	const requests: Array<string | null> = []
	stubApi(async ({ path }) => {
		const url = new URL(path, "https://checkfu.example.test")
		if (url.pathname === "/auth/session") {
			return { status: 204, body: null }
		}
		if (url.pathname === "/v1/auth/verify") {
			return { body: { type: "authentication_verified" } }
		}
		const status = url.searchParams.get("statuses")
		requests.push(status)
		await new Promise<void>((resolve) => {
			waiting.push(resolve)
		})
		return { body: { data: answer(status), next_page: nextPage, prev_page: null } }
	})
	return {
		requests,
		release: async () => {
			await waitFor(() => expect(waiting.length).toBeGreaterThan(0))
			for (const resolve of waiting.splice(0)) {
				resolve()
			}
			await settle()
		},
	}
}

const rows = (container: HTMLElement) => [...container.querySelectorAll("tbody tr")]

it("draws the filters and the table's rows while the sessions load, and the sessions in their place", async () => {
	const server = heldList(() => [session("sess_1", "River maps"), session("sess_2", "Shelf notes")])
	const page = await mountRoute("/sessions")
	await settle()
	// Waiting: the whole page is there, with rows of the table's own height where the sessions will be.
	const status = await page.findByRole("combobox", { name: "Status" })
	const search = page.getByRole("textbox", { name: "Session title" })
	const start = page.getByRole("link", { name: "New session" })
	expect(page.container.querySelector("table[aria-busy='true']")).not.toBeNull()
	expect(rows(page.container)).toHaveLength(5)
	expect(page.queryByText("Loading sessions…")).toBeNull()
	await server.release()
	await waitFor(() => expect(page.getByText("River maps")).toBeTruthy())
	expect(rows(page.container)).toHaveLength(2)
	expect(page.container.querySelector("table[aria-busy='true']")).toBeNull()
	// Nothing above the rows was drawn again.
	expect(page.getByRole("combobox", { name: "Status" })).toBe(status)
	expect(page.getByRole("textbox", { name: "Session title" })).toBe(search)
	expect(page.getByRole("link", { name: "New session" })).toBe(start)
})

it("keeps the filters and the header when there are no sessions, and says so under them", async () => {
	const server = heldList(() => [])
	const page = await mountRoute("/sessions")
	await settle()
	const status = await page.findByRole("combobox", { name: "Status" })
	const start = page.getByRole("link", { name: "New session" })
	await server.release()
	await page.findByRole("heading", { name: "Start a session" })
	expect(page.getByRole("combobox", { name: "Status" })).toBe(status)
	expect(page.getByRole("textbox", { name: "Session title" })).toBeTruthy()
	expect(page.getByRole("checkbox", { name: "Include archived" })).toBeTruthy()
	expect(page.getAllByRole("link", { name: "New session" })[0]).toBe(start)
	expect(page.container.querySelector("table")).toBeNull()
})

it("lets a viewer browse Sessions without inviting them to create one", async () => {
	stubApi(({ path }) =>
		path === "/v1/auth/verify"
			? { body: { type: "authentication_verified", role: "viewer" } }
			: { body: { data: [], next_page: null, prev_page: null } },
	)
	const page = await mountRoute("/sessions")
	await page.findByText("No sessions yet.")
	expect(page.queryByRole("link", { name: "New session" })).toBeNull()
	expect(page.getByRole("button", { name: "Open by ID" })).toBeTruthy()
	await page.navigate("/sessions/new")
	await page.findByText(/ask a workspace administrator for member access/u)
	expect(page.queryByLabelText("Task")).toBeNull()
	expect(
		page.container.querySelector('main nav[aria-label="Breadcrumb"] a')?.getAttribute("href"),
	).toBe("/sessions")
})

it("keeps the sessions drawn while a filter's answer is on the way", async () => {
	const server = heldList(
		(status) =>
			status === null ? [session("sess_1", "River maps")] : [session("sess_2", "Shelf notes")],
		"cursor",
	)
	const page = await mountRoute("/sessions")
	await server.release()
	const first = await page.findByText("River maps")
	const href = () => first.closest("a")?.getAttribute("href")
	const original = href()
	expect(page.getByRole("link", { name: "Older" }).getAttribute("href")).toContain("page=cursor")
	await choose(page.container.querySelector("select"), "idle")
	await waitFor(() => expect(server.requests).toEqual([null, "idle"]))
	// The new answer has not come: the old rows stay, not a skeleton and not a word.
	expect(page.getByText("River maps")).toBe(first)
	expect(href()).toBe(original)
	expect(page.queryByRole("link", { name: "Older" })).toBeNull()
	expect(page.container.querySelector("table[aria-busy='true']")).toBeNull()
	expect(page.queryByText("Loading sessions…")).toBeNull()
	await server.release()
	await waitFor(() => expect(page.getByText("Shelf notes")).toBeTruthy())
	expect(page.getByRole("link", { name: "Older" }).getAttribute("href")).toContain("status=idle")
})

it("shows a visited list at once when it is opened again, and refreshes it behind", async () => {
	const server = heldList(() => [session("sess_1", "River maps")])
	const page = await mountRoute("/sessions")
	await settle()
	await server.release()
	await page.findByText("River maps")
	await page.navigate("/vaults")
	await settle()
	await server.release()
	await page.navigate("/sessions")
	await settle()
	expect(page.getByText("River maps")).toBeTruthy()
	expect(page.container.querySelector("table[aria-busy='true']")).toBeNull()
})

it("draws the catalogs the same way: the table's rows while the first answer is on its way", async () => {
	const waiting: Array<() => void> = []
	stubApi(async ({ path }) => {
		const url = new URL(path, "https://checkfu.example.test")
		if (url.pathname === "/auth/session") {
			return { status: 204, body: null }
		}
		await new Promise<void>((resolve) => {
			waiting.push(resolve)
		})
		return {
			body: {
				data: [
					{
						id: "agent_1",
						name: url.searchParams.has("name") ? "Writer" : "Reader",
						version: 1,
						model: { id: "gpt-4o-mini" },
						archived_at: null,
						updated_at: "2026-12-18T10:00:00.000Z",
						created_at: "2026-12-18T10:00:00.000Z",
					},
				],
				next_page: url.searchParams.has("name") ? "filtered" : "all",
			},
		}
	})
	const page = await mountRoute("/agents")
	await page.findByRole("heading", { name: "Agents" })
	await waitFor(() =>
		expect(page.container.querySelector("table[aria-busy='true']")).not.toBeNull(),
	)
	expect(rows(page.container)).toHaveLength(5)
	expect(page.queryByText("Loading agents…")).toBeNull()
	await waitFor(() => expect(waiting.length).toBeGreaterThan(0))
	for (const resolve of waiting.splice(0)) {
		resolve()
	}
	const reader = await page.findByText("Reader")
	expect(rows(page.container)).toHaveLength(1)
	expect(page.container.querySelector("table[aria-busy='true']")).toBeNull()
	const older = () => page.queryByRole("link", { name: "Older" })
	expect(older()?.getAttribute("href")).toContain("page=all")
	await page.navigate("/agents?name=Writer")
	await waitFor(() => expect(waiting.length).toBeGreaterThan(0))
	expect(page.getByText("Reader")).toBe(reader)
	expect(reader.closest("a")?.getAttribute("href")).toBe("/agents/agent_1")
	expect(older()).toBeNull()
	for (const resolve of waiting.splice(0)) {
		resolve()
	}
	await page.findByText("Writer")
	expect(older()?.getAttribute("href")).toContain("page=filtered")
})

it.each(["/webhooks", "/api-keys", "/budgets", "/files"])(
	"keeps the table in place on the first read of %s",
	async (path) => {
		const server = heldList(() => [])
		const page = await mountRoute(path)
		try {
			await waitFor(() =>
				expect(page.container.querySelector("table[aria-busy='true']")).not.toBeNull(),
			)
			expect(rows(page.container)).toHaveLength(5)
		} finally {
			await server.release()
		}
		await waitFor(() => expect(page.container.querySelector("table[aria-busy='true']")).toBeNull())
	},
)
