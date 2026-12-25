// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { mountRoute, stubApi } from "./native-dom.ts"

const AUTOMATION = "auto_sweep"
const SESSION = "sess_auto_sweep_4"
const at = "2026-12-19T10:00:00.000Z"
const agent = { id: "agent_triage", version: 1 }

beforeAll(() => import("../src/pages/AutomationRun.ts"))
afterEach(() => {
	vi.unstubAllGlobals()
})

const openRun = async (status: "failed" | "completed", error: { message: string } | null) => {
	const asked: Array<string> = []
	stubApi(({ path }) => {
		const { pathname } = new URL(path, "https://dashboard.test")
		asked.push(pathname)
		switch (pathname) {
			case "/auth/session":
				return { body: {} }
			case `/v1/automations/${AUTOMATION}`:
				return {
					body: {
						id: AUTOMATION,
						type: "automation",
						name: "Inbox sweep",
						status: "active",
						schedule: null,
						start: "agent",
						nodes: { agent: { type: "agent" } },
						agent,
						created_at: at,
						updated_at: at,
						archived_at: null,
					},
				}
			case `/v1/automations/${AUTOMATION}/runs/4`:
				return {
					body: {
						id: "arun_auto_sweep_4",
						type: "automation_run",
						automation_id: AUTOMATION,
						run: 4,
						status: "started",
						trigger: { type: "manual" },
						agent,
						session_id: SESSION,
						error: null,
						first_turn: {
							status,
							stop_reason: status === "failed" ? "retries_exhausted" : "end_turn",
							event_seq: 6,
							updated_at: at,
						},
						created_at: at,
					},
				}
			case `/v1/sessions/${SESSION}/runs`:
				return { body: { data: [{ turn: 1, error }], next_page: null } }
			case `/v1/agents/${agent.id}`:
				return { body: { ...agent, name: "Triage" } }
			default:
				return { status: 404, body: { error: { message: `No ${pathname}` } } }
		}
	})
	const page = await mountRoute(`/automations/${AUTOMATION}/runs/4`)
	await waitFor(() => expect(page.container.textContent).toContain("Recorded"), { timeout: 10_000 })
	return { page, asked }
}

it("says on a failed run why its first turn failed", async () => {
	const { page } = await openRun("failed", { message: "Anthropic returned 401: invalid x-api-key" })
	await waitFor(() =>
		expect(page.container.textContent).toContain(
			"Failed: Anthropic returned 401: invalid x-api-key",
		),
	)
})

it("does not ask why when the first turn completed", async () => {
	const { page, asked } = await openRun("completed", null)
	expect(page.container.textContent).not.toContain("First turn")
	expect(asked).not.toContain(`/v1/sessions/${SESSION}/runs`)
})
