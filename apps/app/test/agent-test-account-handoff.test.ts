// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { agentConnectionPath } from "../src/agent-connection.ts"
import { parseSessionTestAccounts } from "../src/agent-test-setup.ts"
import { click, mountRoute, stubApi, type } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

const connection = {
	vault_id: "vlt_a",
	credential_id: "vcrd_work",
	server_url: "https://mcp.example.com/mcp",
}

it.each(["YAML", "padded name", "changed URL"])(
	"uses only the matching saved server for Create and test after a %s edit",
	async (edit) => {
		const sent = stubApi(({ path, method, body }) => {
			if (path === "/auth/session") {
				return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-scope" } }
			}
			if (path === "/v1/vaults/vlt_a") {
				return { body: { id: "vlt_a", display_name: "Work", archived_at: null } }
			}
			if (path === "/v1/vaults/vlt_a/credentials/vcrd_work") {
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
			if (path === "/v1/agents" && method === "POST") {
				return {
					status: 201,
					body: {
						id: "agent_1",
						version: 1,
						type: "agent",
						...(typeof body === "object" && body !== null ? body : {}),
					},
				}
			}
			return { body: { data: [], next_page: null, prev_page: null } }
		})
		const page = await mountRoute(agentConnectionPath(connection))
		const field = (selector: string) => page.container.querySelector<HTMLInputElement>(selector)
		await waitFor(() => expect(field("#agent-name")).not.toBeNull(), { timeout: 5000 })
		await type(field("#agent-name"), "Triage")
		await type(field("#agent-model"), "configured-model")
		const press = async (name: string) => click(await page.findByRole("button", { name }))
		if (edit === "padded name") {
			await type(field('input[placeholder="github"]'), "  tools  ")
		} else {
			await press("YAML")
			const source = await waitFor(
				() => {
					const input = page.container.querySelector<HTMLTextAreaElement>("#agent-definition")
					if (!input?.value.includes("Triage")) {
						throw new Error("Waiting for YAML")
					}
					return input
				},
				{ timeout: 5000 },
			)
			await type(
				source,
				edit === "YAML"
					? source.value.replace("Triage", "Edited")
					: source.value.replace("mcp.example.com", "other.example.com"),
			)
			await press("Form")
		}
		await press("Create and test")
		await waitFor(() => expect(page.location().url).toContain("/sessions/new"))
		expect(
			sent.find(({ method, path }) => method === "POST" && path === "/v1/agents")?.body,
		).toMatchObject({ mcp_servers: [{ name: "tools" }] })
		const url = new URL(page.location().url, "https://dashboard.example.com")
		expect(parseSessionTestAccounts(url.searchParams.get("mcp_accounts") ?? undefined)).toEqual(
			edit === "changed URL"
				? []
				: [
						{
							vault_id: connection.vault_id,
							credential_id: connection.credential_id,
							server: "tools",
						},
					],
		)
	},
)
