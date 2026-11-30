// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query"
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router"
import { cleanup, render, waitFor } from "@testing-library/react"
import { act } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { routeTree } from "../src/routeTree.gen.ts"
import { choose, newQueryClient, stubApi } from "./dom.tsx"

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
})

it("preserves a shareable status across empty pages, navigation and refresh", async () => {
	const queryClient = newQueryClient()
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
	const router = createRouter({
		routeTree,
		context: { queryClient },
		history: createMemoryHistory({ initialEntries: [initial] }),
	})
	const mount = () =>
		render(
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>,
		)
	const page = mount()
	await act(() => router.load())
	const click = async (name: string) => {
		const link = await page.findByRole("link", { name })
		await act(async () => link.click())
	}
	try {
		expect((await page.findByText("No matching sessions on this page.")).textContent).toContain(
			"matching",
		)
		expect(page.getByRole("combobox", { name: "Status" })).toHaveProperty("value", "idle")
		await click("Older")
		await page.findByRole("link", { name: "Newest" })
		const older = router.state.location.href
		expect(new URL(older, "https://checkfu.example.test").searchParams.get("page")).toBe(
			"older-idle",
		)
		expect(router.state.location.search).toMatchObject({ status: "idle" })
		await click("Newest")
		await waitFor(() => expect(router.state.location.href).toBe(initial))
		await act(async () => router.history.back())
		await waitFor(() => expect(router.state.location.href).toBe(older))
		await choose(page.container.querySelector("select"), "running")
		await waitFor(() => expect(router.state.location.href).toBe("/sessions?status=running"))
		expect(calls).toEqual([
			{ status: "idle", page: null },
			{ status: "idle", page: "older-idle" },
			{ status: "running", page: null },
		])
		await act(async () => router.history.push("/sessions?status=unknown"))
		await page.findByText("No sessions yet.")
		expect(page.getByRole("combobox", { name: "Status" })).toHaveProperty("value", "")
		expect(calls.at(-1)).toEqual({ status: null, page: null })

		page.unmount()
		queryClient.clear()
		const refreshedClient = newQueryClient()
		const refreshed = createRouter({
			routeTree,
			context: { queryClient: refreshedClient },
			history: createMemoryHistory({ initialEntries: [older] }),
		})
		const reloaded = render(
			<QueryClientProvider client={refreshedClient}>
				<RouterProvider router={refreshed} />
			</QueryClientProvider>,
		)
		await act(() => refreshed.load())
		await reloaded.findByRole("link", { name: "Newest" })
		expect(reloaded.getByRole("combobox", { name: "Status" })).toHaveProperty("value", "idle")
		expect(calls.at(-1)).toEqual({ status: "idle", page: "older-idle" })
		reloaded.unmount()
		refreshedClient.clear()
	} finally {
		queryClient.clear()
	}
})
