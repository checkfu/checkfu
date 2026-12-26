// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { resolve } from "node:path"
import { THEME_SCRIPT } from "@checkfu/ui/theme-script"
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_KEY_HEADER } from "../tab-key.ts"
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
	expect(await page.findByRole("button", { name: "Find a page" })).toBeTruthy()
	expect(page.container.querySelector(".page-skeleton")).not.toBeNull()
	// the line the journeys read, inside the status the shape stands in
	expect(page.getByText("Checking session…").closest("[role=status]")?.className).toContain(
		"page-skeleton",
	)
	// Nothing that needs a session was asked for before it was known.
	expect(calls.filter(({ path }) => path !== "/auth/session")).toEqual([])
	answer()
	expect(
		await page.findByRole("button", { name: /^Workspace:/u }, { timeout: 10_000 }),
	).toBeTruthy()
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

it("loads afresh for another key on a return or a new address, not when an operation ends", async () => {
	const place = { pathname: "/vaults/new", reload: vi.fn() }
	vi.stubGlobal("location", place)
	let key = "first"
	let answered = Promise.resolve()
	vi.stubGlobal("fetch", async () => {
		const response = new Response(null, { status: 204, headers: { [DASHBOARD_KEY_HEADER]: key } })
		await answered
		return response
	})
	const goBack = () => document.dispatchEvent(new Event("visibilitychange"))
	const open = async () => {
		vi.resetModules()
		place.pathname = "/vaults/new"
		place.reload.mockClear()
		key = "first"
		const { signedIn: check } = await import("../src/session-early.ts")
		const { asThisTab } = await import("../src/signed-in-key.ts")
		expect(await check()).toBe(true)
		goBack()
		expect(await check()).toBe(true)
		key = "second"
		// The end of an operation.
		expect(await check()).toBe(true)
		expect(new Headers((await asThisTab(undefined)).headers).get(DASHBOARD_KEY_HEADER)).toBe(
			"first",
		)
		expect(place.reload).not.toHaveBeenCalled()
		return check
	}
	const returning = await open()
	goBack()
	void returning()
	await waitFor(() => expect(place.reload).toHaveBeenCalledOnce())

	const moving = await open()
	const { promise, resolve: arrive } = Promise.withResolvers<void>()
	answered = promise
	const left = moving()
	place.pathname = "/agents"
	arrive()
	// The answer for the address that was left decides nothing.
	expect(await left).toBe(true)
	expect(place.reload).not.toHaveBeenCalled()
	void moving()
	await waitFor(() => expect(place.reload).toHaveBeenCalledOnce())
})

it("asks once more when the check that ran at the return was answered before the other sign-in", async () => {
	const place = { pathname: "/vaults/new", reload: vi.fn() }
	vi.stubGlobal("location", place)
	const named = (key: string) =>
		new Response(null, { status: 204, headers: { [DASHBOARD_KEY_HEADER]: key } })
	let answer = async () => named("first")
	vi.stubGlobal("fetch", () => answer())
	vi.resetModules()
	const { signedIn: check } = await import("../src/session-early.ts")
	expect(await check()).toBe(true)
	const { promise, resolve: arrive } = Promise.withResolvers<Response>()
	answer = () => promise
	const running = check()
	document.dispatchEvent(new Event("visibilitychange"))
	arrive(named("first"))
	expect(await running).toBe(true)
	answer = async () => named("second")
	void check()
	await waitFor(() => expect(place.reload).toHaveBeenCalledOnce())
})

it.each(["after a failed check", "while the check is running"])(
	"loads afresh for another key on a return at the end of an operation, %s",
	async (moment) => {
		const place = { pathname: "/vaults/new", reload: vi.fn() }
		vi.stubGlobal("location", place)
		let answer = async () =>
			new Response(null, { status: 204, headers: { [DASHBOARD_KEY_HEADER]: "first" } })
		vi.stubGlobal("fetch", () => answer())
		const goBack = () => document.dispatchEvent(new Event("visibilitychange"))
		vi.resetModules()
		const { signedIn: check } = await import("../src/session-early.ts")
		expect(await check()).toBe(true)

		const second = new Response(null, {
			status: 204,
			headers: { [DASHBOARD_KEY_HEADER]: "second" },
		})
		if (moment === "after a failed check") {
			answer = async () => new Response(null, { status: 503 })
			await expect(check()).rejects.toThrow("503")
			answer = async () => second
			goBack()
			void check()
		} else {
			const { promise, resolve: arrive } = Promise.withResolvers<Response>()
			answer = () => promise
			void check()
			goBack()
			arrive(second)
		}
		await waitFor(() => expect(place.reload).toHaveBeenCalledOnce())
	},
)
