// @vitest-environment happy-dom
import { waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { click, mountRoute, stubApi } from "./native-dom.ts"

const run = (
	id: string,
	fields: Partial<
		Record<"session_id" | "turn" | "status" | "stop_reason" | "error_type", string | number>
	>,
) => ({
	type: "run",
	id,
	session_id: "sesn_alpha",
	agent_id: "agnt_support",
	agent_version: 2,
	turn: 1,
	status: "completed",
	stop_reason: "end_turn",
	error_type: null,
	actor: null,
	cost_micro_usd: 1500,
	input_tokens: 10,
	output_tokens: 5,
	tool_calls: 0,
	started_at: "2026-12-19T10:00:00.000Z",
	finished_at: "2026-12-19T10:00:03.000Z",
	first_token_ms: 420,
	first_tool_ms: null,
	...fields,
})

afterEach(() => {
	vi.unstubAllGlobals()
})

it("shows failures by error type and lists the runs one of them names", async () => {
	const asked: Array<string> = []
	stubApi(({ path }) => {
		const url = new URL(path, "https://dashboard.test")
		if (url.pathname === "/auth/session") {
			return { body: {} }
		}
		if (url.pathname === "/v1/agents") {
			return { body: { data: [{ id: "agnt_support", name: "Support" }], next_page: null } }
		}
		if (url.pathname !== "/v1/runs") {
			throw new Error(`Unexpected request ${path}`)
		}
		asked.push(url.search)
		if (url.searchParams.get("group_by") === "error_type") {
			return {
				body: {
					data: [],
					next_page: null,
					groups: [
						{
							key: "model_overloaded_error",
							runs: 3,
							completed: 0,
							failed: 3,
							cost_micro_usd: 2_000_000,
							p50_duration_ms: 1000,
							p90_duration_ms: 4200,
							p90_first_token_ms: null,
						},
						{
							key: null,
							runs: 2,
							completed: 0,
							failed: 2,
							cost_micro_usd: 0,
							p50_duration_ms: null,
							p90_duration_ms: null,
							p90_first_token_ms: null,
						},
					],
				},
			}
		}
		const failed = url.searchParams.get("error_type") === "model_overloaded_error"
		return {
			body: {
				data: failed
					? [
							run("srun_sesn_beta_4", {
								session_id: "sesn_beta",
								turn: 4,
								status: "failed",
								stop_reason: "retries_exhausted",
								error_type: "model_overloaded_error",
							}),
						]
					: [run("srun_sesn_alpha_1", {})],
				next_page: null,
			},
		}
	})
	const page = await mountRoute("/runs")
	const failures = await page.findByRole("table", { name: "Failures by error type" })
	await within(failures).findByText("model_overloaded_error")
	expect(within(failures).getByText("3")).toBeDefined()
	expect(within(failures).getByText("4.2 s")).toBeDefined()
	expect(within(failures).getByText("No error recorded").closest("a")).toBeNull()
	expect(page.getByRole("link", { name: "Workflow runs" }).getAttribute("href")).toBe(
		"/automations/runs",
	)
	const runs = await page.findByRole("table", { name: "Runs" })
	await within(runs).findByText("Completed")
	expect(within(runs).getByText("0.4 s")).toBeDefined()
	await within(runs).findByText("Support v2")

	await click(within(failures).getByRole("link", { name: "model_overloaded_error" }))
	await waitFor(() => {
		expect(page.location().url).toBe(
			"/runs?status=failed&error_type=model_overloaded_error&within=30d",
		)
	})
	const filtered = await page.findByRole("table", { name: "Runs" })
	await within(filtered).findByText("Failed")
	expect(within(filtered).getByText("model_overloaded_error")).toBeDefined()
	const opened = within(filtered)
		.getByRole("link", { name: /turn 4/u })
		.getAttribute("href")
	expect(opened).toContain("/sessions/sesn_beta")
	expect(opened).toContain(encodeURIComponent("&within=30d"))
	expect(page.getByRole("heading", { name: "Runs in the last 30 days" })).toBeDefined()
	expect(page.getByRole("heading", { name: "Failures in the last 30 days" })).toBeDefined()
	const list = () => page.getByRole("heading", { name: /^Runs in the last/u })
	await waitFor(() => expect(document.activeElement).toBe(list()))
	const queries = asked.map((query) => new URLSearchParams(query))
	const days = (query: URLSearchParams | undefined) =>
		Math.round((Date.now() - Date.parse(query?.get("from") ?? "")) / 86_400_000)
	expect(days(queries.find((query) => query.has("group_by")))).toBe(30)
	const listed = queries.find((query) => !query.has("group_by") && query.has("error_type"))
	expect(listed?.get("status")).toBe("failed")
	expect(listed?.get("error_type")).toBe("model_overloaded_error")
	expect(days(listed)).toBe(30)

	await page.back()
	await page.findByRole("heading", { name: "Runs in the last 90 days" })
	expect(page.location().url).toBe("/runs")
	expect(queries.find((query) => !query.has("group_by"))?.has("from")).toBe(false)

	const failed = page.getByRole("link", { name: "Failed" })
	failed.focus()
	await click(failed)
	await waitFor(() => expect(page.location().url).toBe("/runs?status=failed"))
	expect(document.activeElement?.textContent).toBe("Failed")
	await click(await page.findByRole("link", { name: "Filter to agent Support" }))
	await waitFor(() => expect(page.location().url).toBe("/runs?status=failed&agent_id=agnt_support"))
	await waitFor(() => expect(document.activeElement).toBe(list()))
	page.getByRole("link", { name: "All runs" }).focus()
	await click(page.getByRole("link", { name: "Clear filters" }))
	await waitFor(() => expect(page.location().url).toBe("/runs"))
	await waitFor(() => expect(document.activeElement).toBe(list()))
})

it("keeps failure rows and counts scoped to the selected Agent version", async () => {
	const asked: Array<URLSearchParams> = []
	stubApi(({ path }) => {
		const url = new URL(path, "https://dashboard.test")
		if (url.pathname === "/auth/session") {
			return { body: {} }
		}
		const q = url.searchParams
		asked.push(q)
		const rows = [1, 2].flatMap((version) => {
			if (q.has("agent_version") && q.get("agent_version") !== String(version)) {
				return []
			}
			return [
				{
					...run(`srun_${version}`, { status: "failed", error_type: "overload", turn: version }),
					agent_version: version,
				},
			]
		})
		return {
			body: {
				data: rows,
				next_page: null,
				groups: [
					{
						key: "overload",
						runs: rows.length,
						completed: 0,
						failed: rows.length,
						cost_micro_usd: 0,
						p50_duration_ms: null,
						p90_duration_ms: null,
						p90_first_token_ms: null,
					},
				],
			},
		}
	})
	const filter = "agent_id=agnt_support&agent_version=2"
	const page = await mountRoute("/runs?status=failed&" + filter + "&error_type=overload")
	const failures = await page.findByRole("table", { name: "Failures by error type" })
	await within(failures).findByText("overload")
	expect(asked.map((q) => [q.get("agent_id"), q.get("agent_version"), q.get("group_by")])).toEqual(
		expect.arrayContaining([
			["agnt_support", "2", null],
			["agnt_support", "2", "error_type"],
		]),
	)
	expect(within(failures).getByText("1")).toBeDefined()
	const runs = await page.findByRole("table", { name: "Runs" })
	expect(within(runs).queryByRole("link", { name: /turn 1/u })).toBeNull()
	expect(within(runs).getByRole("link", { name: /turn 2/u })).toBeDefined()
	expect(within(failures).getByRole("link", { name: "overload" }).getAttribute("href")).toContain(
		filter,
	)
	await click(within(failures).getByRole("link", { name: "overload" }))
	const scoped = "/runs?status=failed&" + filter + "&error_type=overload&within=30d"
	await waitFor(() => expect(page.location().url).toBe(scoped))
	const narrow = await page.findByRole("link", { name: /Filter to agent/u })
	expect(narrow.getAttribute("href")).toBe(scoped)
	await click(narrow)
	expect(page.location().url).toBe(scoped)
	await click(page.getByRole("link", { name: "Completed" }))
	await waitFor(() => expect(page.location().url).toBe("/runs?status=completed&" + filter))
	await page.back()
	await waitFor(() => expect(page.location().url).toContain(filter + "&error_type=overload"))
	for (const bad of [
		"agent_version=2",
		"agent_id=agnt_support&agent_version=-1",
		"agent_id=agnt_support&agent_version=1.2",
	]) {
		asked.length = 0
		await page.navigate("/runs?" + bad)
		await waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(2))
		expect(asked.some((q) => q.has("agent_version"))).toBe(false)
	}
})
