// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import "../src/effect-ui/DraftDiscardDialog.ts"
import "../src/pages/AgentConnectionEditor.ts"
import "../src/pages/AgentForm.ts"
import "../src/pages/CatalogApiKey.ts"
import "../src/pages/NewAgent.ts"
import { agentConnectionPath } from "../src/agent-connection.ts"
import { click, mountRoute, refreshFromVisibility, settle, stubApi, type } from "./native-dom.ts"

afterEach(() => {
	vi.unstubAllGlobals()
	history.replaceState(null, "", "/")
})

const nameField = (container: HTMLElement) =>
	waitFor(() => {
		const field = container.querySelector<HTMLInputElement>("#agent-name")
		if (field === null) {
			throw new Error("The agent form is not shown.")
		}
		return field
	})

const openNewAgent = async (url: string) => {
	stubApi(({ path }) =>
		path === "/auth/session"
			? { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-scope" } }
			: { body: { data: [], next_page: null, prev_page: null } },
	)
	const page = await mountRoute(url)
	return { page, name: await nameField(page.container) }
}

it.each([
	"/agents/new?server=https%3A%2F%2Fmcp.example.com%2Fmcp",
	"/agents/new?api=stripe",
	"/agents/new?connection=unknown",
])("asks before leaving an edited new agent at %s, and leaves when told to", async (url) => {
	const { page, name } = await openNewAgent(url)
	await type(name, "Research assistant")
	await page.navigate("/environments")
	await click(await page.findByRole("button", { name: "Keep editing" }))
	expect(page.location().url).toBe(url)
	expect(name.isConnected).toBe(true)
	expect(name.value).toBe("Research assistant")

	await page.navigate("/environments")
	await click(await page.findByRole("button", { name: "Discard and leave" }))
	await waitFor(() => expect(page.location().url).toBe("/environments"))
})

it("leaves an unedited new agent without a question", async () => {
	const { page } = await openNewAgent("/agents/new?server=https%3A%2F%2Fmcp.example.com%2Fmcp")
	await page.navigate("/environments")
	expect(page.location().url).toBe("/environments")
})

it("lets the browser ask before it closes the tab on an unsaved new agent", async () => {
	history.replaceState(null, "", "/agents/new")
	const { page, name } = await openNewAgent("/agents/new")
	const asks = () => !dispatchEvent(new Event("beforeunload", { cancelable: true }))
	expect(asks()).toBe(false)
	await type(name, "Research assistant")
	await settle()
	expect(asks()).toBe(true)

	await page.navigate("/environments")
	history.replaceState(null, "", "/environments")
	expect(page.location().url).toBe("/environments")
	expect(asks()).toBe(false)
	await page.navigate("/agents/new")
	expect((await nameField(page.container)).value).toBe("Research assistant")
})

it("keeps a Vault-linked draft through account refresh, retry and removal", async () => {
	const connection = {
		vault_id: "vlt_a",
		credential_id: "vcrd_work",
		server_url: "https://mcp.example.com/mcp",
	}
	const url = agentConnectionPath(connection)
	let status = 200
	let checks = 0
	const held = Promise.withResolvers<void>()
	stubApi(async ({ path }) => {
		if (path === "/auth/session") {
			return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-scope" } }
		}
		if (path === "/v1/vaults/vlt_a") {
			return { body: { id: "vlt_a", display_name: "Work", archived_at: null } }
		}
		if (path === "/v1/vaults/vlt_a/credentials/vcrd_work") {
			checks++
			if (status === 500) {
				await held.promise
			}
			if (status !== 200) {
				return { status, body: { error: { type: "api_error", message: "Unavailable" } } }
			}
			return {
				body: {
					id: "vcrd_work",
					vault_id: "vlt_a",
					display_name: "Issues",
					custody: "held",
					archived_at: null,
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [connection.server_url] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
				},
			}
		}
		return { body: { data: [], next_page: null, prev_page: null } }
	})
	const page = await mountRoute(url)
	const name = await nameField(page.container)
	await type(name, "Issue triage")
	const before = checks
	status = 500
	try {
		await refreshFromVisibility()
		await waitFor(() => expect(checks).toBeGreaterThan(before))
		expect(name.isConnected).toBe(true)
	} finally {
		held.resolve()
	}
	const retry = await page.findByRole("button", { name: "Retry account check" })
	expect(name.isConnected).toBe(true)
	status = 404
	await click(retry)
	await waitFor(() => expect(page.container.textContent).toContain("This account is unavailable"))
	expect(name.isConnected).toBe(true)
	expect(name.value).toBe("Issue triage")
	await page.navigate("/environments")
	await click(await page.findByRole("button", { name: "Keep editing" }))
	expect(page.location().url).toBe(url)
})
