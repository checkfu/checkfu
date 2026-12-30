// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { choose, click, mountRoute, stubApi } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it.each(["member", "viewer"])(
	"retries access without losing the session search for a %s",
	async (role) => {
		let failed = true
		stubApi(({ path }) => {
			if (path === "/v1/auth/verify") {
				return failed
					? { status: 503, body: { error: { message: "Unavailable" } } }
					: { body: { role } }
			}
			return { body: { data: [], next_page: null } }
		})
		const page = await mountRoute("/sessions?title=river")
		const retry = await page.findByRole("button", { name: "Retry access check" })
		expect(page.queryByRole("link", { name: "New session" })).toBeNull()
		failed = false
		await click(retry)
		await waitFor(() =>
			expect(page.queryByRole("button", { name: "Retry access check" })).toBeNull(),
		)
		expect(page.container.textContent).toContain("No sessions match this title")
		expect(Boolean(page.queryByRole("link", { name: "New session" }))).toBe(role === "member")
	},
)

it("preserves a shareable status across empty pages, navigation and refresh", async () => {
	const calls: Array<{ status: string | null; page: string | null }> = []
	stubApi(({ path, method }) => {
		const url = new URL(path, "https://checkfu.example.test")
		if (url.pathname === "/v1/auth/verify") {
			return { body: { type: "authentication_verified" } }
		}
		if (url.pathname === "/auth/session") {
			return { body: {} }
		}
		expect([method, url.pathname]).toEqual(["GET", "/v1/sessions"])
		const status = url.searchParams.get("statuses")
		const page = url.searchParams.get("page")
		calls.push({ status, page })
		return {
			body: { data: [], next_page: status === "idle" && page === null ? "older-idle" : null },
		}
	})
	const initial = "/sessions?status=idle"
	const page = await mountRoute(initial)
	expect(await page.findByText("No matching sessions on this page.")).toBeTruthy()
	expect(page.getByRole("combobox", { name: "Status" })).toHaveProperty("value", "idle")
	expect(page.queryByRole("link", { name: "Newer" })).toBeNull()
	await click(await page.findByRole("link", { name: "Older" }))
	await page.findByRole("link", { name: "Newest" })
	const older = page.location().url
	const search = new URL(older, "https://checkfu.example.test").searchParams
	expect(search.get("page")).toBe("older-idle")
	expect(search.get("status")).toBe("idle")

	await click(await page.findByRole("link", { name: "Newest" }))
	await waitFor(() => expect(page.location().url).toBe(initial))
	await page.back()
	await waitFor(() => expect(page.location().url).toBe(older))
	await choose(page.container.querySelector("select"), "running")
	await waitFor(() => expect(page.location().url).toBe("/sessions?status=running"))
	expect(
		calls.filter(
			(call, index) => index === 0 || JSON.stringify(call) !== JSON.stringify(calls[index - 1]),
		),
	).toEqual(
		expect.arrayContaining([
			{ status: "idle", page: null },
			{ status: "idle", page: "older-idle" },
			{ status: "running", page: null },
		]),
	)
	await page.navigate("/sessions?status=unknown")
	await page.findByRole("heading", { name: "Start a session" })
	// the header's and the empty state's
	for (const start of page.getAllByRole("link", { name: "New session" })) {
		expect(start.getAttribute("href")).toBe("/sessions/new")
	}
	expect(page.getByRole("combobox", { name: "Status" })).toBeTruthy()
	expect(calls.at(-1)).toEqual({ status: null, page: null })

	await page.unmount()
	const reloaded = await mountRoute(older)
	await reloaded.findByRole("link", { name: "Newest" })
	expect(reloaded.getByRole("combobox", { name: "Status" })).toHaveProperty("value", "idle")
	expect(calls.at(-1)).toEqual({ status: "idle", page: "older-idle" })
})

it("starts a session with an agent's version only when the list is filtered to one", async () => {
	stubApi(({ path }) => {
		const url = new URL(path, "https://checkfu.example.test")
		if (url.pathname === "/v1/agents/agent_1") {
			const version = Number(url.searchParams.get("version") ?? 2)
			return { body: { id: "agent_1", name: "Reader", version, archived_at: null } }
		}
		return { body: url.pathname === "/auth/session" ? {} : { data: [], next_page: null } }
	})
	const page = await mountRoute("/sessions?agent=agent_1")
	const start = () => page.getAllByRole("link", { name: "New session" })[0]?.getAttribute("href")
	await waitFor(() => expect(start()).toBe("/sessions/new?agent=agent_1"))
	await page.navigate("/sessions?agent=agent_1&agent_version=1")
	await waitFor(() => expect(start()).toBe("/sessions/new?agent=agent_1&agent_version=1"))
})

