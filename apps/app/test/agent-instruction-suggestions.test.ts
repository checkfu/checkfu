// @vitest-environment happy-dom
import type { JsonAgent } from "@checkfu/sdk/client"
import { waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import "../src/pages/Agent.ts"
import "../src/pages/AgentInstructionSuggestions.ts"
import { click, mountRoute, refreshFromVisibility, stubApi } from "./native-dom.ts"

const AT = "2026-12-19T00:00:00.000Z"
const CHANGE = "Work in small steps and reply within a few tool calls."
const SET = "evset_0123456789abcdef01234567"

const agentAt = (version: number, system: string | null): JsonAgent => ({
	type: "agent",
	metadata: {},
	draft: null,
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

it.each(["Help the person.", null])(
	"tests, confirms and undoes an instruction change from %j",
	async (original) => {
		let agent = agentAt(1, original)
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
						const { system } = body as { readonly system: string | null }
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
		await waitFor(() => {
			const selected = page.getByRole("table", { name: "Suggested instruction changes" })
			expect(within(selected).getByText("Not tested")).toBeDefined()
		})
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
		expect(writes).toEqual([{ version: 1, system: `${original ?? ""}\n\n${CHANGE}` }])
		await page.findByText(
			"No open failure issue of this version has a suggested instruction change.",
		)

		await click(page.getByRole("button", { name: "Undo" }))
		await waitFor(() => {
			expect(writes).toEqual([
				{ version: 1, system: `${original ?? ""}\n\n${CHANGE}` },
				{ version: 2, system: original },
			])
		})
		await within(
			await page.findByRole("table", { name: "Suggested instruction changes" }),
		).findByText(CHANGE)
		expect(page.queryByText("Applied as version 2.")).toBeNull()
	},
)

it("runs a test again when no case finished, and says what it costs", async () => {
	const system = `Help the person.\n\n${CHANGE}`
	interface Run {
		readonly system: string | null
		readonly run_status: string
		readonly passed: number
	}
	const runs = new Map<string, Run>([
		["evrun_base", { system: null, run_status: "completed", passed: 0 }],
		["evrun_errors", { system, run_status: "failed", passed: 0 }],
		["evrun_answered", { system: `${system} Slowly.`, run_status: "completed", passed: 0 }],
	])
	let newest = "evrun_errors"
	const started: Array<unknown> = []
	const keys: Array<string | null> = []
	let lost = true
	const other = "evset_1123456789abcdef01234567"
	const loading = Promise.withResolvers<void>()
	const reply = Promise.withResolvers<void>()
	stubApi(async ({ path, method, body, headers }) => {
		const url = new URL(path, "https://dashboard.test")
		const runId = url.pathname.slice("/v1/eval_runs/".length)
		const run = runs.get(runId)
		if (run !== undefined) {
			return {
				body: {
					type: "eval_run",
					id: runId,
					eval_set_id: SET,
					eval_set_version: 3,
					agent_id: "agent_1",
					agent_version: 1,
					system: run.system,
					status: "completed",
					results: [
						{ case_id: "one", run_status: null },
						{ case_id: "two", run_status: run.run_status },
					],
				},
			}
		}
		const test = (id: string) => ({ eval_run_id: id, ...totals(runs.get(id)?.passed ?? 0) })
		switch (url.pathname) {
			case "/auth/session":
				return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture" } }
			case "/v1/agents/agent_1":
				return { body: agentAt(1, "Help the person.") }
			case "/v1/eval_sets":
				return {
					body: {
						data: [
							{ id: SET, name: "Questions" },
							{ id: other, name: "Other" },
						],
						next_page: null,
					},
				}
			case "/v1/eval_runs":
				started.push(body)
				keys.push(headers.get("idempotency-key"))
				if (lost) {
					lost = false
					throw new TypeError("Failed to fetch")
				}
				runs.set("evrun_again", { system, run_status: "completed", passed: 2 })
				newest = "evrun_again"
				return { status: 202, body: {} }
			case "/v1/agents/agent_1/instruction_suggestions": {
				if (url.searchParams.get("eval_set_id") === other) {
					loading.resolve()
					await reply.promise
					return { body: { agent_version: 1, data: [], baseline: null } }
				}
				const chosen = url.searchParams.has("eval_set_id")
				return {
					body: {
						agent_version: 1,
						baseline: chosen ? test("evrun_base") : null,
						data: [
							{ id: newest, error: "model_request_timeout", system, better: "suggestion" },
							{ id: "evrun_answered", error: "tool_error", system: "", better: "tie" },
						].map(({ id, error, system, better }) => ({
							issue_id: `iss_${error}`,
							error_type: error,
							change: CHANGE,
							system,
							test: chosen ? { ...test(id), better } : null,
						})),
					},
				}
			}
			default:
				throw new Error(`Unexpected request ${method} ${path}`)
		}
	})
	const page = await mountRoute("/agents/agent_1?view=suggestions")
	const picker = await page.findByRole<HTMLSelectElement>("combobox", { name: "Eval set" })
	await within(picker).findByRole("option", { name: "Questions" })
	picker.value = SET
	picker.dispatchEvent(new Event("change", { bubbles: true }))

	await page.findByText("No answer")
	expect(page.getByText("No case finished.")).toBeDefined()
	expect(page.getByText(/Runs 2 cases again\..*costs model calls/u)).toBeDefined()
	expect(page.getByText("Same")).toBeDefined()
	expect(page.queryByText("Better")).toBeNull()
	const again = () => page.getByRole("button", { name: /^Run .* again$/u })

	await click(again())
	await page.findByText(/The connection was lost/u)
	await click(again())
	await page.findByText("Better")
	expect(page.getByText("2/2 passed")).toBeDefined()
	expect(page.queryByText("No answer")).toBeNull()
	const request = {
		eval_set_id: SET,
		eval_set_version: 3,
		agent_id: "agent_1",
		agent_version: 1,
		system,
	}
	expect(started).toEqual([request, request])
	expect(keys[0]).toContain("evrun_errors")
	expect(keys[1]).toBe(keys[0])

	runs.set("evrun_base", { system: null, run_status: "failed", passed: 0 })
	await refreshFromVisibility()
	await page.findByRole("button", { name: "Run the test of the current instructions again" })
	expect(page.getAllByText("Not compared")).toHaveLength(2)
	expect(page.queryByText("Better")).toBeNull()

	picker.value = other
	picker.dispatchEvent(new Event("change", { bubbles: true }))
	await loading.promise
	try {
		expect(page.queryByRole("button", { name: /^Run .* again$/u })).toBeNull()
		expect(page.queryByText("No answer")).toBeNull()
		expect(page.queryAllByText("Not compared")).toHaveLength(0)
		expect(page.getByRole<HTMLButtonElement>("button", { name: "Test changes" }).disabled).toBe(
			true,
		)
	} finally {
		reply.resolve()
	}
	await page.findByText(/No open failure issue/u)
	expect(started).toEqual([request, request])
})

it.each(["baseline", "change", "unmounted"])(
	"refreshes running instruction tests until settled or unmounted (%s)",
	async (last) => {
		vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] })
		let stage: "both" | "one" | "done" = "both"
		const reason =
			"A budget that applies to the workspace is spent, so the decision model was not asked."
		const requests = stubApi(({ path, method }) => {
			const url = new URL(path, "https://dashboard.test")
			const progress = (id: string, kind: string) => ({
				eval_run_id: id,
				...(stage === "both" || (stage === "one" && last === kind)
					? totals(0, "running")
					: totals(2)),
			})
			switch (url.pathname) {
				case "/auth/session":
					return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture" } }
				case "/v1/agents/agent_1":
					return { body: agentAt(1, "Help the person.") }
				case "/v1/eval_sets":
					return { body: { data: [{ id: SET, name: "Questions" }], next_page: null } }
				case "/v1/eval_runs/evrun_base":
				case "/v1/eval_runs/evrun_waits":
					return {
						body: {
							results: [
								{ run_status: "running" },
								{ run_status: "completed", waiting_reason: reason },
							],
						},
					}
				case "/v1/eval_runs/evrun_runs":
					return { body: { results: [{ run_status: "running" }] } }
				case "/v1/agents/agent_1/instruction_suggestions": {
					const chosen = url.searchParams.has("eval_set_id")
					return {
						body: {
							agent_version: 1,
							baseline: chosen ? progress("evrun_base", "baseline") : null,
							data: ["evrun_waits", "evrun_runs", "evrun_runs"].map((id, index) => ({
								issue_id: `iss_${index}`,
								error_type: index === 2 ? "same suggestion" : id,
								change: CHANGE,
								system: id,
								test: chosen
									? { ...progress(id, "change"), better: stage === "done" ? "tie" : "undecided" }
									: null,
							})),
						},
					}
				}
				default:
					throw new Error(`Unexpected request ${method} ${path}`)
			}
		})
		const page = await mountRoute("/agents/agent_1?view=suggestions")
		try {
			const picker = await page.findByRole<HTMLSelectElement>("combobox", { name: "Eval set" })
			await within(picker).findByRole("option", { name: "Questions" })
			picker.value = SET
			picker.dispatchEvent(new Event("change", { bubbles: true }))

			await page.findByText(`Current instructions: 2/2 done. ${reason}`)
			const rowOf = (error: string) => page.getByText(error).closest("tr")?.textContent ?? ""
			expect(rowOf("evrun_waits")).toContain(`Waiting 2/2 done. ${reason}`)
			expect(rowOf("evrun_runs")).toContain("Running 2/2 done")
			expect(rowOf("evrun_runs")).not.toContain("Waiting")

			const reads = (part: string) => requests.filter(({ path }) => path.includes(part)).length
			expect(reads("/eval_runs/evrun_runs")).toBe(1)
			if (last === "unmounted") {
				const count = reads("/instruction_suggestions")
				await page.unmount()
				await vi.advanceTimersByTimeAsync(15_000)
				expect(reads("/instruction_suggestions")).toBe(count)
				return
			}
			stage = "one"
			await vi.advanceTimersByTimeAsync(5500)
			await waitFor(() => expect(page.container.textContent).toContain("2/2 passed"))
			stage = "done"
			await vi.advanceTimersByTimeAsync(5500)
			await waitFor(() => expect(page.getAllByText("Same")).toHaveLength(3))
			expect(reads("/eval_runs/evrun_runs")).toBe(last === "change" ? 2 : 1)
			expect(reads("/eval_runs/evrun_base")).toBe(last === "baseline" ? 2 : 1)
			const count = reads("/instruction_suggestions")
			await vi.advanceTimersByTimeAsync(15_000)
			expect(reads("/instruction_suggestions")).toBe(count)
			expect(requests.filter(({ method }) => method === "POST")).toEqual([])
		} finally {
			await page.unmount()
			vi.useRealTimers()
		}
	},
)

