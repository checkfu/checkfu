// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { choose, click, mountRoute, stubApi } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it("preserves a shareable status across empty pages, navigation and refresh", async () => {
	const calls: Array<{ status: string | null; page: string | null }> = []
	stubApi(({ path, method }) => {
		const url = new URL(path, "https://checkfu.example.test")
		if (url.pathname === "/auth/session") {
			return { body: {} }
		}
		expect([method, url.pathname]).toEqual(["GET", "/v1/sessions"])
		const status = url.searchParams.get("statuses")
		const page = url.searchParams.get("page")
		calls.push({ status, page })
		return {
			body: { data: [], next_page: status === "idle" && page === null ? "older-idle" : null },
		}
	})
	const initial = "/sessions?status=idle"
	const page = await mountRoute(initial)
	expect(await page.findByText("No matching sessions on this page.")).toBeTruthy()
	expect(page.getByRole("combobox", { name: "Status" })).toHaveProperty("value", "idle")
	await click(await page.findByRole("link", { name: "Older" }))
	await page.findByRole("link", { name: "Newest" })
	const older = page.location().url
	const search = new URL(older, "https://checkfu.example.test").searchParams
	expect(search.get("page")).toBe("older-idle")
	expect(search.get("status")).toBe("idle")

	await click(await page.findByRole("link", { name: "Newest" }))
	await waitFor(() => expect(page.location().url).toBe(initial))
	await page.back()
	await waitFor(() => expect(page.location().url).toBe(older))
	await choose(page.container.querySelector("select"), "running")
	await waitFor(() => expect(page.location().url).toBe("/sessions?status=running"))
	expect(
		calls.filter(
			(call, index) => index === 0 || JSON.stringify(call) !== JSON.stringify(calls[index - 1]),
		),
	).toEqual(
		expect.arrayContaining([
			{ status: "idle", page: null },
			{ status: "idle", page: "older-idle" },
			{ status: "running", page: null },
		]),
	)
	await page.navigate("/sessions?status=unknown")
	await page.findByRole("heading", { name: "Start your first session" })
	const start = page.getByRole("link", { name: "New session" })
	expect(start.getAttribute("href")).toBe("/sessions/new")
	expect(page.queryByRole("combobox", { name: "Status" })).toBeNull()
	expect(calls.at(-1)).toEqual({ status: null, page: null })

	await page.unmount()
	const reloaded = await mountRoute(older)
	await reloaded.findByRole("link", { name: "Newest" })
	expect(reloaded.getByRole("combobox", { name: "Status" })).toHaveProperty("value", "idle")
	expect(calls.at(-1)).toEqual({ status: "idle", page: "older-idle" })
})
