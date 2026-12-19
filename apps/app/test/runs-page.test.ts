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
	const runs = await page.findByRole("table", { name: "Runs" })
	await within(runs).findByText("Completed")
	expect(within(runs).getByText("0.4 s")).toBeDefined()

	await click(within(failures).getByRole("link", { name: "model_overloaded_error" }))
	await waitFor(() => {
		expect(page.location().url).toBe("/runs?status=failed&error_type=model_overloaded_error")
	})
	const filtered = await page.findByRole("table", { name: "Runs" })
	await within(filtered).findByText("Failed")
	expect(within(filtered).getByText("model_overloaded_error")).toBeDefined()
	expect(
		within(filtered)
			.getByRole("link", { name: /turn 4/u })
			.getAttribute("href"),
	).toContain("/sessions/sesn_beta")
	expect(asked).toContain("?status=failed&error_type=model_overloaded_error")
})
