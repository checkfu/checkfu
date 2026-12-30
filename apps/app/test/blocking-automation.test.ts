// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { holds } from "../src/effect-ui/DraftGuard.ts"
import { button, click, mountRoute, stubApi, refreshFromVisibility } from "./native-dom.ts"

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

it.each(["viewer", "member", "admin", "failed", "root"])(
	"checks artifact access for %s",
	async (role) => {
		stubApi(({ path }) =>
			path === "/v1/auth/verify"
				? role === "failed"
					? { status: 503, body: { error: { message: "Unavailable" } } }
					: { body: { type: "authentication_verified", ...(role === "root" ? {} : { role }) } }
				: { body: path.endsWith(artifact.id) ? artifact : { data: [], next_page: null } },
		)
		const page = await mountRoute("/artifacts/art_report")
		try {
			await page.findByText("Report")
			await page.findByText("Follow latest (v1)")
			const writable = role === "admin" || role === "root"
			for (const name of ["Delete", "New version"]) {
				expect(Boolean(page.queryByRole("button", { name })), name).toBe(writable)
			}
			expect(Boolean(page.queryByRole("link", { name: "Use in new session" }))).toBe(
				writable || role === "member",
			)
		} finally {
			await page.unmount()
		}
	},
)

it("keeps the active version draft when an admin becomes a member", async () => {
	let role = "admin"
	const file = {
		path: "notes.bin",
		size: 1,
		sha256: "0".repeat(64),
		content_type: "application/octet-stream",
	}
	const saved = { ...artifact, files: [file], total_bytes: 1, file_count: 1 }
	stubApi(({ path }) => {
		if (path === "/v1/auth/verify") {
			return role === "failed"
				? { status: 503, body: { error: { message: "Unavailable" } } }
				: { body: { type: "authentication_verified", role } }
		}
		if (path.includes("file=notes.bin")) {
			return { body: { ...file, type: "artifact_file", encoding: "base64", content: "AA==" } }
		}
		return { body: path.endsWith(artifact.id) ? saved : { data: [], next_page: null } }
	})
	const page = await mountRoute("/artifacts/art_report?path=notes.bin")
	try {
		await click(await page.findByRole("button", { name: "New version" }))
		await page.findByText("New version from v1")
		await click(await page.findByRole("button", { name: "Remove notes.bin from v2" }))
		await page.findByRole("button", { name: "Undo change to notes.bin" })
		role = "member"
		await refreshFromVisibility()
		await page.findByText("This artifact is read-only. Your draft is still here.")
		expect(page.queryByRole("button", { name: "Save v2" })).toBeNull()
		expect(holds.has(artifact.id)).toBe(true)
		expect(page.getByRole("button", { name: "Undo change to notes.bin" })).toHaveProperty(
			"disabled",
			true,
		)
		expect(page.queryByRole("button", { name: "Retry access check" })).toBeNull()
		role = "failed"
		await refreshFromVisibility()
		const retry = await page.findByRole("button", { name: "Retry access check" })
		expect(page.queryByRole("button", { name: "Save v2" })).toBeNull()
		role = "admin"
		await click(retry)
		await page.findByRole("button", { name: "Save v2" })
		expect(page.getByRole("button", { name: "Undo change to notes.bin" })).toHaveProperty(
			"disabled",
			false,
		)
	} finally {
		await page.unmount()
	}
})
