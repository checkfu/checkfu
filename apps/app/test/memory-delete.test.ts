// @vitest-environment happy-dom
import type { JsonMemory, JsonMemoryStore } from "@checkfu/sdk/client"
import { afterEach, expect, it, vi } from "vitest"
import {
	button,
	click,
	mountRoute,
	refreshFromVisibility,
	settle,
	stubApi,
	type,
} from "./native-dom.ts"

const storeUrl = "/memory-stores/mstore_1"
const memoryUrl = `${storeUrl}/memories/mem_1`
const storePath = "/v1/memory_stores/mstore_1"
const memoryPath = `${storePath}/memories/mem_1`
const at = "2026-11-27T00:00:00.000Z"
const reviewedDigest = "a".repeat(64)

const openMemory = async (failure?: () => number | undefined) => {
	const store: JsonMemoryStore = {
		id: "mstore_1",
		type: "memory_store",
		metadata: {},
		name: "Notes",
		description: "",
		created_at: at,
		updated_at: at,
		archived_at: null,
	}
	let memory: JsonMemory = {
		id: "mem_1",
		type: "memory",
		memory_store_id: store.id,
		path: "/notes/style.md",
		content: "Earlier content",
		content_sha256: reviewedDigest,
		content_size_bytes: 15,
		version: 1,
		created_at: at,
		updated_at: at,
	}
	const sent = stubApi(({ path, method }) => {
		if (path === "/auth/session") {
			return { body: {} }
		}
		if (path === storePath && method === "GET") {
			return { body: store }
		}
		if (path.split("?")[0] === `${storePath}/memories` && method === "GET") {
			return { body: { data: [], next_page: null } }
		}
		if (path === memoryPath && method === "GET") {
			const status = failure?.()
			if (status !== undefined) {
				return {
					status,
					body: { type: "error", error: { type: "api_error", message: "Read interrupted." } },
				}
			}
			return { body: memory }
		}
		const [pathname, query] = path.split("?")
		if (pathname === memoryPath && method === "DELETE") {
			return new URLSearchParams(query).get("expected_content_sha256") === memory.content_sha256
				? { body: { id: memory.id, type: "memory_deleted" } }
				: {
						status: 409,
						body: {
							type: "error",
							error: { type: "conflict_error", message: "The saved memory changed." },
						},
					}
		}
		throw new Error(`Unexpected request ${method} ${path}`)
	})
	const page = await mountRoute(memoryUrl)
	await page.findByRole("button", { name: "Delete" })
	return {
		...page,
		deletions: () => sent.filter(({ method }) => method === "DELETE").map(({ path }) => path),
		updateIndependently: async () => {
			memory = { ...memory, content: "New content", content_sha256: "b".repeat(64), version: 2 }
			await refreshFromVisibility()
		},
	}
}

afterEach(() => {
	vi.unstubAllGlobals()
})

it("names the reviewed memory and leaves it intact on cancellation", async () => {
	const page = await openMemory()
	const trigger = button(page.container, "Delete")
	await click(trigger)
	const cancel = button(page.container, "Cancel")
	const confirmation = button(page.container, "Delete memory")
	expect(document.activeElement).toBe(cancel)
	const description = confirmation.getAttribute("aria-describedby") ?? ""
	expect(document.getElementById(description)?.textContent).toContain(
		"Permanently delete /notes/style.md? You reviewed v1.",
	)
	expect(page.deletions()).toEqual([])
	await click(cancel)
	expect(document.activeElement).toBe(trigger)
	expect(page.container.textContent).not.toContain("Permanently delete")
	expect(page.deletions()).toEqual([])
	expect(page.location().url).toBe(memoryUrl)
})

it("confirms one guarded delete and returns to the store", async () => {
	const page = await openMemory()
	await click(button(page.container, "Delete"))
	const confirm = button(page.container, "Delete memory")
	confirm.click()
	confirm.click()
	await settle()
	expect(page.deletions()).toEqual([`${memoryPath}?expected_content_sha256=${reviewedDigest}`])
	expect(page.location().url).toBe(storeUrl)
})

it("keeps the reviewed digest when the memory changes with confirmation open", async () => {
	const page = await openMemory()
	await click(button(page.container, "Delete"))
	await page.updateIndependently()
	expect(page.container.textContent).toContain(
		"Permanently delete /notes/style.md? You reviewed v1.",
	)
	await click(button(page.container, "Delete memory"))
	expect(page.deletions()).toEqual([`${memoryPath}?expected_content_sha256=${reviewedDigest}`])
	expect(page.location().url).toBe(memoryUrl)
	expect(page.container.textContent).toContain("The saved memory changed.")
})

it.each([404, 503])("blocks stale writes until a failed refresh (%i) recovers", async (status) => {
	let failed = false
	const page = await openMemory(() => (failed ? status : undefined))
	await type(page.container.querySelector("textarea"), "My edit")
	failed = true
	await refreshFromVisibility()
	const retry = await page.findByRole("button", { name: "Try again" })
	expect(page.getByDisplayValue("My edit").hasAttribute("readonly")).toBe(true)
	expect(page.queryByRole("button", { name: "Save" })).toBeNull()
	expect(page.queryByRole("button", { name: "Delete" })).toBeNull()
	failed = false
	await click(retry)
	await page.findByRole("button", { name: "Save" })
	expect(page.getByDisplayValue("My edit").hasAttribute("readonly")).toBe(false)
	expect(await page.findByRole("button", { name: "Delete" })).toBeDefined()
})
