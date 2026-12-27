// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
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
		expect(cases).toContain("late-orderInput My order is late. Can I get a refund?Expected refund")
		expect(cases).toContain("greetingInput HelloExpected —")
		expect(page.container.textContent).toContain("rubric: Does the reply say what happens next?")
	} finally {
		await page.unmount()
	}
})

const completedRun = () => {
	const summary = {
		cases: 1,
		settled: 1,
		passed: 0,
		failed: 1,
		pass_rate: 0,
		input_tokens: 0,
		output_tokens: 0,
		cost_micro_usd: 0,
		unpriced_requests: 0,
		p50_latency_ms: null,
		p90_latency_ms: null,
	}
	return {
		id: "evrun_new",
		eval_set_id: set.id,
		agent_id: "agent_helper",
		agent_version: 2,
		system: null,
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
				unpriced_requests: 0,
			},
		],
	}
}

it("keeps the run's replies and sessions beside a comparison", async () => {
	const run = completedRun()
	const { summary } = run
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

it("offers older comparisons on a direct run link even when the first page holds just that run", async () => {
	const run = completedRun()
	const base = `/v1/eval_sets/${set.id}/runs`
	stubApi(({ path }) => ({
		body:
			path === `/v1/eval_runs/${run.id}`
				? run
				: path === base
					? { data: [run], next_page: "older" }
					: path === `${base}?page=older`
						? { data: [{ ...run, id: "evrun_old", agent_version: 1 }], next_page: null }
						: path === `/v1/eval_sets/${set.id}`
							? set
							: { data: [], next_page: null },
	}))
	const href = `/evals/${set.id}/runs/${run.id}`
	const page = await mountRoute(href)
	try {
		const more = await page.findByRole("button", { name: "Load more runs" })
		more.click()
		const link = await page.findByRole("link", { name: /v1$/u })
		expect(link.getAttribute("href")).toBe(`${href}?with=evrun_old`)
		expect(page.queryByRole("button", { name: "Load more runs" })).toBeNull()
	} finally {
		await page.unmount()
	}
})

it("distinguishes missing, waiting and running cases across set versions", async () => {
	const summary = {
		cases: 3,
		settled: 0,
		passed: 0,
		failed: 0,
		pass_rate: null,
		input_tokens: 0,
		output_tokens: 0,
		cost_micro_usd: 0,
		unpriced_requests: 0,
		p50_latency_ms: null,
		p90_latency_ms: null,
	}
	const runOf = (id: string, agent_version: number, waiting: string) => ({
		id,
		eval_set_id: set.id,
		eval_set_version: agent_version,
		agent_id: "agent_1",
		agent_version,
		system: null,
		status: "running",
		summary,
		results: ["first", "second", agent_version === 2 ? "added" : "removed"].map((case_id) => ({
			case_id,
			session_id: null,
			passed: null,
			grades: [],
			text: null,
			latency_ms: null,
			cost_micro_usd: null,
			unpriced_requests: 0,
			...(case_id === waiting ? { waiting_reason: "The provider refused the key." } : {}),
		})),
		created_at: at,
	})
	const base = runOf("evrun_new", 2, "first")
	const other = runOf("evrun_old", 1, "second")
	const runs = new Map([base, other].map((run) => [`/v1/eval_runs/${run.id}`, run]))
	stubApi(({ path }) => ({
		body: path.includes("/compare")
			? {
					base: { eval_run_id: base.id, agent_version: 2, system: null, summary },
					other: { eval_run_id: other.id, agent_version: 1, system: null, summary },
					better: "undecided",
					cases: ["first", "second", "added", "removed"].map((case_id) => ({
						case_id,
						base_passed: null,
						other_passed: null,
					})),
				}
			: path === `/v1/eval_sets/${set.id}`
				? set
				: (runs.get(path) ?? { data: [], next_page: null }),
	}))
	const page = await mountRoute(`/evals/${set.id}/runs/evrun_new?with=evrun_old`)
	try {
		const table = await page.findByRole("table", { name: "Cases side by side" })
		await waitFor(() => {
			const verdicts = [...table.querySelectorAll("tbody tr")].map((row) =>
				[...row.querySelectorAll("td")].slice(1).map((cell) => cell.textContent),
			)
			expect(verdicts).toEqual([
				[expect.stringMatching(/v2.* Waiting$/u), expect.stringMatching(/v1.* Running$/u)],
				[expect.stringMatching(/v2.* Running$/u), expect.stringMatching(/v1.* Waiting$/u)],
				[expect.stringMatching(/v2.* Running$/u), expect.stringMatching(/v1.* Not in this run$/u)],
				[expect.stringMatching(/v2.* Not in this run$/u), expect.stringMatching(/v1.* Running$/u)],
			])
		})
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