it("follows a newer cursor from a shared sparse page with its filters intact", async () => {
	const newer = "newer +/=?&"
	const deep = "shared-page"
	const oldest = "oldest-page"
	const requests: Array<string | null> = []
	stubApi(({ path, method }) => {
		const url = new URL(path, "https://checkfu.example.test")
		if (url.pathname === "/auth/session") {
			return { body: {} }
		}
		expect([method, url.pathname]).toEqual(["GET", "/v1/sessions"])
		expect(url.searchParams.get("statuses")).toBe("idle")
		expect(url.searchParams.get("title")).toBe("river map")
		expect(url.searchParams.get("order")).toBe("desc")
		expect(url.searchParams.get("include_archived")).toBe("true")
		const page = url.searchParams.get("page")
		requests.push(page)
		switch (page) {
			case deep:
				return { body: { data: [], next_page: oldest, prev_page: newer } }
			case oldest:
				return { body: { data: [], next_page: null, prev_page: deep } }
			case newer:
				return {
					body: {
						data: [
							{
								id: "sess_neighbor",
								title: "River map neighbor",
								status: "idle",
								archived_at: null,
								agent: { id: "agt_example", name: "Cartographer", version: 2 },
								turn: 1,
								updated_at: "2026-12-01T00:00:00Z",
							},
						],
						next_page: deep,
						prev_page: null,
					},
				}
			default:
				return { body: { data: [], next_page: deep, prev_page: null } }
		}
	})
	const page = await mountRoute(
		`/sessions?status=idle&title=river+map&page=${deep}&include_archived=true`,
	)
	expect(await page.findByText("No sessions match this title.")).toBeTruthy()
	const newerLink = await page.findByRole("link", { name: "Newer" })
	const href = newerLink.getAttribute("href") ?? ""
	expect(Object.fromEntries(new URL(href, "https://checkfu.example.test").searchParams)).toEqual({
		status: "idle",
		title: "river map",
		page: newer,
		include_archived: "true",
	})
	expect(page.getByRole("link", { name: "Newest" }).getAttribute("href")).toBe(
		"/sessions?status=idle&title=river+map&include_archived=true",
	)
	await click(page.getByRole("link", { name: "Older" }))
	await waitFor(() => {
		expect(page.location().url).toContain(`page=${oldest}`)
		expect(page.queryByRole("link", { name: "Older" })).toBeNull()
	})
	await click(await page.findByRole("link", { name: "Newer" }))
	await waitFor(() => expect(page.location().url).toContain(`page=${deep}`))
	await click(await page.findByRole("link", { name: "Newer" }))
	await page.findByRole("link", { name: "River map neighbor" })
	expect(page.location().url).toBe(href)
	expect(requests).toEqual([deep, oldest, deep, newer])
	await page.unmount()

	const reloaded = await mountRoute(href)
	await reloaded.findByRole("link", { name: "River map neighbor" })
	expect(reloaded.getByRole("combobox", { name: "Status" })).toHaveProperty("value", "idle")
	expect(reloaded.getByRole("checkbox", { name: "Include archived" })).toHaveProperty(
		"checked",
		true,
	)
	expect(requests).toEqual([deep, oldest, deep, newer, newer])
})

it("explains a web page response and retries the Session list", async () => {
	let attempts = 0
	vi.stubGlobal("fetch", async (path: string) => {
		if (path === "/auth/session") {
			return Response.json({})
		}
		if (path === "/v1/auth/verify") {
			return Response.json({ type: "authentication_verified" })
		}
		attempts++
		return attempts === 1
			? new Response("<!doctype html><title>Secret login</title>", {
					headers: { "content-type": "text/html" },
				})
			: Response.json({ data: [], next_page: null })
	})
	const page = await mountRoute("/sessions")
	await page.findByText(/web page/u, {}, { timeout: 10_000 })
	expect(page.container.textContent).not.toMatch(/Secret|doctype|Unexpected token/u)
	await click(page.getByRole("button", { name: "Try again" }))
	await page.findByRole("heading", { name: "Start a session" })
	expect(attempts).toBe(2)
})

it.each([
	["/sessions?title=river", "No sessions match this title.", "Archived sessions are not searched."],
	["/agents?name=river", "No agents match “river”.", "Archived agents are not searched."],
	[
		"/automations?name=river",
		"No automations match “river”.",
		"Archived automations are not searched.",
	],
	["/artifacts?name=river", "No artifacts match “river”.", null],
])("says when a search without a match left archived ones out: %s", async (path, none, left) => {
	stubApi(() => ({ body: { data: [], next_page: null } }))
	const page = await mountRoute(path)
	expect(await page.findByText(left === null ? none : `${none} ${left}`)).toBeTruthy()
	if (left === null) {
		return
	}
	await click(page.getByRole("checkbox", { name: "Include archived" }))
	expect(await page.findByText(none)).toBeTruthy()
})

it("follows sessions that change while the list stays open", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] })
	const at = "2026-12-26T00:00:00.000Z"
	let now: "running" | "failing" | "waiting" = "running"
	stubApi(({ path }) =>
		path.startsWith("/v1/sessions?")
			? now === "failing"
				? { status: 503, body: { error: { message: "Unavailable." } } }
				: {
						body: {
							data: [
								{
									id: "sess_1",
									title: "Nightly report",
									status: now === "running" ? "running" : "idle",
									requires_action: now === "waiting",
									archived_at: null,
									agent: { id: "agent_1", name: "Reader", version: 1 },
									turn: 1,
									updated_at: at,
								},
							],
							next_page: null,
						},
					}
			: { body: {} },
	)
	const page = await mountRoute("/sessions")
	const row = () => page.getByRole("row", { name: /Nightly report/u }).textContent
	try {
		await page.findByRole("row", { name: /Nightly report/u }, { timeout: 10_000 })
		expect(row()).toContain("Running")
		now = "failing"
		await vi.advanceTimersByTimeAsync(15_000)
		expect(row()).toContain("Running")
		now = "waiting"
		await vi.advanceTimersByTimeAsync(15_000)
		await waitFor(() => expect(row()).toContain("Waiting on you"))
		expect(page.queryByText("Unavailable.")).toBeNull()
	} finally {
		await page.unmount()
		vi.useRealTimers()
	}
})
