// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { runCostNotice } from "../src/pages/EvalRunStart.ts"
import { click, mountRoute, stubApi } from "./native-dom.ts"

const at = "2026-12-25T12:00:00Z"
const setPath = "/v1/eval_sets/evset_refunds"
const set = {
	type: "eval_set",
	id: "evset_refunds",
	name: "Refunds",
	version: 3,
	cases: [
		{ id: "late", input: "It is late.", expected: "refund" },
		{ id: "broken", input: "It is broken.", expected: "refund" },
	],
	graders: [{ type: "contains" }, { type: "rubric", rubric: "Is it polite?" }],
	created_at: at,
	updated_at: at,
}
const agent = { id: "agent_1", name: "Helper", archived_at: null, version: 2 }
const list = (data: ReadonlyArray<unknown>) => ({ body: { data, next_page: null } })

beforeAll(async () => {
	await import("../src/pages/Evals.ts")
})
afterEach(() => vi.unstubAllGlobals())

const openForm = async (
	start: (attempt: number) => { status?: number; body: unknown },
	currentSet = () => set,
) => {
	let attempts = 0
	const sent = stubApi(({ path: url, method }) => {
		const [path] = url.split("?")
		if (path === "/v1/eval_runs" && method === "POST") {
			attempts += 1
			return start(attempts)
		}
		return path === setPath
			? { body: currentSet() }
			: path === "/v1/agents"
				? list([agent])
				: path === "/v1/agents/agent_1/versions"
					? list([
							{ version: 2, updated_at: at },
							{ version: 1, updated_at: at },
						])
					: path === "/auth/session"
						? { body: {} }
						: list([])
	})
	const page = await mountRoute("/evals/evset_refunds")
	const run = await page.findByRole<HTMLButtonElement>("button", { name: "Run" })
	await waitFor(() => expect(run.disabled).toBe(false))
	await click(run)
	const choose = async (label: string, value: string) => {
		const field = await page.findByLabelText<HTMLSelectElement>(label)
		await waitFor(() => expect([...field.options].map((option) => option.value)).toContain(value))
		field.value = value
		field.dispatchEvent(new Event("change", { bubbles: true }))
	}
	await choose("Agent", "agent_1")
	await choose("Agent version", "1")
	await click(page.getByRole("button", { name: "Continue" }))
	const runs = () =>
		sent.filter(({ path, method }) => path === "/v1/eval_runs" && method === "POST")
	return { page, runs }
}

it("says what a run costs before it starts, and starts nothing until then", async () => {
	const { page, runs } = await openForm(() => ({
		status: 400,
		body: { error: { type: "invalid_request_error", message: "The workspace is paused." } },
	}))
	try {
		await page.findByText(
			"Run 2 cases against Helper v1? Each case costs model calls. The rubric asks the decision model 2 questions, and each question costs a model call too. A run cannot be stopped once it has started.",
		)
		expect(runs()).toHaveLength(0)
		await click(page.getByRole("button", { name: "Start run" }))
		await page.findByText("The workspace is paused.")
		expect(runs().map(({ body }) => body)).toEqual([
			{ eval_set_id: "evset_refunds", eval_set_version: 3, agent_id: "agent_1", agent_version: 1 },
		])
		await click(page.getByRole("button", { name: "Continue" }))
		await click(await page.findByRole("button", { name: "Start run" }))
		await waitFor(() => expect(runs()).toHaveLength(2))
		const [first, second] = runs().map(({ headers }) => headers.get("idempotency-key"))
		expect(first).toBeTruthy()
		expect(second).not.toBe(first)
	} finally {
		await page.unmount()
	}
})

it("asks for the same run again after the answer to its start was lost", async () => {
	let latest = set
	const { page, runs } = await openForm(
		() => {
			throw new TypeError("Failed to fetch")
		},
		() => latest,
	)
	try {
		await click(await page.findByRole("button", { name: "Start run" }))
		await page.findByText(
			/you get that run, not a second one\. Before you cancel, look for it in the runs below\./u,
		)
		latest = {
			...set,
			version: 4,
			cases: [...set.cases, { id: "new", input: "New", expected: "ok" }],
		}
		await click(page.getByRole("button", { name: "Refresh" }))
		await page.findByText("v4")
		await click(page.getByRole("button", { name: "Try again" }))
		await waitFor(() => expect(runs()).toHaveLength(2))
		const [first, second] = runs().map(({ headers }) => headers.get("idempotency-key"))
		expect(first).toBeTruthy()
		expect(second).toBe(first)
		expect(runs()[1]?.body).toEqual(runs()[0]?.body)
		expect(page.getByText(/Run 2 cases against Helper v1.*2 questions/u)).toBeTruthy()
	} finally {
		await page.unmount()
	}
})

it("counts one question for each rubric and case", () => {
	expect(runCostNotice("Helper v1", 1, 0)).toBe(
		"Run 1 case against Helper v1? The case costs model calls. A run cannot be stopped once it has started.",
	)
	expect(runCostNotice("Helper v1", 10, 3)).toContain(
		"The 3 rubrics ask the decision model 30 questions,",
	)
})

it("moves the focus into the run form, and back to Run when it closes", async () => {
	stubApi(({ path }) =>
		path === setPath ? { body: set } : path === "/auth/session" ? { body: {} } : list([]),
	)
	const page = await mountRoute("/evals/evset_refunds")
	try {
		const run = await page.findByRole<HTMLButtonElement>("button", { name: "Run" })
		await waitFor(() => expect(run.disabled).toBe(false))
		run.focus()
		await click(run)
		const form = await page.findByRole("region", { name: "Run this eval set" })
		await waitFor(() => expect(document.activeElement).toBe(form))
		const cancel = page.getByRole("button", { name: "Cancel" })
		cancel.focus()
		await click(cancel)
		await waitFor(() => expect(document.activeElement).toBe(run))
	} finally {
		await page.unmount()
	}
})
