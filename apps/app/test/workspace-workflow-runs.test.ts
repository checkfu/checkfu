// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import { afterEach, expect, it, vi } from "vitest"
import { WorkspaceWorkflowRuns } from "../src/pages/WorkspaceWorkflowRuns.ts"
import { click, mountView, stubApi } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it.each([
	{
		status: "failed",
		outcome: "failed",
		first: "FailedModel budget limit reached",
		second: "Failed to startArchived",
	},
	{ status: "succeeded", outcome: "completed", first: "Completed", second: "Completed" },
	{ status: "waiting", outcome: "waiting", first: "Waiting", second: "Waiting" },
] as const)(
	"filters the $status link by displayed outcome on both pages",
	async ({ status, outcome, first, second }) => {
		const history = "/automations/runs?status=" + status + "&automation_id=auto_1"
		const reads: Array<URLSearchParams> = []
		stubApi(({ path }) => {
			const { pathname, searchParams } = new URL(path, "https://app.test")
			if (pathname !== "/v1/automation_runs") {
				return { body: { data: [], next_page: null } }
			}
			reads.push(searchParams)
			const page = searchParams.has("page")
			const run = page ? 1 : 2
			const started = !page && outcome !== "waiting"
			const row = {
				id: "arun_" + run,
				automation_id: "auto_1",
				automation_name: "Catalog",
				run,
				status: started ? "started" : status,
				...(started
					? {
							first_turn: {
								event_seq: 1,
								status: outcome,
								stop_reason: outcome === "failed" ? "budget_reached" : null,
							},
						}
					: {}),
				session_id: started ? "sess_1" : null,
				error:
					page && status === "failed" ? { type: "agent_unavailable", message: "Archived" } : null,
				trigger: { type: "manual" },
				created_at: "2026-01-05T12:00:00.000Z",
			}
			return { body: { data: [row], next_page: page ? null : "older" } }
		})
		const page = await mountView(history, (container) =>
			BrowserHost.mountEffect(
				WorkspaceWorkflowRuns,
				{ status, automation_id: "auto_1" },
				container,
			),
		)
		try {
			const newest = await page.findByRole("link", { name: "Catalog · Run #2" })
			expect(newest.closest("tr")?.textContent).toContain(first)
			expect(
				new URL(newest.getAttribute("href") ?? "", "https://app.test").searchParams.get("from"),
			).toBe(history)
			await click(page.getByRole("button", { name: "Load more" }))
			const older = await page.findByRole("link", { name: "Catalog · Run #1" })
			expect(older.closest("tr")?.textContent).toContain(second)
			expect(reads.map((query) => Object.fromEntries(query))).toEqual([
				{ outcome, automation_id: "auto_1" },
				{ outcome, automation_id: "auto_1", page: "older" },
			])
		} finally {
			await page.unmount()
		}
	},
)
