// @vitest-environment happy-dom

import type { FetchResult } from "@checkfu/sdk/fetch"
import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { BUDGET_METRICS, editBudgetLimit, parseBudgetLimit } from "../src/budget-format.ts"
import { Budgets } from "../src/pages/Budgets.ts"
import {
	choose,
	click,
	mountRoute,
	mountView,
	press,
	settle,
	stubApi,
	submit,
	type,
} from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

type Budget = FetchResult<"budgets.retrieve">
const date = "2026-12-01T00:00:00.000Z"
const budget = (id: string, name: string, fields: Partial<Budget> = {}): Budget => ({
	id,
	type: "budget",
	workspace_id: "wrk_1",
	name,
	scope_kind: "workspace",
	scope_resource_id: null,
	metric: "total_spend_micro_usd",
	window_kind: "monthly",
	soft_limit: 40_000_000,
	hard_limit: 50_000_000,
	action: "alert",
	status: "active",
	period_key: "2026-12",
	spent_units: 12_500_000,
	soft_threshold_reached: false,
	hard_threshold_reached: false,
	blocked_by_unpriced_request: false,
	created_at: date,
	updated_at: date,
	archived_at: null,
	...fields,
})

const agents = {
	data: [
		{ id: "agent_support", name: "Support", version: 1, archived_at: null, model: { id: "m" } },
	],
	next_page: null,
}

interface Reply {
	readonly status?: number
	readonly body: unknown
}

const serve = (
	budgets: ReadonlyArray<Budget>,
	write: (path: string, body: unknown) => Reply | Promise<Reply>,
) =>
	stubApi(({ method, path, body }) => {
		if (path.startsWith("/auth/session")) {
			return { body: {} }
		}
		if (method === "GET" && path.startsWith("/v1/budgets?")) {
			return { body: { data: budgets, next_page: null } }
		}
		if (method === "GET" && path.startsWith("/v1/agents?")) {
			return { body: agents }
		}
		if (method === "POST") {
			return write(path, body)
		}
		throw new Error(`Unexpected request ${method} ${path}`)
	})

const open = () =>
	mountView("/budgets", (container) =>
		BrowserHost.mountEffect(Budgets, Effect.succeed({}), container),
	)
const openInDashboard = async () => {
	const page = await mountRoute("/budgets")
	await page.findByRole("table", { name: "Budgets" }, { timeout: 15_000 })
	return page
}
const writes = (sent: ReturnType<typeof stubApi>) =>
	sent.filter(({ method }) => method === "POST").map(({ path, body }) => ({ path, body }))

it("shows how much of each limit is used and what happens when it is reached", async () => {
	serve(
		[
			budget("bdg_all", "Everything"),
			budget("bdg_agent", "Support machines", {
				scope_kind: "agent",
				scope_resource_id: "agent_support",
				metric: "machine_ms",
				window_kind: "daily",
				soft_limit: 5_760_000,
				hard_limit: 7_200_000,
				spent_units: 7_380_000,
				action: "block",
				soft_threshold_reached: true,
				hard_threshold_reached: true,
			}),
			budget("bdg_unpriced", "Unpriced", { action: "block", blocked_by_unpriced_request: true }),
			budget("bdg_paused", "Resting", { status: "paused" }),
		],
		() => ({ body: null }),
	)
	const page = await open()
	const row = async (name: string) =>
		(await page.findByText(name, { selector: "td span" })).closest("tr")?.textContent
	const all = await row("Everything")
	for (const text of [
		"Whole workspace",
		"Model spend",
		"$12.50",
		"$50.00 a month",
		"Warns at $40.00",
		"Alerts only",
		"Within limit",
	]) {
		expect(all).toContain(text)
	}
	const link = await page.findByRole("link", { name: "Support" })
	expect(link.getAttribute("href")).toBe("/agents/agent_support")
	const agent = await row("Support machines")
	for (const text of ["2 h 3 min", "2 h a day", "Stops new model requests", "Blocking"]) {
		expect(agent).toContain(text)
	}
	expect(await row("Unpriced")).toContain("A request had no known price.")
	expect(await row("Resting")).toContain("Paused")
	expect(page.getByRole("button", { name: "Resume Resting" })).toBeTruthy()
})

