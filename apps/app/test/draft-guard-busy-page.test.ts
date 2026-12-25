// @vitest-environment happy-dom
import { waitFor, within } from "@testing-library/dom"
import { expect, it, onTestFinished, vi } from "vitest"
import { start } from "../src/effect-ui/entry.ts"
import "../src/effect-ui/DraftDiscardDialog.ts"
import "../src/pages/NewSession.ts"
import "../src/pages/SessionResourceSetup.ts"
import "../src/pages/Sessions.ts"
import { stubApi } from "./native-dom.ts"

it("asks before leaving a form edited as soon as a busy page draws it", async () => {
	onTestFinished(() => {
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
	})
	stubApi(({ path }) =>
		path === "/auth/session"
			? { status: 204, body: null }
			: { body: { data: [], next_page: null, prev_page: null } },
	)
	// While the browser is busy, a task has used up its time at once, and the test runs the next one.
	let busy = false
	let time = performance.now()
	vi.spyOn(performance, "now").mockImplementation(() => (time += busy ? 10 : 0))
	const tasks: Array<() => void> = []
	vi.stubGlobal("scheduler", {
		postTask: (task: () => void) => (busy ? tasks.push(task) : setTimeout(task, 0)),
	})
	history.replaceState(null, "", "/sessions/new")
	const element = document.createElement("div")
	document.body.append(element)
	const page = within(element)
	start(element, () => expect.unreachable("the Dashboard did not start"))

	// On the second visit the lists are known, so the form is drawn together with the page.
	await page.findByLabelText("Agent name")
	element.querySelector<HTMLElement>('nav[aria-label="Main"] a[href="/sessions"]')?.click()
	const newSession = await waitFor(() => {
		const link = element.querySelector<HTMLAnchorElement>('main a[href="/sessions/new"]')
		expect(link).not.toBeNull()
		return link
	})
	busy = true
	newSession?.click()
	let name: HTMLInputElement | null = null
	while (name === null) {
		tasks.shift()?.()
		await new Promise((resolve) => {
			setTimeout(resolve, 0)
		})
		name = element.querySelector("#session-setup-agent")
	}
	name.value = "Reading room assistant"
	name.dispatchEvent(new Event("input", { bubbles: true }))
	element.querySelector<HTMLElement>('nav[aria-label="Main"] a[href="/agents"]')?.click()
	busy = false
	for (const task of tasks) {
		task()
	}

	expect(await page.findByText("Leave without saving?")).toBeTruthy()
	expect(location.pathname).toBe("/sessions/new")
	expect(name.isConnected).toBe(true)
	expect(name.value).toBe("Reading room assistant")
}, 15_000)
