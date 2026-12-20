// @vitest-environment happy-dom
import type { JsonAgent } from "@checkfu/sdk/client"
import { waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { click, mountRoute, stubApi } from "./native-dom.ts"

const AT = "2026-12-19T00:00:00.000Z"
const CHANGE = "Work in small steps and reply within a few tool calls."
const SET = "evset_0123456789abcdef01234567"

const agentAt = (version: number, system: string): JsonAgent => ({
	type: "agent",
	metadata: {},
	draft: null,
	harness: "pi",
	id: "agent_1",
	version,
	name: "Slow desk",
	model: { id: "claude-sonnet-5-5" },
	system,
	description: null,
	mcp_servers: [],
	skills: [],
	subagents: null,
	tools: [],
	created_at: AT,
	updated_at: AT,
	archived_at: null,
})

const totals = (passed: number, status = "completed") => ({
	status,
	summary: { cases: 2, settled: 2, passed },
})

afterEach(() => {
	vi.unstubAllGlobals()
})

it("tests a suggested instruction change on an eval set, applies it after a confirm, and undoes it", async () => {
	let agent = agentAt(1, "Help the person.")
	let tested = false
	const writes: Array<unknown> = []
	const tests: Array<unknown> = []
	stubApi(({ path, method, body }) => {
		const url = new URL(path, "https://dashboard.test")
		switch (url.pathname) {
			case "/auth/session":
				return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture" } }
			case "/v1/agents/agent_1":
				if (method === "POST") {
					writes.push(body)
					const { system } = body as { readonly system: string }
					agent = agentAt(agent.version + 1, system)
				}
				return { body: agent }
			case "/v1/eval_sets":
				return {
					body: {
						data: [{ id: SET, name: "Questions", version: 1, case_count: 2, updated_at: AT }],
						next_page: null,
					},
				}
			case "/v1/agents/agent_1/instruction_suggestions/test":
				tests.push(body)
				tested = true
				return { status: 202, body: {} }
			case "/v1/agents/agent_1/instruction_suggestions": {
				const evalSet = url.searchParams.get("eval_set_id")
				const applied = agent.system?.includes(CHANGE) === true
				return {
					body: {
						type: "instruction_suggestions",
						agent_id: "agent_1",
						agent_version: agent.version,
						eval_set_id: evalSet,
						baseline:
							tested && evalSet !== null ? { eval_run_id: "evrun_base", ...totals(0) } : null,
						data: applied
							? []
							: [
									{
										issue_id: "iss_0123456789abcdef01234567",
										error_type: "model_request_timeout",
										change: CHANGE,
										system: `${agent.system ?? ""}\n\n${CHANGE}`,
										test:
											tested && evalSet !== null
												? { eval_run_id: "evrun_try", ...totals(2), better: "suggestion" }
												: null,
									},
								],
					},
				}
			}
			default:
				throw new Error(`Unexpected request ${method} ${path}`)
		}
	})
	const page = await mountRoute("/agents/agent_1?view=suggestions")
	const table = await page.findByRole("table", { name: "Suggested instruction changes" })
	await within(table).findByText(CHANGE)
	expect(within(table).getByText("Choose an eval set")).toBeDefined()

	const picker = page.getByRole("combobox", { name: "Eval set" })
	await within(picker).findByRole("option", { name: "Questions" })
	;(picker as HTMLSelectElement).value = SET
	picker.dispatchEvent(new Event("change", { bubbles: true }))
	await within(
		await page.findByRole("table", { name: "Suggested instruction changes" }),
	).findByText("Not tested")
	await click(page.getByRole("button", { name: "Test changes" }))
	await page.findByText("Current instructions: 0/2 passed.")
	const after = await page.findByRole("table", { name: "Suggested instruction changes" })
	expect(within(after).getByText("Better")).toBeDefined()
	expect(within(after).getByText(/2\/2 passed/u)).toBeDefined()
	expect(tests).toEqual([{ eval_set_id: SET }])

	await click(
		within(after).getByRole("button", { name: "Apply the change for model_request_timeout" }),
	)
	expect(writes).toEqual([])
	await click(await page.findByRole("button", { name: "Apply as a new version" }))
	await page.findByText("Applied as version 2.")
	expect(writes).toEqual([{ version: 1, system: `Help the person.\n\n${CHANGE}` }])
	await page.findByText("No open failure issue of this version has a suggested instruction change.")

	await click(page.getByRole("button", { name: "Undo" }))
	await waitFor(() => {
		expect(writes).toEqual([
			{ version: 1, system: `Help the person.\n\n${CHANGE}` },
			{ version: 2, system: "Help the person." },
		])
	})
	await within(
		await page.findByRole("table", { name: "Suggested instruction changes" }),
	).findByText(CHANGE)
	expect(page.queryByText("Applied as version 2.")).toBeNull()
})
