// @vitest-environment happy-dom
import { beforeAll, expect, it } from "vitest"
import { mountRoute, stubApi } from "./native-dom.ts"

const at = "2026-12-25T12:00:00Z"
const set = {
	type: "eval_set",
	id: "evset_refunds",
	name: "Refunds",
	version: 2,
	cases: [
		{ id: "late-order", input: "My order is late. Can I get a refund?", expected: "refund" },
		{ id: "greeting", input: "Hello" },
	],
	graders: [{ type: "rubric", rubric: "Does the reply say what happens next?" }],
	created_at: at,
	updated_at: at,
}

beforeAll(async () => {
	await import("../src/pages/Evals.ts")
})

it("shows what a set asks and how it is graded", async () => {
	stubApi(({ path }) => ({
		body:
			path === `/v1/eval_sets/${set.id}`
				? set
				: path === "/auth/session"
					? {}
					: { data: [], next_page: null },
	}))
	const page = await mountRoute(`/evals/${set.id}`)
	try {
		const cases = (await page.findByRole("region", { name: "Cases" })).textContent
		expect(cases).toContain("late-orderMy order is late. Can I get a refund?refund")
		expect(cases).toContain("greetingHello—")
		expect(page.container.textContent).toContain("rubric: Does the reply say what happens next?")
	} finally {
		await page.unmount()
	}
})

it("keeps the run's replies and sessions beside a comparison", async () => {
	const summary = {
		cases: 1,
		settled: 1,
		passed: 0,
		failed: 1,
		pass_rate: 0,
		input_tokens: 0,
		output_tokens: 0,
		cost_micro_usd: 0,
		p50_latency_ms: null,
		p90_latency_ms: null,
	}
	const run = {
		id: "evrun_new",
		eval_set_id: set.id,
		agent_id: "agent_helper",
		agent_version: 2,
		eval_set_version: 2,
		status: "completed",
		summary,
		created_at: at,
		results: [
			{
				case_id: "late-order",
				session_id: "sess_late",
				passed: false,
				grades: [{ type: "contains", passed: false, reason: "The word refund is missing." }],
				text: "Please wait.",
				latency_ms: 1,
				cost_micro_usd: 0,
			},
		],
	}
	stubApi(({ path }) => ({
		body: path.includes("/compare")
			? {
					base: { eval_run_id: run.id, agent_version: 2, summary },
					other: { eval_run_id: "evrun_old", agent_version: 1, summary },
					better: "tie",
					cases: [{ case_id: "late-order", base_passed: false, other_passed: true }],
				}
			: path === `/v1/eval_sets/${set.id}`
				? set
				: path.startsWith("/v1/eval_runs/")
					? run
					: path === "/auth/session"
						? {}
						: { data: [], next_page: null },
	}))
	const page = await mountRoute(`/evals/${set.id}/runs/${run.id}?with=evrun_old`)
	try {
		await page.findByRole("table", { name: "Cases side by side" })
		const cases = await page.findByRole("table", { name: "Cases" })
		expect(cases.textContent).toContain("Please wait.The word refund is missing.")
		expect(cases.querySelector("a")?.getAttribute("href")).toBe("/sessions/sess_late")
	} finally {
		await page.unmount()
	}
})
