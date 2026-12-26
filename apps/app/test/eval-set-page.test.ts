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

it("says why a case of a running run waits, and shows the others as running or graded", async () => {
	const summary = {
		cases: 3,
		settled: 1,
		passed: 1,
		failed: 0,
		pass_rate: 1,
		input_tokens: 0,
		output_tokens: 0,
		cost_micro_usd: 0,
		unpriced_requests: 0,
		p50_latency_ms: null,
		p90_latency_ms: null,
	}
	const reason = "The decision model could not be reached."
	const result = {
		session_id: null,
		run_status: "completed",
		passed: null,
		grades: [],
		text: "Your refund is on its way.",
		latency_ms: null,
		usage: null,
		cost_micro_usd: null,
		unpriced_requests: 0,
	}
	const run = {
		type: "eval_run",
		id: "evrun_waits",
		eval_set_id: set.id,
		eval_set_version: 2,
		agent_id: "agent_1",
		agent_version: 1,
		system: null,
		status: "running",
		summary,
		results: [
			{ ...result, case_id: "waits", waiting_reason: reason },
			{ ...result, case_id: "runs", run_status: "running", text: null },
			{ ...result, case_id: "graded", passed: true },
		],
		created_at: at,
		completed_at: null,
	}
	stubApi(({ path }) => ({
		body:
			path === `/v1/eval_sets/${set.id}`
				? set
				: path === `/v1/eval_runs/${run.id}`
					? run
					: path === "/auth/session"
						? {}
						: { data: [], next_page: null },
	}))
	const page = await mountRoute(`/evals/${set.id}/runs/${run.id}`)
	try {
		const rowOf = async (name: string) =>
			(await page.findByText(name)).closest("tr")?.textContent ?? ""
		expect(await rowOf("waits")).toContain(`WaitingYour refund is on its way.${reason}`)
		expect(await rowOf("runs")).toContain("Running")
		expect(await rowOf("graded")).toContain("Passed")
		expect(page.getAllByText(reason)).toHaveLength(1)
	} finally {
		await page.unmount()
	}
})
