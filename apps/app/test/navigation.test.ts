// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { describe, expect, it, vi } from "vitest"
import { returnTo } from "../src/return-to.ts"
import { selection } from "../src/selection.ts"
import { sessionOrigin } from "../src/session-origin.ts"
import { sessionTitle } from "../src/session-summary.ts"
import { mountRoute, refreshFromVisibility, stubApi } from "./native-dom.ts"

it("accepts only dashboard-local Session return origins", () => {
	expect(sessionOrigin("/sessions?status=running", "sess_1")).toEqual({
		href: "/sessions?status=running#session-history-sess_1",
		label: "Sessions",
	})
	expect(sessionOrigin("/agents/agent_1?view=sessions&title=report", "sess_1")).toEqual({
		href: "/agents/agent_1?view=sessions&title=report#session-history-sess_1",
		label: "Agent sessions",
	})
	expect(sessionOrigin("//outside.invalid/sessions")).toBeUndefined()
})

describe("returning after sign-in", () => {
	it("keeps a same-origin path with its search and hash", () => {
		expect(returnTo("/sessions/sess_1?x=1#end")).toBe("/sessions/sess_1?x=1#end")
	})

	it("preserves the return URL and does not recheck access on the sign-in page", async () => {
		const target = "/sessions/sess_1?details=true#end"
		const calls = stubApi(() => ({ status: 401, body: { error: { message: "Sign in again." } } }))
		try {
			const page = await mountRoute(target)
			await waitFor(() => expect(page.location().url).toContain("/sign-in"))
			const href = page.location().url
			expect(new URL(href, "https://dashboard.test").searchParams.get("redirect")).toBe(target)
			await refreshFromVisibility()
			await waitFor(() => expect(page.location().url).toBe(href))
			expect(calls.filter(({ path }) => path === "/auth/session")).toHaveLength(1)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("refuses anything that could leave the dashboard or loop back to sign-in", () => {
		for (const value of [
			undefined,
			42,
			"",
			"sessions",
			"//evil.example/x",
			String.raw`/\evil.example`,
			"https://evil.example/",
			"/sign-in?redirect=/agents",
		]) {
			expect(returnTo(value)).toBeUndefined()
		}
	})
})

describe("choosing an agent or environment", () => {
	const options = [{ id: "a" }, { id: "b" }]

	it("defaults to the first option only until something is chosen", () => {
		expect(selection(options, undefined)).toEqual({ id: "a", gone: false })
		expect(selection(options, "b")).toEqual({ id: "b", gone: false })
	})

	it("asks for a new choice when the chosen one disappears, instead of substituting another", () => {
		expect(selection(options, "c")).toEqual({ id: "", gone: true })
		expect(selection([], "a")).toEqual({ id: "", gone: true })
	})
})

describe("session titles", () => {
	it("treats a blank title as missing", () => {
		expect(sessionTitle({ title: null })).toBeUndefined()
		expect(sessionTitle({ title: "   " })).toBeUndefined()
		expect(sessionTitle({ title: " Plan " })).toBe(" Plan ")
	})
})
