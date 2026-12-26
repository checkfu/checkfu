// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { mountRoute, stubApi, type } from "./native-dom.ts"

vi.mock("../src/effect-ui/DraftQuestion.ts", () => {
	throw new Error("The chunk did not load.")
})
afterEach(() => vi.unstubAllGlobals())

it("keeps the draft and says so when the question cannot load", async () => {
	stubApi(({ path }) =>
		path === "/auth/session"
			? { status: 204, body: null }
			: { body: { data: [], next_page: null } },
	)
	const page = await mountRoute("/artifacts/new-skill")
	const name = await page.findByLabelText<HTMLInputElement>("Skill name", undefined, {
		timeout: 10_000,
	})
	await type(name, "weekly-report")
	void page.navigate("/agents")
	await page.findByText(/^Save your skill changes before you leave/u, undefined, {
		timeout: 10_000,
	})
	expect(page.location().url).toBe("/artifacts/new-skill")
	expect(name.value).toBe("weekly-report")
})
