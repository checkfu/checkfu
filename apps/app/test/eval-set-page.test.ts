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