it("requires a new review when the agent changes during confirmation", async () => {
	let agent = agentAt(1, "First")
	let suggested = agent
	const writes: Array<unknown> = []
	stubApi(({ path, method, body }) => {
		switch (new URL(path, "https://dashboard.test").pathname) {
			case "/auth/session":
				return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture" } }
			case "/v1/agents/agent_1":
				if (method === "POST") {
					writes.push(body)
				}
				return { body: agent }
			case "/v1/eval_sets":
				return { body: { data: [], next_page: null } }
			case "/v1/agents/agent_1/instruction_suggestions":
				return {
					body: {
						type: "instruction_suggestions",
						agent_id: "agent_1",
						agent_version: suggested.version,
						eval_set_id: null,
						baseline: null,
						data: [
							{
								issue_id: "iss_0123456789abcdef01234567",
								error_type: "model_request_timeout",
								change: CHANGE,
								system: `${suggested.system}\n\n${CHANGE}`,
								test: null,
							},
						],
					},
				}
			default:
				throw new Error(`Unexpected request ${method} ${path}`)
		}
	})
	const page = await mountRoute("/agents/agent_1?view=suggestions")
	const apply = { name: "Apply the change for model_request_timeout" }
	const confirm = { name: "Apply as a new version" }
	await click(await page.findByRole("button", apply))
	await page.findByRole("button", confirm)
	agent = agentAt(2, "Second")
	await refreshFromVisibility()
	await page.findByText(/The agent changed/)
	expect(page.queryByRole("button", confirm)).toBeNull()
	expect(page.queryByRole("button", apply)).toBeNull()
	suggested = agent
	await refreshFromVisibility()
	await click(await page.findByRole("button", apply))
	await click(await page.findByRole("button", confirm))
	await waitFor(() => expect(writes).toEqual([{ version: 2, system: `Second\n\n${CHANGE}` }]))
})

