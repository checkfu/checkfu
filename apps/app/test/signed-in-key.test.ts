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

const answer = (key?: string) =>
	new Response(null, key === undefined ? {} : { headers: { [DASHBOARD_KEY_HEADER]: key } })
const load = async () => {
	vi.resetModules()
	return import("../src/signed-in-key.ts")
}

it("loads a tab afresh once for another key, and never for the same or an unknown one", async () => {
	const visits = async (...keys: ReadonlyArray<string | undefined>) => {
		const tab = await load()
		return keys.map((key) => tab.visitWithKey(answer(key)))
	}
	expect(await visits("a", "a", undefined, undefined, "a")).toEqual([true, true, true, true, true])
	expect(await visits(undefined, "a", "a")).toEqual([true, true, true])
	expect(await visits("a", undefined, "b", "b")).toEqual([true, true, false, true])
})

it("keeps what was entered over an unnamed visit, and never over an unnamed sign-in", async () => {
	const tab = await load()
	expect(tab.visitWithKey(answer("a"))).toBe(true)
	expect(tab.visitWithKey(answer())).toBe(true)
	expect(tab.signInWithKey(answer("a"), true)).toBe(true)
	expect(tab.signInWithKey(answer(), true)).toBe(false)
	expect(tab.signInWithKey(answer(), false)).toBe(true)
	expect(tab.signInWithKey(answer("a"), true)).toBe(false)
})
