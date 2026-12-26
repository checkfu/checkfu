// @vitest-environment happy-dom
import { expect, it, vi } from "vitest"
import {
	DASHBOARD_SCOPE_CHANGED,
	DASHBOARD_SCOPE_HEADER,
	OTHER_KEY,
	OTHER_KEY_STATUS,
} from "../session-scope.ts"
import { DASHBOARD_KEY_HEADER } from "../tab-key.ts"

it.each([
	["agent", "/agents/new", "/v1/agents", { Name: "Night reader", Model: "configured-model" }],
	["vault", "/vaults/new", "/v1/vaults", { Name: "Night reader" }],
	["memory store", "/memory-stores/new", "/v1/memory_stores", { Name: "Night reader" }],
] as const)(
	"keeps a new %s and says why it was not sent under another key",
	async (_resource, address, resource, fields) => {
		// What the tab knows of its key lives as long as one loaded page.
		vi.resetModules()
		const { mountRoute, settle, submit, type } = await import("./native-dom.ts")
		let key = "first"
		const writes: Array<string> = []
		let checks = 0
		vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
			if (path === "/auth/session") {
				checks += 1
				return new Response(null, {
					status: 204,
					headers: { [DASHBOARD_KEY_HEADER]: key, [DASHBOARD_SCOPE_HEADER]: "scope" },
				})
			}
			if (init.method !== undefined && init.method !== "GET") {
				writes.push(path)
				return Response.json(
					{ error: { type: DASHBOARD_SCOPE_CHANGED, message: OTHER_KEY } },
					{ status: OTHER_KEY_STATUS },
				)
			}
			return Response.json({ data: [], next_page: null, prev_page: null })
		})
		const reload = vi.spyOn(location, "reload").mockImplementation(() => undefined)
		try {
			const page = await mountRoute(address)
			for (const [name, value] of Object.entries(fields)) {
				await type(await page.findByLabelText(name, undefined, { timeout: 10_000 }), value)
			}
			key = "second"
			const before = checks
			await submit(page.container.querySelector("form"))
			await page.findByText(OTHER_KEY)
			await settle()
			expect(writes).toEqual([resource])
			// The end of the write asks for the session again.
			expect(checks).toBeGreaterThan(before)
			expect(await page.findByText(OTHER_KEY)).toBeTruthy()
			expect(page.getByLabelText("Name")).toHaveProperty("value", "Night reader")
			expect(reload).not.toHaveBeenCalled()
		} finally {
			reload.mockRestore()
			vi.unstubAllGlobals()
		}
	},
)
