// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { describe, expect, it, vi } from "vitest"
import { automationLinks } from "../src/automation-catalog-navigation.ts"
import { automationRunPathOf } from "../src/automation-run-path.ts"
import { returnTo } from "../src/return-to.ts"
import { selection } from "../src/selection.ts"
import { sessionOrigin } from "../src/session-origin.ts"
import { sessionTitle } from "../src/session-summary.ts"
import { mountRoute, refreshFromVisibility, stubApi } from "./native-dom.ts"

it("links Session provenance to its own canonical Automation run", () => {
	const automation_id = "auto_team_report"
	expect(automationRunPathOf({ automation_id, run_id: "arun_auto_team_report_15" })).toBe(
		"/automations/auto_team_report/runs/15",
	)
	expect(
		automationRunPathOf({ automation_id, run_id: "arun_auto_other_report_15" }),
	).toBeUndefined()
	expect(
		automationRunPathOf({ automation_id, run_id: "arun_auto_team_report_015" }),
	).toBeUndefined()
})

it("keeps the exact step or saved files when a Session links back to a filtered run", () => {
	const run = "/automations/auto_team_report/runs/15"
	const branch = `wfbranch_${"a".repeat(64)}`
	const nested = `wfbranch_${"b".repeat(64)}`
	for (const anchor of [
		"run-step-3",
		"run-files-sess_team_report_15_draft",
		`${branch}-${nested}-run-step-2`,
	]) {
		const href = `${run}?runs=completed&page=previous#${anchor}`
		expect(sessionOrigin(href)).toEqual({ href, label: "Run #15" })
		expect(sessionOrigin(`//outside.invalid${href}`)).toBeUndefined()
	}
	expect(sessionOrigin(`${run}#run-step-0`)).toBeUndefined()
	expect(sessionOrigin(`${run}#${branch}-run-step-0`)).toBeUndefined()
	expect(sessionOrigin(`${run}#unrelated`)).toBeUndefined()
})

it("carries the reviewed Automation catalog through a Session return without accepting other destinations", () => {
	const id = "auto_team_report"
	const catalog = "/automations?page=older&include_archived=true&name=Reading+list"
	const run = automationLinks(id, catalog).run(15, "completed", "previous")
	const href = sessionOrigin(run)?.href
	expect(href).toBe(run)
	const from = new URL(run, "https://dashboard.test").searchParams.get("from")
	expect(automationLinks(id, from ?? undefined).catalog).toBe(`${catalog}#${id}`)
	for (const input of [
		"//outside.invalid/automations?name=Report",
		"/files?name=Report",
		"/automations/another?name=Report",
	]) {
		expect(automationLinks(id, input).detail()).toBe("/automations/auto_team_report")
		expect(automationLinks(id, input).catalog).toBe("/automations")
	}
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

	it("keeps the return address on the dashboard and away from sign-in", () => {
		for (const value of [
			undefined,
			42,
			"",
			"sessions",
			"//evil.example/x",
			String.raw`/\evil.example`,
			"/.//evil.example",
			"/x/..//evil.example",
			"/%2e//evil.example",
			String.raw`/.\\evil.example`,
			String.raw`/x/..\/evil.example`,
			"/\t/evil.example",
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
