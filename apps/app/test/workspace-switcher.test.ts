// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import { waitFor, within } from "@testing-library/dom"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DASHBOARD_WORKSPACE_HEADER } from "../tab-key.ts"
import { WorkspaceSwitcher } from "../src/effect-ui/WorkspaceSwitcher.ts"
import { visitWithKey } from "../src/signed-in-key.ts"
import { getActiveWorkspaceId, setActiveWorkspaceId } from "../src/workspace-selection.ts"
import { click, mountView, settle, stubApi, submit, type } from "./native-dom.ts"

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	localStorage.clear()
	visitWithKey(new Response(null))
	document.cookie = "checkfu_workspace=; Path=/; Max-Age=0"
	document.body.innerHTML = ""
})

describe("workspace switcher", () => {
	it.each([
		{ listed: [{ id: "ws_shop", name: "Shop" }], shown: "Shop" },
		{ listed: [], shown: "ws_shop" },
	])("names a member's workspace as $shown, and offers no other", async ({ listed, shown }) => {
		setActiveWorkspaceId("ws_two", "UI two")
		const sent = stubApi(() => ({ body: { data: listed, next_page: null } }))
		visitWithKey(new Response(null, { headers: { [DASHBOARD_WORKSPACE_HEADER]: "ws_shop" } }))
		const page = await mountView("/sessions", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		await waitFor(() => expect(page.container.textContent).toBe(`Workspace: ${shown}`))
		expect(page.queryByRole("button")).toBeNull()
		expect(getActiveWorkspaceId()).toBe("ws_shop")
		expect(sent).toHaveLength(1)
		await page.unmount()
	})

	it("keeps the first page while retrying older workspaces and distinguishes duplicate names", async () => {
		const recent = { id: "ws_recent", name: "Shop" }
		let retries = 0
		const sent = stubApi(({ path }) => {
			const cursor = new URL(path, location.origin).searchParams.get("page")
			if (cursor === null) {
				return { body: { data: [recent], next_page: "older" } }
			}
			expect(cursor).toBe("older")
			if (retries++ === 0) {
				throw new TypeError("Failed to fetch")
			}
			return {
				body: {
					data: [
						recent,
						{ id: "ws_old", name: "Shop" },
						{ id: "ws_closed", name: "Closed", status: "erasing" },
					],
					next_page: null,
				},
			}
		})
		const page = await mountView("/sessions", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		const more = { name: "Load more workspaces" }
		await click(await page.findByRole("button", { name: "Workspace: Default" }))
		await click(await page.findByRole("button", more))
		await page.findByText(/The connection was lost/u)
		expect(page.getByRole("button", { name: "Shop" })).toBeTruthy()
		await click(page.getByRole("button", more))
		await page.findByRole("button", { name: "Shop · ws_old" })
		expect(page.getByRole("button", { name: "Shop · ws_recent" })).toBeTruthy()
		expect(page.queryByRole("button", { name: "Closed" })).toBeNull()
		expect(page.queryByRole("button", more)).toBeNull()
		expect(page.queryByRole("alert")).toBeNull()
		expect(
			sent.map(({ path }) => Object.fromEntries(new URL(path, location.origin).searchParams)),
		).toEqual([
			{ limit: "100", order: "desc" },
			{ limit: "100", order: "desc", page: "older" },
			{ limit: "100", order: "desc", page: "older" },
		])
		await page.unmount()
	})

	it("stops when the workspace directory repeats its cursor", async () => {
		const sent = stubApi(() => ({ body: { data: [], next_page: "repeated" } }))
		const page = await mountView("/sessions", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		await click(await page.findByRole("button", { name: "Workspace: Default" }))
		const more = { name: "Load more workspaces" }
		await click(await page.findByRole("button", more))
		expect((await page.findByRole("alert")).textContent).toMatch(/Reopen the menu/u)
		expect(page.queryByRole("button", more)).toBeNull()
		expect(sent).toHaveLength(2)
		await page.unmount()
	})

	it("discards a late page when the menu reopens", async () => {
		const held = Promise.withResolvers<void>()
		let requests = 0
		stubApi(async () => {
			if (++requests === 1) {
				await held.promise
				return { body: { data: [{ id: "ws_stale", name: "Stale" }], next_page: "old" } }
			}
			return { body: { data: [{ id: "ws_new", name: "Fresh" }], next_page: null } }
		})
		const page = await mountView("/sessions", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		const trigger = await page.findByRole("button", { name: "Workspace: Default" })
		await click(trigger)
		await waitFor(() => expect(requests).toBe(1))
		await click(trigger)
		await click(trigger)
		await page.findByRole("button", { name: "Fresh" })
		held.resolve()
		await settle()
		expect(page.getByRole("button", { name: "Fresh" })).toBeTruthy()
		expect(page.queryByRole("button", { name: "Stale" })).toBeNull()
		await page.unmount()
	})

	it("stops a tab with a reload prompt when another tab switches the workspace under it", async () => {
		const page = await mountView("/environments/new", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		await waitFor(() =>
			expect(
				within(page.container).getByRole("button", { name: "Workspace: Default" }),
			).toBeTruthy(),
		)
		expect(page.container.querySelector("dialog")).toBeNull()

		setActiveWorkspaceId("ws_two", "UI two")
		window.dispatchEvent(
			new StorageEvent("storage", { key: "checkfu:workspace", newValue: "ws_two" }),
		)

		const dialog = await waitFor(() => {
			const found = page.container.querySelector("dialog")
			if (found === null) {
				throw new Error("No prompt opened.")
			}
			return found
		})
		expect(dialog.textContent).toContain("This tab’s workspace changed")
		expect(dialog.textContent).toContain(
			"Another tab switched to UI two. Reload to work in UI two. Unsaved changes in this tab will be lost.",
		)
		const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined)
		await click(within(dialog).getByRole("button", { name: "Reload" }))
		await waitFor(() => expect(reload).toHaveBeenCalledOnce())
		await page.unmount()
	})

	it("asks for the same workspace again after the answer to its creation was lost", async () => {
		const sent = stubApi(({ method }) => {
			if (method === "POST") {
				throw new TypeError("Failed to fetch")
			}
			return { body: { data: [], next_page: null } }
		})
		const page = await mountView("/sessions", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		await click(await page.findByRole("button", { name: "Workspace: Default" }))
		await click(page.getByRole("button", { name: "+ New workspace" }))
		const name = page.getByLabelText<HTMLInputElement>("New workspace name")
		for (const [index, value] of ["Research", "Research", "Support"].entries()) {
			await type(name, value)
			await submit(name.closest("form"))
			await waitFor(() =>
				expect(sent.filter(({ method }) => method === "POST")).toHaveLength(index + 1),
			)
			await page.findByText(/The connection was lost/u)
			await settle()
		}
		const keys = sent
			.filter(({ method }) => method === "POST")
			.map(({ headers }) => headers.get("idempotency-key"))
		expect(keys[0]).toBeTruthy()
		expect(keys[1]).toBe(keys[0])
		expect(keys[2]).not.toBe(keys[0])
		await page.unmount()
	})

	it("offers the other workspaces, and a new one, when the chosen workspace was deleted", async () => {
		setActiveWorkspaceId("ws_gone", "Closed project")
		const sent = stubApi(({ method, headers, path }) => {
			if (headers.get("x-checkfu-workspace") !== "ws_default") {
				return {
					status: 404,
					body: {
						type: "error",
						error: { type: "not_found_error", message: "Workspace ws_gone not found." },
						request_id: "req_1",
					},
				}
			}
			return method === "POST"
				? {
						status: 409,
						body: {
							type: "error",
							error: { type: "conflict_error", message: "Name taken." },
							request_id: "req_2",
						},
					}
				: path.includes("page=previous")
					? { body: { data: [{ id: "ws_older", name: "Archive" }], next_page: null } }
					: { body: { data: [{ id: "ws_two", name: "Research" }], next_page: "previous" } }
		})
		const page = await mountView("/sessions", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		await click(await page.findByRole("button", { name: "Workspace: Closed project" }))
		expect(await page.findByRole("button", { name: "Research" })).toBeTruthy()
		await click(page.getByRole("button", { name: "Load more workspaces" }))
		await page.findByRole("button", { name: "Archive" })
		expect(sent.map(({ headers }) => headers.get("x-checkfu-workspace"))).toEqual([
			null,
			"ws_default",
			"ws_default",
		])
		expect(page.getByRole("button", { name: "Default" })).toBeTruthy()
		expect(page.queryByRole("button", { name: "Closed project" })).toBeNull()
		expect(
			page.getByText("Closed project no longer exists. Choose another workspace."),
		).toBeTruthy()

		await click(page.getByRole("button", { name: "+ New workspace" }))
		const name = page.getByLabelText<HTMLInputElement>("New workspace name")
		await type(name, "Next")
		await submit(name.closest("form"))
		expect(await page.findByText("Name taken.")).toBeTruthy()
		expect(sent.filter(({ method }) => method === "POST")).toHaveLength(1)
		await page.unmount()
	})

	it("ignores a storage change that leaves this tab's workspace as it is", async () => {
		const page = await mountView("/sessions", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		await waitFor(() =>
			expect(
				within(page.container).getByRole("button", { name: "Workspace: Default" }),
			).toBeTruthy(),
		)
		localStorage.setItem("checkfu:theme", "dark")
		window.dispatchEvent(new StorageEvent("storage", { key: "checkfu:theme", newValue: "dark" }))
		await settle()
		expect(page.container.querySelector("dialog")).toBeNull()
		await page.unmount()
	})
})
