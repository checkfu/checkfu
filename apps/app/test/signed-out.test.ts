// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { SIGNED_OUT_EVENT } from "../src/signed-out-event.ts"
import { watchSignedOut } from "../src/signed-out.ts"
import { mountRoute, settle, stubApi } from "./native-dom.ts"

const stops: Array<() => void> = []
afterEach(() => {
	for (const stop of stops.splice(0)) {
		stop()
	}
	vi.unstubAllGlobals()
})

const heard = () => {
	const events: Array<Event> = []
	const listener = (event: Event) => events.push(event)
	document.addEventListener(SIGNED_OUT_EVENT, listener)
	stops.push(() => document.removeEventListener(SIGNED_OUT_EVENT, listener))
	return events
}

it("says so once for a refused request to the dashboard's own API, and for no other", async () => {
	stubApi(({ path }) => ({ status: path.startsWith("/ok") ? 200 : 401, body: {} }))
	stops.push(watchSignedOut())
	const events = heard()
	for (const path of [
		"/auth/sign-in",
		"/auth/session",
		"https://api.example.test/v1/agents",
		"/ok/v1",
	]) {
		await fetch(path)
	}
	expect(events).toHaveLength(0)
	await fetch("/v1/agents?limit=100")
	await fetch("/connections/tools", { method: "POST" })
	await fetch("/dashboard/openapi-preview", { method: "POST" })
	expect(events).toHaveLength(3)
})

it("goes back to sign-in when a page's own request is refused and the session is gone", async () => {
	let signedIn = true
	stubApi(({ path }) => {
		if (path === "/auth/session") {
			return signedIn ? { status: 204, body: null } : { status: 401, body: {} }
		}
		return signedIn
			? { body: { data: [], next_page: null, prev_page: null } }
			: { status: 401, body: { error: { message: "Sign in again." } } }
	})
	const page = await mountRoute("/agents")
	await settle()
	expect(page.location().url).toBe("/agents")
	signedIn = false
	await page.navigate("/automations/approvals")
	await waitFor(() => expect(page.location().url).toContain("/sign-in"))
})

it("stays on the page when a request is refused but the session is still good", async () => {
	let refuse = false
	const calls = stubApi(({ path }) => {
		if (path === "/auth/session") {
			return { status: 204, body: null }
		}
		return refuse
			? { status: 401, body: { error: { message: "Not allowed here." } } }
			: { body: { data: [], next_page: null, prev_page: null } }
	})
	const page = await mountRoute("/agents")
	await settle()
	refuse = true
	await page.navigate("/automations/approvals")
	await settle()
	expect(page.location().url).toBe("/automations/approvals")
	// The refusal was checked against the session, which answered.
	expect(calls.filter(({ path }) => path === "/auth/session").length).toBeGreaterThan(1)
})
