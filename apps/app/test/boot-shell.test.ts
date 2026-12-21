// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { resolve } from "node:path"
import { THEME_SCRIPT } from "@checkfu/ui/theme-script"
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { signedIn } from "../src/session-early.ts"
import { mountRoute, settle, stubApi } from "./native-dom.ts"

afterEach(() => {
	window.checkfuSession = undefined
	vi.unstubAllGlobals()
	document.documentElement.className = ""
})

it("draws the shell and the shape of a page while the session is being checked", async () => {
	let answer: () => void = () => undefined
	const held = new Promise<void>((resolve) => {
		answer = resolve
	})
	const calls = stubApi(async ({ path }) => {
		if (path === "/auth/session") {
			await held
			return { status: 204, body: null }
		}
		return { body: { data: [], next_page: null, prev_page: null } }
	})
	const page = await mountRoute("/agents")
	await settle()
	// Waiting for the answer: the sidebar, Find and the workspace's place are there, with the page's shape.
	const links = [...page.container.querySelectorAll("#dashboard-navigation a")]
	const boot = document.createElement("template")
	boot.innerHTML = readFileSync(resolve(import.meta.dirname, "../index.html"), "utf8")
	expect(boot.content.querySelectorAll(".boot-link")).toHaveLength(links.length)
	expect(boot.content.querySelector(".frame-panel .page-skeleton")).not.toBeNull()
	expect(page.container.querySelector(".frame-panel #dashboard-main")).not.toBeNull()
	expect(links.length).toBeGreaterThan(5)
	expect(page.getByRole("button", { name: "Find a page" })).toBeTruthy()
	expect(page.container.querySelector(".page-skeleton")).not.toBeNull()
	// the line the journeys read, inside the status the shape stands in
	expect(page.getByText("Checking session…").closest("[role=status]")?.className).toContain(
		"page-skeleton",
	)
	// Nothing that needs a session was asked for before it was known.
	expect(calls.filter(({ path }) => path !== "/auth/session")).toEqual([])
	answer()
	await waitFor(() => expect(page.getByRole("button", { name: /^Workspace:/u })).toBeTruthy())
	// The links that were drawn are the ones that stay.
	expect([...page.container.querySelectorAll("#dashboard-navigation a")]).toEqual(links)
	expect(page.queryByText("Checking session…")).toBeNull()
})

it("asks the session once when it is asked for before the app is loaded", async () => {
	const calls = stubApi(() => ({ status: 204, body: null }))
	// the page's first script asks
	runInNewContext(THEME_SCRIPT, {
		localStorage,
		document,
		window,
		location: { pathname: "/sessions" },
		fetch,
	})
	expect(await signedIn()).toBe(true)
	expect(calls.filter(({ path }) => path === "/auth/session")).toHaveLength(1)
	// An answer is used once: the next check asks again.
	expect(await signedIn()).toBe(true)
	expect(calls.filter(({ path }) => path === "/auth/session")).toHaveLength(2)
})

it("asks for itself when no early check was started", async () => {
	const calls = stubApi(() => ({ status: 401, body: {} }))
	expect(await signedIn()).toBe(false)
	expect(calls.filter(({ path }) => path === "/auth/session")).toHaveLength(1)
})

it("asks nothing early on the sign-in page", () => {
	const calls = stubApi(() => ({ status: 204, body: null }))
	runInNewContext(THEME_SCRIPT, {
		localStorage,
		document,
		window,
		location: { pathname: "/sign-in" },
		fetch,
	})
	expect(calls).toHaveLength(0)
	expect(window.checkfuSession).toBeUndefined()
})

it("has the shell's shape in the page before any script runs, and not on the sign-in page", () => {
	stubApi(() => ({ status: 204, body: null }))
	const html = readFileSync(resolve(import.meta.dirname, "../index.html"), "utf8")
	expect(html).toContain('class="boot"')
	expect(html).toContain("page-skeleton")
	expect(html).not.toContain('<p role="status">Loading Checkfu…</p>')
	for (const [path, signingIn] of [
		["/sign-in", true],
		["/sessions", false],
	] as const) {
		window.history.pushState({}, "", path)
		document.documentElement.className = ""
		// the script the page runs first, as the worker's policy allows it
		runInNewContext(THEME_SCRIPT, {
			localStorage,
			document,
			window,
			location: window.location,
			fetch,
		})
		expect(document.documentElement.classList.contains("signing-in")).toBe(signingIn)
		expect(document.documentElement.classList.contains("light")).toBe(true)
	}
})
