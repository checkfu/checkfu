// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import { waitFor, within } from "@testing-library/dom"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WorkspaceSwitcher } from "../src/effect-ui/WorkspaceSwitcher.ts"
import { setActiveWorkspaceId } from "../src/workspace-selection.ts"
import { click, mountView, settle } from "./native-dom.ts"

afterEach(() => {
	vi.restoreAllMocks()
	localStorage.clear()
	document.cookie = "checkfu_workspace=; Path=/; Max-Age=0"
	document.body.innerHTML = ""
})

describe("workspace switcher", () => {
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
