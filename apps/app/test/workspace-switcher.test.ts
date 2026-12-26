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
		stubApi(() => ({ body: { data: listed, next_page: null } }))
		visitWithKey(new Response(null, { headers: { [DASHBOARD_WORKSPACE_HEADER]: "ws_shop" } }))
		const page = await mountView("/sessions", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		await waitFor(() => expect(page.container.textContent).toBe(`Workspace: ${shown}`))
		expect(page.queryByRole("button")).toBeNull()
		expect(getActiveWorkspaceId()).toBe("ws_shop")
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
		const sent = stubApi(({ method, headers }) => {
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
				: { body: { data: [{ id: "ws_two", name: "Research" }], next_page: null } }
		})
		const page = await mountView("/sessions", (container) =>
			BrowserHost.mountEffect(WorkspaceSwitcher, {}, container),
		)
		await click(await page.findByRole("button", { name: "Workspace: Closed project" }))
		expect(await page.findByRole("button", { name: "Research" })).toBeTruthy()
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
