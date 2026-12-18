// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mountRoute, stubApi } from "./native-dom.ts"

const loaded = vi.hoisted(() => [] as Array<string>)

// A screen's chunk, counted when it is asked for.
vi.mock("../src/pages/Sessions.ts", () => {
	loaded.push("sessions")
	return { SessionsPage: undefined }
})
vi.mock("../src/pages/FileLibrary.ts", () => {
	loaded.push("files")
	return { FileLibrary: undefined }
})
vi.mock("../src/pages/VaultsIndex.ts", () => {
	loaded.push("vaults")
	return { VaultsIndex: undefined }
})
vi.mock("../src/pages/IntegrationCatalog.ts", () => {
	loaded.push("integrations")
	return { IntegrationCatalog: undefined }
})
vi.mock("../src/pages/ApiKeys.ts", () => {
	loaded.push("api keys")
	return { ApiKeys: undefined }
})
vi.mock("../src/pages/Webhooks.ts", () => {
	loaded.push("webhooks")
	return { Webhooks: undefined }
})

beforeEach(() => {
	stubApi(({ path }) =>
		path === "/auth/session"
			? { status: 204, body: null }
			: { body: { data: [], next_page: null, prev_page: null } },
	)
})
afterEach(() => {
	vi.unstubAllGlobals()
})

it("asks for every sidebar screen's chunk once the shell is drawn and the browser is idle", async () => {
	vi.stubGlobal("requestIdleCallback", (callback: () => void) => setTimeout(callback, 0))
	await mountRoute("/agents")
	await waitFor(
		() =>
			expect([...loaded].sort((a, b) => a.localeCompare(b))).toEqual([
				"api keys",
				"files",
				"integrations",
				"sessions",
				"vaults",
				"webhooks",
			]),
		{ timeout: 5000 },
	)
})
