// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { expect, it, vi } from "vitest"
import { mountRoute, settle, stubApi } from "./native-dom.ts"

const SESSION = "/auth/session"

it("keeps the sidebar, Find and the workspace switcher drawn while it moves between pages, and checks the session once", async () => {
	// Any later check of the session stays unanswered: a shell that waits for one has lost its parts.
	let release: () => void = () => undefined
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	let checks = 0
	const calls = stubApi(async ({ path }) => {
		if (path === SESSION) {
			checks += 1
			if (checks > 1) {
				await held
			}
			return { status: 204, body: null }
		}
		return { body: { data: [], next_page: null, prev_page: null } }
	})
	try {
		const page = await mountRoute("/agents")
		await waitFor(() => expect(page.getByRole("button", { name: /^Workspace:/u })).toBeTruthy())
		await settle()
		const workspace = page.getByRole("button", { name: /^Workspace:/u })
		const find = page.getByRole("button", { name: "Find a page" })
		const links = [...page.container.querySelectorAll("nav a")]
		expect(links.length).toBeGreaterThan(5)

		for (const href of ["/environments", "/vaults", "/sessions"]) {
			await page.navigate(href)
			// The frame right after the move: the same parts, not drawn again, and no waiting line.
			expect(page.getByRole("button", { name: /^Workspace:/u })).toBe(workspace)
			expect(page.getByRole("button", { name: "Find a page" })).toBe(find)
			expect([...page.container.querySelectorAll("nav a")]).toEqual(links)
			expect(page.queryByText("Checking session…")).toBeNull()
			await settle()
			expect(page.getByRole("button", { name: /^Workspace:/u })).toBe(workspace)
			expect(page.queryByText("Checking session…")).toBeNull()
		}
		expect(calls.filter(({ path }) => path === SESSION)).toHaveLength(1)
	} finally {
		release()
		vi.unstubAllGlobals()
	}
})
