// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { button, click, mountRoute, stubApi } from "./native-dom.ts"

const at = "2026-11-27T00:00:00.000Z"
const store = {
	id: "memstore_notes",
	type: "memory_store",
	metadata: {},
	name: "Notes",
	description: "",
	created_at: at,
	updated_at: at,
	archived_at: null,
}
const artifact = {
	id: "art_report",
	type: "artifact",
	name: "Report",
	version: 1,
	files: [],
	file_count: 0,
	total_bytes: 0,
	created_at: at,
	updated_at: at,
}

afterEach(() => vi.unstubAllGlobals())

it.each([
	["an artifact", "/artifacts/art_report", "Delete", "Delete artifact"],
	["a memory store", "/memory-stores/memstore_notes", "Archive", "Archive store"],
])("links the automation that keeps %s", async (_, route, ask, confirm) => {
	const refused = { blocked: true }
	stubApi(({ path, method }) => {
		if (method === "DELETE" || path.includes("/archive")) {
			return {
				status: 409,
				body: {
					error: {
						type: "conflict_error",
						message: "The API's own words.",
						...(refused.blocked
							? { code: "automation_dependency_in_use", automation_id: "auto_nightly" }
							: {}),
					},
				},
			}
		}
		const { pathname } = new URL(path, "https://dashboard.test")
		return {
			body: pathname.endsWith(store.id)
				? store
				: pathname.endsWith(artifact.id)
					? artifact
					: { data: [], next_page: null },
		}
	})
	const page = await mountRoute(route)
	try {
		await page.findByRole("button", { name: ask }, { timeout: 10_000 })
		await click(button(page.container, ask))
		await click(await page.findByRole("button", { name: confirm }))
		const link = await page.findByRole("link", { name: "Open blocking Automation" })
		expect(link.getAttribute("href")).toBe("/automations/auto_nightly")
		expect(document.activeElement).toBe(link)

		refused.blocked = false
		await click(await page.findByRole("button", { name: confirm }))
		await page.findByText("The API's own words.")
		expect(page.queryByRole("link", { name: "Open blocking Automation" })).toBeNull()
	} finally {
		await page.unmount()
	}
})
