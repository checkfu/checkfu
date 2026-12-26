// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { expect, it, vi } from "vitest"
import { mountRoute, settle, stubApi } from "./native-dom.ts"

const SESSION = "/auth/session"

it("keeps the sidebar, Find and the workspace switcher drawn while the session is checked for the next page", async () => {
	// Any later check of the session stays unanswered: a shell that waits for one must not lose its parts.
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
			// The frame right after the move: the same parts, not drawn again. The page itself is not shown
			// before the session is confirmed for it, so it waits behind its line.
			expect(page.getByRole("button", { name: /^Workspace:/u })).toBe(workspace)
			expect(page.getByRole("button", { name: "Find a page" })).toBe(find)
			expect([...page.container.querySelectorAll("nav a")]).toEqual(links)
			expect(page.getByText("Checking session…")).toBeTruthy()
			await settle()
			expect(page.getByRole("button", { name: /^Workspace:/u })).toBe(workspace)
			expect(page.getByText("Checking session…")).toBeTruthy()
		}
		// every move asked again, and none was answered
		expect(calls.filter(({ path }) => path === SESSION).length).toBeGreaterThan(1)
	} finally {
		release()
		vi.unstubAllGlobals()
	}
})

it("tells a viewer that they can only read, and stops once their role allows more", async () => {
	let role: string | undefined = "viewer"
	stubApi(({ path }) =>
		path === "/v1/auth/verify"
			? { body: { type: "authentication_verified", ...(role === undefined ? {} : { role }) } }
			: { body: { data: [], next_page: null, prev_page: null } },
	)
	try {
		const page = await mountRoute("/agents")
		await waitFor(() => expect(page.getByText("Viewer: read only")).toBeTruthy())
		for (const next of ["member", undefined]) {
			role = next
			await page.navigate(next === undefined ? "/vaults" : "/environments")
			await waitFor(() => expect(page.queryByText("Viewer: read only")).toBeNull())
		}
	} finally {
		vi.unstubAllGlobals()
	}
})

it.each([
	[
		"a web page",
		() => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }),
	],
	[
		"an error",
		() => Response.json({ error: { type: "api_error", message: "Try later." } }, { status: 500 }),
	],
])("leaves the page as it is when the question for the role gets %s", async (_name, answer) => {
	let asked = 0
	vi.stubGlobal("fetch", async (path: string) => {
		if (path === "/v1/auth/verify") {
			asked += 1
			return answer()
		}
		return path === SESSION
			? new Response(null, { status: 204 })
			: Response.json({ data: [], next_page: null, prev_page: null })
	})
	try {
		const page = await mountRoute("/agents")
		await waitFor(() => expect(asked).toBeGreaterThan(0))
		await page.findByRole("heading", { level: 1, name: "Agents" })
		await settle()
		expect(page.queryByText("Viewer: read only")).toBeNull()
		expect(page.queryByRole("alert")).toBeNull()
		expect(page.container.textContent).not.toMatch(/doctype|Try later|Unexpected token/u)
	} finally {
		vi.unstubAllGlobals()
	}
})