it("previews the daily rate and date without creating a budget, then clears them on edit", async () => {
	const sent = serve([], () => ({
		status: 201,
		body: budget("bdg_trial", "Trial", {
			spent_units: 0,
			effect: {
				daily_average_units: 2_500_000,
				reaches_limit_at: "2026-12-21T12:00:00.000Z",
				blocks_now: false,
				running_session_count: 0,
				running_automation_run_count: 0,
			},
		}),
	}))
	const page = await open()
	await page.findByText(/No budgets/u)
	await click(page.getByRole("button", { name: "Create budget" }))
	await type(page.getByLabelText<HTMLInputElement>("Name"), "Trial")
	const limit = page.getByLabelText<HTMLInputElement>("Limit in US dollars")
	await type(limit, "50")
	await click(page.getByRole("button", { name: "Preview" }))
	await page.findByText(/\$2\.50 per day.*2026-12-21/u)
	expect(writes(sent)).toEqual([
		{
			path: "/v1/budgets",
			body: expect.objectContaining({ dry_run: true, hard_limit: 50_000_000 }),
		},
	])
	await type(limit, "75")
	expect(page.queryByText(/per day.*2026-12-21/u)).toBeNull()
	await click(page.getByRole("button", { name: "Cancel" }))
	expect(writes(sent)).toHaveLength(1)
})

it("creates a budget that stops one agent, with the limit typed in hours", async () => {
	const sent = serve([], () => ({ status: 201, body: budget("bdg_new", "Support machines") }))
	const page = await open()
	await page.findByText(/No budgets\./u)
	await click(page.getByRole("button", { name: "Create budget" }))
	const name = page.getByLabelText<HTMLInputElement>("Name")
	const save = () => page.getByRole<HTMLButtonElement>("button", { name: "Create budget" })
	await type(name, "  Support machines ")
	await choose(page.getByLabelText<HTMLSelectElement>("What it counts"), "machine_ms")
	await choose(page.getByLabelText<HTMLSelectElement>("Applies to"), "agent")
	await page.findByRole("option", { name: "Support" })
	await choose(page.getByLabelText<HTMLSelectElement>("At the limit"), "block")
	await type(page.getByLabelText<HTMLInputElement>("Limit in hours"), "2.5")
	expect(save().disabled).toBe(true)
	await choose(page.getByLabelText<HTMLSelectElement>("Agent"), "agent_support")
	expect(save().disabled).toBe(false)
	await submit(name.closest("form"))
	await waitFor(() => expect(page.queryByLabelText("Name")).toBeNull())
	expect(writes(sent)).toEqual([
		{
			path: "/v1/budgets",
			body: {
				name: "Support machines",
				scope_kind: "agent",
				scope_resource_id: "agent_support",
				metric: "machine_ms",
				window_kind: "monthly",
				hard_limit: 9_000_000,
				action: "block",
			},
		},
	])
})

it("makes one budget when a create is sent again after its answer was lost", async () => {
	const made = new Map<string | null, unknown>()
	let answers = 0
	stubApi(({ method, headers, body }) => {
		if (method === "GET") {
			return { body: { data: [], next_page: null } }
		}
		made.set(headers.get("idempotency-key"), body)
		answers += 1
		if (answers % 2 === 1) {
			throw new TypeError("The answer was lost")
		}
		return { status: 201, body: budget("bdg_new", "Team") }
	})
	const page = await open()
	const fill = async () => {
		await click(await page.findByRole("button", { name: "Create budget" }))
		await type(page.getByLabelText<HTMLInputElement>("Name"), "Team")
		await type(page.getByLabelText<HTMLInputElement>("Limit in US dollars"), "10")
	}
	const send = () => submit(page.getByLabelText("Name").closest("form"))

	await fill()
	await send()
	await page.findByText(/connection was lost before Checkfu answered/u)
	expect(made.size).toBe(1)
	await send()
	await waitFor(() => expect(page.queryByLabelText("Name")).toBeNull())
	expect([...made.keys()]).toEqual([expect.any(String)])

	// Another budget, and a changed one, are requests of their own.
	await fill()
	await send()
	await page.findByText(/connection was lost before Checkfu answered/u)
	await type(page.getByLabelText<HTMLInputElement>("Limit in US dollars"), "20")
	await send()
	await waitFor(() => expect(page.queryByLabelText("Name")).toBeNull())
	expect([...made.values()]).toMatchObject([
		{ hard_limit: 10_000_000 },
		{ hard_limit: 10_000_000 },
		{ hard_limit: 20_000_000 },
	])
})

