// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { expect, it, vi } from "vitest"
import type { JsonAutomationRun } from "../src/api.ts"
import { click, mountRoute, stubApi } from "./native-dom.ts"

vi.setConfig({ testTimeout: 30_000 })

const at = "2027-01-04T09:00:00.000Z"
const next = "2027-01-05T09:00:00.000Z"
const automation = {
	id: "auto_1",
	type: "automation",
	metadata: {},
	start: "agent",
	nodes: { agent: { type: "agent" } },
	name: "Morning report",
	description: null,
	agent: { id: "agent_1", version: 1 },
	environment_id: "env_1",
	initial_events: [{ type: "user.message", content: [{ type: "text", text: "Report." }] }],
	schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
	status: "active",
	pause_reason: null,
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse",
	approvals: "refuse",
	run_count: 0,
	revision: 1,
	upcoming_runs_at: [at, next],
	last_run_at: null,
	created_at: "2027-01-03T12:00:00.000Z",
	updated_at: "2027-01-03T12:00:00.000Z",
	archived_at: null,
} satisfies JsonAutomation
const run = {
	id: "arun_auto_1_1",
	type: "automation_run",
	automation_id: "auto_1",
	run: 1,
	status: "succeeded",
	steps: [],
	trigger: { type: "schedule", scheduled_at: at },
	agent: automation.agent,
	session_id: null,
	error: null,
	created_at: at,
} satisfies JsonAutomationRun

it.each(["/automations/auto_1", "/automations/runs"])(
	"shows a scheduled run on %s while the page stays open",
	async (path) => {
		vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] })
		let ran = false
		stubApi((request) => {
			const { pathname } = new URL(request.path, "http://dashboard.test")
			if (pathname === "/v1/automations/auto_1") {
				return { body: { ...automation, upcoming_runs_at: ran ? [next] : [at, next] } }
			}
			if (pathname === "/v1/automation_runs" || pathname === "/v1/automations/auto_1/runs") {
				return { body: { data: ran ? [run] : [], next_page: null } }
			}
			return { body: { data: [], next_page: null } }
		})
		const page = await mountRoute(path)
		const upcoming = () => page.queryAllByText(/^\w+, Jan \d, .*9:00\sAM/u).length
		try {
			await page.findByText(/^No (?:workflow )?runs yet\.$/u, {}, { timeout: 10_000 })
			if (path === "/automations/auto_1") {
				await waitFor(() => expect(upcoming()).toBe(2))
			}
			ran = true
			await vi.advanceTimersByTimeAsync(15_000)
			await waitFor(() => expect(page.container.textContent).toContain("#1"))
			expect(page.queryByText(/^No (?:workflow )?runs yet\.$/u)).toBeNull()
			if (path === "/automations/auto_1") {
				await waitFor(() => expect(upcoming()).toBe(1))
			}
		} finally {
			await page.unmount()
			vi.useRealTimers()
		}
	},
)

it.each([
	["/automations/auto_1", "/v1/automations/auto_1/runs", "Older runs"],
	["/automations/runs", "/v1/automation_runs", "Load more"],
])(
	"stops refreshing the list on %s by the clock once it is longer",
	async (path, endpoint, more) => {
		vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] })
		const reads: Array<string | null> = []
		stubApi((request) => {
			const { pathname, searchParams } = new URL(request.path, "http://dashboard.test")
			if (pathname === "/v1/automations/auto_1") {
				return { body: automation }
			}
			if (pathname === endpoint) {
				const cursor = searchParams.get("page")
				reads.push(cursor)
				return {
					body:
						cursor === null
							? { data: [{ ...run, id: "arun_auto_1_2", run: 2 }], next_page: "older" }
							: { data: [run], next_page: null },
				}
			}
			return { body: { data: [], next_page: null } }
		})
		const page = await mountRoute(path)
		try {
			await click(await page.findByRole("button", { name: more }, { timeout: 10_000 }))
			await waitFor(() => expect(page.container.textContent).toMatch(/#1(?!\d)/u))
			expect(reads).toEqual([null, "older"])
			// The timer set for the first page alone may still end once.
			await vi.advanceTimersByTimeAsync(20_000)
			const settled = reads.length
			expect(settled).toBeLessThanOrEqual(4)
			await vi.advanceTimersByTimeAsync(60_000)
			expect(reads.length).toBe(settled)
		} finally {
			await page.unmount()
			vi.useRealTimers()
		}
	},
)

it("keeps the approvals in place until somebody refreshes them", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] })
	const waiting = (number: number) => ({
		...run,
		id: `arun_auto_1_${number}`,
		run: number,
		automation_name: "Morning report",
		status: "waiting",
		wait: {
			node: "review",
			kind: "approval",
			visit: 1,
			message: `Request ${number}`,
			expires_at: "2099-01-05T09:00:00.000Z",
		},
	})
	let numbers = [1]
	stubApi((request) => ({
		body: {
			data: request.path.startsWith("/v1/automation_runs") ? numbers.map(waiting) : [],
			next_page: null,
		},
	}))
	const page = await mountRoute("/automations/approvals")
	try {
		await page.findByText("Request 1", {}, { timeout: 10_000 })
		numbers = [2, 1]
		await vi.advanceTimersByTimeAsync(60_000)
		expect(page.queryByText("Request 2")).toBeNull()
		await click(page.getByRole("button", { name: "Refresh" }))
		await page.findByText("Request 2", {}, { timeout: 10_000 })
	} finally {
		await page.unmount()
		vi.useRealTimers()
	}
})

it("says what a new Automation still needs while it cannot be created", async () => {
	stubApi(() => ({ body: { data: [], next_page: null } }))
	const page = await mountRoute("/automations/new")
	const needs = "Choose an agent and an environment to continue."
	try {
		const reason = await page.findByText(needs, {}, { timeout: 10_000 })
		expect(reason.getAttribute("role")).toBe("status")
		const create = page.getByRole("button", { name: "Create automation" })
		expect(create.hasAttribute("disabled")).toBe(true)
		await click(page.getByRole("button", { name: "Build a workflow" }))
		await waitFor(() => expect(page.queryByText(needs)).toBeNull())
	} finally {
		await page.unmount()
	}
})
