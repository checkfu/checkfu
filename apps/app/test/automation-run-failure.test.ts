// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import type { JsonAutomation, JsonAutomationRun } from "@checkfu/sdk/client"
import type { BudgetStop } from "../src/budget-stop.ts"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { Effect } from "effect"
import { BrowserHost } from "effect/ui/html"
import { AutomationRunHistoryRows } from "../src/pages/AutomationRunHistoryRows.ts"
import { click, mountView, mountRoute, stubApi } from "./native-dom.ts"

const AUTOMATION = "auto_sweep"
const SESSION = "sess_auto_sweep_4"
const at = "2026-12-19T10:00:00.000Z"
const agent = { id: "agent_triage", version: 1 }

beforeAll(() => import("../src/pages/AutomationRun.ts"))
afterEach(() => {
	vi.unstubAllGlobals()
})

const started = {
	id: "arun_auto_sweep_4",
	type: "automation_run",
	automation_id: AUTOMATION,
	run: 4,
	status: "started",
	trigger: { type: "manual" },
	agent,
	session_id: SESSION,
	error: null,
	steps: [],
	created_at: at,
} satisfies JsonAutomationRun
const firstTurn = (status: "failed" | "completed"): Partial<JsonAutomationRun> => ({
	first_turn: {
		status,
		stop_reason: status === "failed" ? "retries_exhausted" : "end_turn",
		event_seq: 6,
		updated_at: at,
	},
})
const rejectedKey = {
	type: "model_authentication_error",
	message: "Anthropic returned 401: invalid x-api-key",
}
const refused = {
	type: "http_status_refused",
	message: "The server returned HTTP 401. The request was POST orders.example.com.",
}
const failedStep: Partial<JsonAutomationRun> = {
	status: "failed",
	session_id: null,
	error: refused,
	steps: [{ node: "register", type: "http", exit: "error", error: refused }],
}
const register: JsonAutomation["nodes"] = {
	register: {
		type: "http",
		method: "POST",
		url: "https://orders.example.com",
		credential: { vault_id: "vlt_orders", credential_id: "cred_orders" },
		then: { out: null, error: null },
	},
}
const childFailed: Partial<JsonAutomationRun> = {
	status: "failed",
	session_id: null,
	error: { type: "workflow_child_failed", message: "Child run failed at step register." },
	steps: [
		{
			node: "delegate",
			type: "run",
			exit: "error",
			error: { type: "workflow_child_failed", message: "Child run failed at step register." },
			child_run_id: "arun_auto_new_orders_12",
		},
	],
}
const problem = (container: HTMLElement) =>
	Array.from(container.querySelectorAll('[role="alert"]')).find(
		({ textContent }) => textContent?.includes("tool outcomes") === false,
	)
const control = (container: HTMLElement, name: string) =>
	Array.from(container.querySelectorAll<HTMLElement>("button, a")).find(
		({ textContent }) => textContent === name,
	)