it("recovers eval set choices without losing the selection or starting tests", async () => {
	const pages: Array<string | null> = []
	const writes: Array<unknown> = []
	const row = (id: string, name: string) => ({
		id,
		name,
		version: 1,
		case_count: 2,
		updated_at: AT,
	})
	stubApi(({ path, method, body }) => {
		const url = new URL(path, "https://dashboard.test")
		if (method === "POST") {
			writes.push(body)
		}
		switch (url.pathname) {
			case "/auth/session":
				return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture" } }
			case "/v1/agents/agent_1":
				return { body: agentAt(1, null) }
			case "/v1/agents/agent_1/instruction_suggestions":
				return { body: { agent_version: 1, baseline: null, data: [] } }
			case "/v1/eval_sets": {
				const cursor = url.searchParams.get("page")
				pages.push(cursor)
				if (pages.length === 1 || pages.length === 3) {
					return {
						status: 503,
						body: { error: { message: "Sets unavailable", type: "api_error" } },
					}
				}
				return {
					body:
						cursor === null
							? { data: [row(SET, "Recent")], next_page: "older" }
							: { data: [row("evset_1123456789abcdef01234567", "Earlier")], next_page: null },
				}
			}
			default:
				throw new Error(path)
		}
	})
	const page = await mountRoute("/agents/agent_1?view=suggestions")
	const retry = { name: "Try again" }
	await click(await page.findByRole("button", retry))
	const picker = page.getByRole<HTMLSelectElement>("combobox", { name: "Eval set" })
	await within(picker).findByRole("option", { name: "Recent" })
	picker.value = SET
	picker.dispatchEvent(new Event("change", { bubbles: true }))
	await click(await page.findByRole("button", { name: "Load more eval sets" }))
	await click(await page.findByRole("button", retry))
	await within(picker).findByRole("option", { name: "Earlier" })
	expect(picker.value).toBe(SET)
	expect(pages).toEqual([null, null, "older", "older"])
	expect(page.queryByRole("button", retry)).toBeNull()
	expect(page.queryByRole("button", { name: "Load more eval sets" })).toBeNull()
	expect(writes).toEqual([])
})

it.each([200, 403])("distinguishes empty and forbidden eval sets (%i)", async (status) => {
	stubApi(({ path }) => {
		switch (new URL(path, "https://dashboard.test").pathname) {
			case "/auth/session":
				return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture" } }
			case "/v1/agents/agent_1":
				return { body: agentAt(1, null) }
			case "/v1/agents/agent_1/instruction_suggestions":
				return { body: { agent_version: 1, baseline: null, data: [] } }
			case "/v1/eval_sets":
				return status === 200
					? { body: { data: [], next_page: null } }
					: { status, body: { error: { type: "permission_error", message: "Cannot read sets" } } }
			default:
				throw new Error(path)
		}
	})
	const page = await mountRoute("/agents/agent_1?view=suggestions")
	await page.findByRole("option", {
		name: status === 200 ? "No eval sets" : "Eval sets unavailable",
	})
	expect(page.getByRole<HTMLSelectElement>("combobox", { name: "Eval set" }).disabled).toBe(true)
	expect(page.queryByRole("button", { name: "Try again" })).toBeNull()
})
