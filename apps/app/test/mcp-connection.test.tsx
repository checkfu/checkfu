// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { waitFor } from "@testing-library/react"
import { McpConnection } from "../src/mcp-connection.tsx"
import { button, choose, click, mount, submit, type } from "./dom.tsx"

afterEach(() => vi.unstubAllGlobals())

describe(
	"connecting an MCP server from a vault",
	{ tags: ["acceptance", "oauth-dashboard-form"] },
	() => {
		it("uses the catalog OAuth target and clears client credentials entered for another server", async () => {
			const sent: Array<URLSearchParams> = []
			vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
				sent.push(new URLSearchParams(String(init.body ?? "")))
				return Promise.resolve(
					Response.json({ type: "refused", reason: "unavailable" }, { status: 409 }),
				)
			})
			const page = await mount(<McpConnection vaultId="vlt_tools" />)
			await click(button(page.container, "Connect an MCP server"))
			await type(page.container.querySelector('input[type="password"]'), "other-server-secret")
			await choose(page.container.querySelector("select"), "linear")
			expect(page.container.querySelector<HTMLInputElement>('input[type="url"]')?.readOnly).toBe(
				true,
			)
			await submit(page.container.querySelector("form"))
			expect(sent[0]?.get("server_url")).toBe("https://mcp.linear.app/mcp")
			expect(sent[0]?.get("display_name")).toBe("Linear")
			expect(sent[0]?.get("client_secret")).toBe("")
			expect(sent[0]?.get("scope")).toBe("read")
			await type(page.container.querySelector('input[placeholder="read"]'), "read write")
			await submit(page.container.querySelector("form"))
			expect(sent[1]?.get("scope")).toBe("read write")
			page.unmount()
		})

		it("locks the submitted fields and ignores a reservation after the form is reopened", async () => {
			const sent: Array<URLSearchParams> = []
			const first = Promise.withResolvers<Response>()
			vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
				sent.push(new URLSearchParams(String(init.body ?? "")))
				return sent.length === 1
					? first.promise
					: Promise.resolve(
							Response.json({ type: "refused", reason: "unavailable" }, { status: 409 }),
						)
			})
			const page = await mount(<McpConnection vaultId="vlt_tools" />)
			const url = () => page.container.querySelector<HTMLInputElement>('input[type="url"]')
			const form = () => page.container.querySelector("form")
			const toggle = () => click(button(page.container, "Connect an MCP server"))
			try {
				await toggle()
				await type(url(), "https://first.resource.test/mcp")
				await submit(form())
				await waitFor(() => expect(sent).toHaveLength(1))
				expect(form()?.querySelector("fieldset")?.disabled).toBe(true)

				await toggle()
				await toggle()
				await type(url(), "https://second.resource.test/mcp")
				await type(page.container.querySelector('input[type="password"]'), "second-server-secret")
				first.resolve(
					Response.json(
						{
							type: "refused",
							reason: "client_required",
							credential_id: "vcrd_first",
						},
						{ status: 409 },
					),
				)
				await waitFor(() => expect(page.queryClient.isMutating()).toBe(0))
				expect(url()?.value).toBe("https://second.resource.test/mcp")
				expect(url()?.disabled).toBe(false)

				await submit(form())
				await waitFor(() => expect(sent).toHaveLength(2))
				expect(sent[1]?.get("credential_id")).toBe("")
				expect(sent[1]?.get("server_url")).toBe("https://second.resource.test/mcp")
				expect(sent[1]?.get("client_secret")).toBe("second-server-secret")
			} finally {
				first.resolve(new Response(null, { status: 409 }))
				page.unmount()
			}
		})

		it("keeps the reserved credential on a manual-client retry and clears the client secret even when setup fails", async () => {
			const sent: Array<URLSearchParams> = []
			vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
				sent.push(new URLSearchParams(String(init.body ?? "")))
				return Promise.resolve(
					Response.json(
						{
							type: "refused",
							reason: "client_required",
							credential_id: "vcrd_reserved",
							redirect_uri:
								"https://dashboard.workspace.test/connections/callback/" + "a".repeat(64),
						},
						{ status: 409 },
					),
				)
			})
			const page = await mount(<McpConnection vaultId="vlt_tools" />)
			await click(button(page.container, "Connect an MCP server"))
			await type(
				page.container.querySelector('input[type="url"]'),
				"https://tools.resource.test/mcp",
			)
			await submit(page.container.querySelector("form"))
			expect(sent).toHaveLength(1)
			expect(sent[0]?.get("credential_id")).toBe("")
			expect(page.container.textContent).toContain("This server requires an OAuth client ID")
			const callback = page.container.querySelector<HTMLInputElement>("input[readonly]")
			expect(callback?.value).toBe(
				"https://dashboard.workspace.test/connections/callback/" + "a".repeat(64),
			)
			const secret = page.container.querySelector<HTMLInputElement>('input[type="password"]')
			await type(secret, "private-client-secret")
			expect(page.container.innerHTML).not.toContain("private-client-secret")
			await submit(page.container.querySelector("form"))
			expect(sent).toHaveLength(2)
			expect(sent[1]?.get("credential_id")).toBe("vcrd_reserved")
			expect(sent[1]?.get("client_secret")).toBe("private-client-secret")
			expect(secret?.value).toBe("")
			await click(button(page.container, "Connect an MCP server"))
			await click(button(page.container, "Connect an MCP server"))
			expect(page.container.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe(
				"https://tools.resource.test/mcp",
			)
			await submit(page.container.querySelector("form"))
			expect(sent[2]?.get("credential_id")).toBe("vcrd_reserved")
			expect(sent[2]?.get("client_secret")).toBe("")
			expect(page.container.innerHTML).not.toContain("private-client-secret")
			expect(
				JSON.stringify(
					page.queryClient
						.getQueryCache()
						.getAll()
						.map((query) => query.state.data),
				),
			).not.toContain("private-client-secret")
			page.unmount()
		})
		it("shows reconnection when the server requires a new sign-in and sends the existing credential", async () => {
			const sent: Array<URLSearchParams> = []
			vi.stubGlobal("fetch", (_url: string, init: RequestInit = {}) => {
				if (init.method === "POST") {
					sent.push(new URLSearchParams(String(init.body ?? "")))
					return Promise.resolve(
						Response.json(
							{ type: "refused", reason: "changed", credential_id: "vcrd_tools" },
							{ status: 409 },
						),
					)
				}
				return Promise.resolve(
					Response.json({ state: "reconnect", expires_at: null, issuer: null, server_url: null }),
				)
			})
			const page = await mount(
				<McpConnection
					vaultId="vlt_tools"
					credentialId="vcrd_tools"
					serverUrl="https://tools.resource.test/mcp"
				/>,
			)
			await waitFor(() => expect(page.container.textContent).toContain("Sign-in required"))
			await click(button(page.container, "Connect with OAuth"))
			await submit(page.container.querySelector("form"))
			expect(sent[0]?.get("credential_id")).toBe("vcrd_tools")
			expect(sent[0]?.get("server_url")).toBe("https://tools.resource.test/mcp")
			expect(page.container.textContent).toContain("This credential changed while connecting")
			page.unmount()
		})
	},
)