it("lets a budget on stored data only alert, for the whole workspace", async () => {
	serve([], () => ({ body: null }))
	const page = await open()
	await click(await page.findByRole("button", { name: "Create budget" }))
	const scope = () => page.getByLabelText<HTMLSelectElement>("Applies to")
	const action = () => page.getByLabelText<HTMLSelectElement>("At the limit")
	await choose(scope(), "session")
	await choose(action(), "block")
	await choose(page.getByLabelText<HTMLSelectElement>("What it counts"), "storage_bytes")
	expect([scope().value, scope().disabled]).toEqual(["workspace", true])
	expect([action().value, action().disabled]).toEqual(["alert", true])
	expect(page.queryByLabelText("Session ID")).toBeNull()
})

it("sends only what an edit changed, and keeps the form with the reason when it is refused", async () => {
	let refuse = true
	const sent = serve([budget("bdg_all", "Everything")], () =>
		refuse
			? {
					status: 403,
					body: {
						type: "error",
						error: { type: "permission_error", message: "Your role cannot change budgets." },
					},
				}
			: { body: budget("bdg_all", "Everything", { hard_limit: 75_000_000 }) },
	)
	const page = await open()
	await click(await page.findByRole("button", { name: "Edit Everything" }))
	const limit = page.getByLabelText<HTMLInputElement>("Limit in US dollars")
	expect(limit.value).toBe("50")
	expect(page.getByRole<HTMLButtonElement>("button", { name: "Save budget" }).disabled).toBe(true)
	await type(limit, "1,000")
	expect(page.getByText(/Enter a number above 0/u)).toBeTruthy()
	await type(limit, "75")
	await submit(limit.closest("form"))
	await page.findByText(/Your role cannot change budgets\./u)
	expect(page.getByLabelText<HTMLInputElement>("Limit in US dollars").value).toBe("75")
	refuse = false
	await submit(limit.closest("form"))
	await waitFor(() => expect(page.queryByLabelText("Name")).toBeNull())
	const update = { path: "/v1/budgets/bdg_all", body: { hard_limit: 75_000_000 } }
	const preview = { ...update, body: { ...update.body, dry_run: true } }
	expect(writes(sent)).toEqual([preview, preview, update])
})

it("says what a stricter limit stops, and saves it only when asked again", async () => {
	const saved = budget("bdg_all", "Everything", { action: "block", hard_limit: 10_000_000 })
	const effect = {
		blocks_now: true,
		running_session_count: 2,
		running_automation_run_count: 1,
	}
	const sent = serve([budget("bdg_all", "Everything", { action: "block" })], (_, body) => ({
		body: (body as { dry_run?: boolean }).dry_run === true ? { ...saved, effect } : saved,
	}))
	const page = await open()
	await click(await page.findByRole("button", { name: "Edit Everything" }))
	const limit = page.getByLabelText<HTMLInputElement>("Limit in US dollars")
	await type(limit, "10")
	await submit(limit.closest("form"))
	await page.findByText(/2 running sessions and 1 running automation run\./u)
	const update = { path: "/v1/budgets/bdg_all", body: { hard_limit: 10_000_000 } }
	const preview = { ...update, body: { ...update.body, dry_run: true } }
	expect(writes(sent)).toEqual([preview])
	await waitFor(() =>
		expect(document.activeElement).toBe(page.getByRole("button", { name: "Cancel" })),
	)

	await type(limit, "11")
	expect(page.queryByText(/2 running sessions/u)).toBeNull()
	await type(limit, "10")
	await submit(limit.closest("form"))
	const confirm = await page.findByRole<HTMLButtonElement>("button", {
		name: "Save and stop requests",
	})
	expect(confirm.disabled).toBe(true)
	const reason = page.getByLabelText<HTMLInputElement>("Reason for stopping requests")
	await type(reason, "   ")
	await submit(limit.closest("form"))
	expect(writes(sent)).toEqual([preview, preview])
	await type(reason, "  Pilot ended  ")
	expect(confirm.disabled).toBe(false)
	await submit(limit.closest("form"))
	await waitFor(() => expect(page.queryByLabelText("Name")).toBeNull())
	expect(writes(sent)).toEqual([
		preview,
		preview,
		{ ...update, body: { ...update.body, confirm: true, reason: "Pilot ended" } },
	])
})