const openRun = async (
	run: Partial<JsonAutomationRun>,
	{
		error = null,
		budgetStop,
		nodes = { agent: { type: "agent" } },
		status = "active",
		role = "member",
		failAccessOnce = false,
		rerun = () => ({ status: 201, body: { ...started, id: "arun_auto_sweep_5", run: 5 } }),
	}: {
		readonly error?: { readonly type: string; readonly message: string } | null
		readonly budgetStop?: BudgetStop
		readonly nodes?: JsonAutomation["nodes"]
		readonly status?: "active" | "archived"
		readonly role?: string
		readonly failAccessOnce?: boolean
		readonly rerun?: () => { readonly status?: number; readonly body: unknown }
	} = {},
) => {
	const asked: Array<string> = []
	const reruns: Array<{ readonly search: string; readonly key: string | null }> = []
	stubApi(({ path, method, headers }) => {
		const { pathname, search } = new URL(path, "https://dashboard.test")
		asked.push(pathname)
		switch (pathname) {
			case "/auth/session":
				return { body: {}, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-scope" } }
			case "/v1/auth/verify":
				if (failAccessOnce) {
					failAccessOnce = false
					return { status: 503, body: { error: { message: "Unavailable" } } }
				}
				return { body: { role } }
			case `/v1/automations/${AUTOMATION}`:
				return {
					body: {
						id: AUTOMATION,
						type: "automation",
						name: "Inbox sweep",
						status,
						schedule: null,
						start: Object.keys(nodes)[0],
						nodes,
						agent,
						created_at: at,
						updated_at: at,
						archived_at: null,
					},
				}
			case `/v1/automations/${AUTOMATION}/runs/4`:
			case `/v1/automations/${AUTOMATION}/runs/5`:
				return { body: pathname.endsWith("5") ? { ...started, run: 5 } : { ...started, ...run } }
			case "/v1/automation_runs/arun_auto_sweep_4/rerun":
				expect(method).toBe("POST")
				reruns.push({ search, key: new Headers(headers).get("idempotency-key") })
				return rerun()
			case "/v1/automation_runs/arun_auto_sweep_4/approval":
				return { body: { run_id: started.id, resolution: "approved" } }
			case `/v1/sessions/${SESSION}/runs`:
				return {
					body: {
						data: [
							{
								turn: 1,
								error,
								...(budgetStop === undefined
									? {}
									: { stop_reason: { type: "budget_reached" }, budget_stop: budgetStop }),
							},
						],
						next_page: null,
					},
				}
			case `/v1/agents/${agent.id}`:
				return { body: { ...agent, name: "Triage" } }
			default:
				return { status: 404, body: { error: { message: `No ${pathname}` } } }
		}
	})
	const page = await mountRoute(`/automations/${AUTOMATION}/runs/4`)
	await waitFor(() => expect(page.container.textContent).toContain("Recorded"), { timeout: 10_000 })
	return { page, asked, reruns }
}

it.each([
	{
		limit: "automation_run",
		says: "Raise the run budget on the automation whose run is spent, then rerun",
		link: true,
	},
	{ limit: "session", says: "Raise the limit, then send a message", link: false },
] as const)("says that the $limit limit stopped the first turn, and what helps", async (stop) => {
	const { page } = await openRun(
		{
			first_turn: { status: "failed", stop_reason: "budget_reached", event_seq: 6, updated_at: at },
		},
		{ budgetStop: { reason: "limit_reached", budget: null, limit: stop.limit } },
	)
	await waitFor(() => expect(problem(page.container)?.textContent).toContain(stop.says))
	expect(control(page.container, "Review automation") !== undefined).toBe(stop.link)
	expect(control(page.container, "Show failed turn")).toBeDefined()
})

it("shows why the first turn failed like any failed step, with the way to the turn and the keys", async () => {
	const { page } = await openRun(firstTurn("failed"), { error: rejectedKey })
	await waitFor(() => expect(problem(page.container)?.textContent).toContain(rejectedKey.message))
	expect(control(page.container, "Show failed turn")?.getAttribute("href")).toContain(
		`/sessions/${SESSION}?`,
	)
	expect(control(page.container, "Open model provider keys (new tab)")?.getAttribute("href")).toBe(
		"/models#provider-credentials",
	)
	expect(page.container.textContent?.split(rejectedKey.message)).toHaveLength(2)
})

it("shows a viewer the request without either decision", async () => {
	const wait = {
		node: "ask",
		kind: "approval",
		message: "Pay?",
		expires_at: new Date(Date.now() + 60_000).toISOString(),
	} as const
	const { page, asked } = await openRun(
		{ status: "waiting", session_id: null, wait },
		{ role: "viewer" },
	)
	await page.findByText("Pay?")
	expect(control(page.container, "Approve")).toBeUndefined()
	expect(control(page.container, "Decline")).toBeUndefined()
	expect(asked).toContain("/v1/auth/verify")
})

it("names the values an approval message is missing above its buttons", async () => {
	const wait = {
		node: "ask",
		kind: "approval",
		message: "Pay  EUR?",
		absent_references: ["trigger.body.amount"],
		expires_at: new Date(Date.now() + 60_000).toISOString(),
	} as const
	const { page } = await openRun({ status: "waiting", session_id: null, wait })
	const approve = await waitFor(() => {
		const button = control(page.container, "Approve")
		expect(button).toBeDefined()
		return button
	})
	const missing = page.getByText("No value for trigger.body.amount")
	expect(missing.compareDocumentPosition(approve!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
})

it("retires expired branch approvals while another branch still waits", async () => {
	const { page, asked } = await openRun({
		status: "waiting",
		session_id: null,
		branch_waits: [-1000, 60_000].map((offset, index) => ({
			branch_id: `wfbranch_${index}`,
			node: "review",
			kind: "approval" as const,
			message: index === 0 ? "Reserve it?" : "Accept the price?",
			expires_at: new Date(Date.now() + offset).toISOString(),
		})),
	})
	await page.findByText("Expired")
	expect(await page.findAllByRole("button", { name: "Approve" })).toHaveLength(1)
	expect(page.getAllByRole("button", { name: "Decline" })).toHaveLength(1)
	expect(asked.some((path) => path.endsWith("/approval"))).toBe(false)
})

it("names the branch whose approval was recorded", async () => {
	const { page } = await openRun({
		status: "waiting",
		session_id: null,
		branch_waits: ["Reserve it?", "Accept the price?"].map((message, index) => ({
			branch_id: `wfbranch_${index}`,
			node: "review",
			kind: "approval" as const,
			message,
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		})),
	})
	const approve = await waitFor(() => {
		const button = control(page.container, "Approve")
		expect(button).toBeDefined()
		return button
	})
	approve?.click()
	await page.findByText("Approval recorded: Reserve it?")
})

it("leads from a refused HTTP step to the credential it uses", async () => {
	const { page } = await openRun(failedStep, { nodes: register })
	await waitFor(() =>
		expect(control(page.container, "Open credential (new tab)")?.getAttribute("href")).toBe(
			"/vaults/vlt_orders?credential=cred_orders",
		),
	)
	expect(control(page.container, "Open model provider keys (new tab)")).toBeUndefined()
})

it("reruns a failed run from the workflow's entry and repeats a lost request with its key", async () => {
	let lost = true
	const { page, reruns } = await openRun(failedStep, {
		nodes: register,
		rerun: () =>
			lost
				? { status: 503, body: { error: { message: "The service is restarting." } } }
				: { status: 201, body: { ...started, id: "arun_auto_sweep_5", run: 5 } },
	})
	const rerun = await waitFor(() => {
		const button = control(page.container, "Rerun")
		expect(button).toBeDefined()
		return button
	})
	rerun?.click()
	await waitFor(() => expect(page.container.textContent).toContain("The service is restarting."))
	lost = false
	control(page.container, "Retry run")?.click()
	await waitFor(() => expect(page.container.textContent).toContain("Run #5"))
	expect(reruns.map(({ search }) => search)).toEqual(["?start=register", "?start=register"])
	expect(new Set(reruns.map(({ key }) => key)).size).toBe(1)
	expect(reruns[0]?.key).toBeTruthy()
})

it("offers a rerun after retrying a failed access check", async () => {
	const { page, reruns } = await openRun(failedStep, { nodes: register, failAccessOnce: true })
	const retry = await page.findByRole("button", { name: "Retry access check" })
	expect(control(page.container, "Rerun")).toBeUndefined()
	retry.click()
	await waitFor(() => expect(control(page.container, "Rerun")).toBeDefined())
	expect(reruns).toEqual([])
})

it.each([
	["to a viewer", { role: "viewer" }],
	["for an archived Automation", { status: "archived" }],
] as const)("offers no rerun %s", async (_, options) => {
	const { page, asked } = await openRun(failedStep, { nodes: register, ...options })
	await waitFor(() => expect(control(page.container, "Open credential (new tab)")).toBeDefined())
	await waitFor(() => expect(asked).toContain("/v1/auth/verify"))
	await new Promise((resolve) => {
		setTimeout(resolve, 50)
	})
	expect(control(page.container, "Rerun")).toBeUndefined()
})

it("does not ask why when the first turn completed", async () => {
	const { page, asked } = await openRun(firstTurn("completed"))
	expect(problem(page.container)).toBeUndefined()
	expect(asked).not.toContain(`/v1/sessions/${SESSION}/runs`)
})

it("links a failed child run from the problem and from its step", async () => {
	const { page } = await openRun(childFailed)
	const childLinks = () =>
		Array.from(page.container.querySelectorAll("a")).filter(
			({ textContent }) => textContent === "Open child run",
		)
	await waitFor(() => expect(childLinks()).toHaveLength(2), { timeout: 10_000 })
	const links = childLinks()
	expect(links.map((link) => link.getAttribute("href"))).toEqual([
		"/automations/auto_new_orders/runs/12",
		"/automations/auto_new_orders/runs/12",
	])
	expect(links.filter((link) => problem(page.container)?.contains(link))).toHaveLength(1)
})

it.each(["member", "viewer"])("rechecks access on run history for a %s", async (role) => {
	let checks = 0
	stubApi(() => (++checks === 1 ? { status: 503, body: {} } : { body: { role } }))
	const page = await mountView("/automations", (container) =>
		BrowserHost.mountEffect(
			AutomationRunHistoryRows,
			Effect.succeed({
				automation: AUTOMATION,
				start: "start",
				filter: "all" as const,
				zone: "UTC",
				rows: [
					started,
					{ ...started, id: "arun_auto_sweep_5", run: 5, status: "running" as const },
				],
				pages: [],
				requested: null,
				controlsBlocked: false,
				archived: false,
				runPending: false,
				runPaths: {},
				narrowHistory: role === "viewer",
				empty: "Empty",
			}),
			container,
		),
	)
	const button = () => page.queryByRole("button", { name: "Rerun #4" })
	const retry = await page.findByRole("button", { name: "Retry access check" })
	expect(page.queryByRole("button", { name: "Cancel run #5" })).toBeNull()
	expect(button()).toBeNull()
	await click(retry)
	await waitFor(() => expect(page.queryByRole("button", { name: /access/u })).toBeNull())
	expect(checks).toBe(2)
	expect(page.queryByRole("button", { name: "Cancel run #5" }) !== null).toBe(role === "member")
	expect(button() !== null).toBe(role === "member")
})
