import { expect, it, vi } from "vitest"
import { DASHBOARD_KEY_HEADER } from "../session-scope.ts"
import { keepsTab } from "../src/signed-in-key.ts"

it.each([
	["the same key over a page", true, "a", "a", true],
	["another key over a page", true, "a", "b", false],
	["a key the server does not name over a page", true, "a", undefined, false],
	["a page whose key was never named", true, undefined, "a", false],
	["no named key at all over a page", true, undefined, undefined, false],
	["the first visit or sign-in of a tab", false, undefined, "a", true],
	["a visit with the same key", false, "a", "a", true],
	["a visit whose key the server does not name", false, "a", undefined, true],
	["a visit with another key", false, "a", "b", false],
] as const)("%s", (_case, overPage, before, after, keeps) => {
	expect(keepsTab(overPage, before, after)).toBe(keeps)
})

it("loads a tab afresh once for another key, and never for the same or an unknown one", async () => {
	const answer = (key?: string) =>
		new Response(null, key === undefined ? {} : { headers: { [DASHBOARD_KEY_HEADER]: key } })
	const load = async () => {
		vi.resetModules()
		return import("../src/signed-in-key.ts")
	}
	const tab = await load()
	const visits = ["a", "a", undefined, undefined, "a", "a", "b"]
	expect(visits.map((key) => tab.changeKey(answer(key), false))).toEqual([
		true,
		true,
		true,
		true,
		true,
		true,
		false,
	])
	const loaded = await load()
	expect(["b", "b"].map((key) => loaded.changeKey(answer(key), false))).toEqual([true, true])
	expect(loaded.changeKey(answer("b"), true)).toBe(true)
	expect(loaded.changeKey(answer(), true)).toBe(false)
})