it("pauses a budget at once, archives it only after a confirmation, and returns the focus", async () => {
	const budgets = [budget("bdg_all", "Everything")]
	const sent = serve(budgets, (path) => {
		budgets.splice(
			0,
			1,
			...(path.endsWith("/pause") ? [budget("bdg_all", "Everything", { status: "paused" })] : []),
		)
		return { body: budget("bdg_all", "Everything") }
	})
	const page = await openInDashboard()
	await press(await page.findByRole("button", { name: "Pause Everything" }))
	const resume = await page.findByRole("button", { name: "Resume Everything" })
	await waitFor(() => expect(document.activeElement).toBe(resume))
	await press(page.getByRole("button", { name: "Archive Everything" }))
	expect(page.getByText(/Archiving is permanent/u)).toBeTruthy()
	expect(writes(sent).map(({ path }) => path)).toEqual(["/v1/budgets/bdg_all/pause"])
	await press(page.getByRole("button", { name: "Archive budget" }))
	await waitFor(() => expect(page.queryByText(/Archiving is permanent/u)).toBeNull())
	expect(writes(sent).map(({ path }) => path)).toEqual([
		"/v1/budgets/bdg_all/pause",
		"/v1/budgets/bdg_all/archive",
	])
	await waitFor(() => {
		expect(document.activeElement?.closest("#dashboard-main")).toBeTruthy()
		expect(document.activeElement?.tagName).not.toBe("BUTTON")
	})
})

it("leaves the focus where the person went while a budget was paused", async () => {
	let answer = () => {}
	const answered = new Promise<void>((resolve) => {
		answer = resolve
	})
	serve([budget("bdg_all", "Everything")], async () => {
		await answered
		return { status: 503, body: { error: { type: "api_error", message: "Try later" } } }
	})
	const page = await openInDashboard()
	await press(await page.findByRole("button", { name: "Pause Everything" }))
	const runs = page.getByRole("link", { name: "Runs" })
	runs.focus()
	answer()
	await page.findByText("Try later")
	await settle()
	expect(document.activeElement).toBe(runs)
})

it("asks before it resumes a budget that stops requests at once", async () => {
	const spent = { status: "paused", hard_limit: 10_000_000, spent_units: 10_000_000 } as const
	const sent = serve(
		[
			budget("bdg_stop", "Stops", { ...spent, action: "block" }),
			budget("bdg_alert", "Alerts", { ...spent, action: "alert" }),
			budget("bdg_room", "Has room", { ...spent, action: "block", spent_units: 9_999_999 }),
		],
		() => ({ body: budget("bdg_stop", "Stops") }),
	)
	const page = await openInDashboard()
	const resume = await page.findByRole("button", { name: "Resume Stops" })
	await press(resume)
	expect(page.getByText(/new model requests stop at once/u)).toBeTruthy()
	await press(page.getByRole("button", { name: "Cancel" }))
	await waitFor(() => expect(document.activeElement).toBe(resume))
	expect(writes(sent)).toEqual([])

	await press(resume)
	await waitFor(() =>
		expect(document.activeElement).toBe(page.getByRole("button", { name: "Cancel" })),
	)
	await press(page.getByRole("button", { name: "Resume and stop requests" }))
	await waitFor(() => expect(page.queryByText(/new model requests stop at once/u)).toBeNull())
	await waitFor(() => expect(document.activeElement).toBe(resume))
	await click(page.getByRole("button", { name: "Resume Alerts" }))
	const room = page.getByRole<HTMLButtonElement>("button", { name: "Resume Has room" })
	await waitFor(() => expect(room.disabled).toBe(false))
	await click(room)
	expect(writes(sent).map(({ path }) => path)).toEqual([
		"/v1/budgets/bdg_stop/resume",
		"/v1/budgets/bdg_alert/resume",
		"/v1/budgets/bdg_room/resume",
	])
})

it("reads a limit in the unit a person types and writes it back the same", () => {
	const cases = [
		["25.5", "total_spend_micro_usd", 25_500_000],
		["200000", "total_tokens", 200_000],
		["5000000000", "total_tokens", 5_000_000_000],
		["2.5", "agent_ms", 9_000_000],
		["1.5", "storage_bytes", 1_610_612_736],
	] as const
	for (const [text, metric, units] of cases) {
		expect(parseBudgetLimit(text, metric)).toBe(units)
		expect(editBudgetLimit(units, metric)).toBe(text)
	}
	for (const text of ["", "0", "-1", "1,000", "ten"]) {
		expect(parseBudgetLimit(text, "total_spend_micro_usd")).toBeUndefined()
	}
	expect(parseBudgetLimit("1.5", "total_tokens")).toBeUndefined()
	expect([0.5, 2.25, 10.5].map((gb) => BUDGET_METRICS.storage_bytes.show(gb * 1024 ** 3))).toEqual([
		"512 MB",
		"2.25 GB",
		"10.5 GB",
	])
})
