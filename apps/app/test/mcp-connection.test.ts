// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import { fireEvent, waitFor, within } from "@testing-library/dom"
import { Effect, Exit, Scheduler, Scope } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { VaultOAuth } from "../src/effect-ui/VaultOAuth.ts"
import { button } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

const refusal = (
	reason: string,
	details: { readonly credential_id?: string; readonly redirect_uri?: string } = {},
) => Response.json({ type: "refused", reason, ...details }, { status: 409 })

const submittedFields = (url: string, init: RequestInit) => {
	expect(url).toBe("/connections/start")
	expect(init.method).toBe("POST")
	return new URLSearchParams(String(init.body ?? ""))
}

const mountOAuth = async (existing: { credentialId?: string; serverUrl?: string } = {}) => {
	const container = document.createElement("div")
	const scope = Scope.makeUnsafe()
	document.body.append(container)
	const unmount = async () => {
		await Effect.runPromise(Scope.close(scope, Exit.void))
		container.remove()
	}
	try {
		const root = await Effect.runPromise(
			BrowserHost.mountEffect(VaultOAuth, { vaultId: "vlt_tools", ...existing }, container).pipe(
				Effect.provideService(Scope.Scope, scope),
				Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
			),
		)
		const view = within(container)
		return {
			container,
			model: root.model,
			get: <Field extends HTMLElement = HTMLInputElement>(label: string) =>
				view.getByLabelText<Field>(label),
			open: async (label = "Connect an MCP server") => {
				button(container, label).click()
				await view.findByLabelText("Server URL")
			},
			submit: () => button(container, "Continue to sign in").click(),
			unmount,
		}
	} catch (error) {
		await unmount()
		throw error
	}
}

const enter = (field: HTMLInputElement, value: string) =>
	fireEvent.input(field, { target: { value } })

const setServer = (field: HTMLInputElement, value: string) => {
	enter(field, value)
	fireEvent.change(field)
}

describe("connecting an MCP server from a vault", { tags: ["acceptance"] }, () => {
	it("uses the catalog OAuth target and clears client credentials entered for another server", async () => {
		const sent: Array<URLSearchParams> = []
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			sent.push(submittedFields(url, init))
			return refusal("unavailable")
		})
		const page = await mountOAuth()
		try {
			await page.open()
			within(page.container).getByText("Advanced OAuth settings").click()
			enter(page.get("OAuth client secret"), "other-server-secret")
			fireEvent.change(page.get<HTMLSelectElement>("Connector"), { target: { value: "linear" } })
			await waitFor(() => expect(page.get("Server URL").readOnly).toBe(true))
			page.submit()
			await waitFor(() => expect(sent).toHaveLength(1))
			expect(sent[0]?.get("server_url")).toBe("https://mcp.linear.app/mcp")
			expect(sent[0]?.get("display_name")).toBe("Linear")
			expect(sent[0]?.get("client_secret")).toBe("")
			expect(sent[0]?.get("scope")).toBe("read")
			await within(page.container).findByRole("alert")
			within(page.container).getByText("Advanced OAuth settings").click()
			enter(page.get("Scopes"), "read write")
			page.submit()
			await waitFor(() => expect(sent).toHaveLength(2))
			expect(sent[1]?.get("scope")).toBe("read write")
		} finally {
			await page.unmount()
		}
	})

	it("keeps advanced inputs for an equivalent server URL and clears them for a different resource", async ({
		task,
	}) => {
		const sent: Array<URLSearchParams> = []
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			sent.push(submittedFields(url, init))
			return refusal("unavailable")
		})
		const page = await mountOAuth()
		try {
			await page.open()
			setServer(page.get("Server URL"), "https://tools.resource.test/catalog")
			await waitFor(() =>
				expect(page.model()?.values.server).toBe("https://tools.resource.test/catalog"),
			)
			within(page.container).getByText("Advanced OAuth settings").click()
			enter(page.get("Scopes"), "catalog:read")
			enter(page.get("OAuth client ID"), "catalog-client")
			enter(page.get("OAuth client secret"), "synthetic-catalog-secret")

			enter(page.get("Server URL"), "")
			setServer(page.get("Server URL"), "https://TOOLS.RESOURCE.TEST:443/catalog")
			await waitFor(() =>
				expect(page.model()?.values.server).toBe("https://TOOLS.RESOURCE.TEST:443/catalog"),
			)
			expect(page.get("Scopes").value).toBe("catalog:read")
			expect(page.get("OAuth client ID").value).toBe("catalog-client")
			expect(page.get("OAuth client secret").value).toBe("synthetic-catalog-secret")

			const newServer = "https://tools.resource.test/inventory"
			setServer(page.get("Server URL"), newServer)
			await waitFor(() => expect(page.model()?.values.server).toBe(newServer))
			expect(page.get("Scopes").value).toBe("")
			expect(page.get("OAuth client ID").value).toBe("")
			expect(page.get("OAuth client secret").value).toBe("")
			page.submit()
			await waitFor(() => expect(sent).toHaveLength(1))
			expect(Object.fromEntries(sent[0] ?? [])).toMatchObject({
				server_url: newServer,
				scope: "",
				client_id: "",
				client_secret: "",
			})

			await within(page.container).findByRole("alert")
			enter(page.get("Scopes"), "inventory:read")
			enter(page.get("OAuth client ID"), "inventory-client")
			enter(page.get("OAuth client secret"), "synthetic-inventory-secret")
			const uncommittedServer = "https://tools.resource.test/warehouse"
			enter(page.get("Server URL"), uncommittedServer)
			page.submit()
			await waitFor(() => expect(sent).toHaveLength(2))
			expect(Object.fromEntries(sent[1] ?? [])).toMatchObject({
				server_url: uncommittedServer,
				scope: "",
				client_id: "",
				client_secret: "",
			})
		} finally {
			await page.unmount()
		}
	})

	it("locks submitted fields and cancels a reservation reply when leaving the form", async () => {
		const sent: Array<URLSearchParams> = []
		const first = Promise.withResolvers<Response>()
		let originalSignal: AbortSignal | null | undefined
		vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
			sent.push(submittedFields(url, init))
			if (sent.length === 1) {
				originalSignal = init.signal
				return first.promise
			}
			return Promise.resolve(refusal("unavailable"))
		})
		const page = await mountOAuth()
		try {
			await page.open()
			setServer(page.get("Server URL"), "https://first.resource.test/mcp")
			page.submit()
			await waitFor(() => expect(sent).toHaveLength(1))
			expect(page.container.querySelector("fieldset")?.disabled).toBe(true)
			expect(button(page.container, "Connect an MCP server").disabled).toBe(true)
			expect(originalSignal?.aborted).toBe(false)
			await page.unmount()
			expect(originalSignal?.aborted).toBe(true)

			const next = await mountOAuth()
			try {
				await next.open()
				setServer(next.get("Server URL"), "https://second.resource.test/mcp")
				within(next.container).getByText("Advanced OAuth settings").click()
				enter(next.get("OAuth client secret"), "second-server-secret")
				first.resolve(refusal("client_required", { credential_id: "vcrd_first" }))
				await first.promise
				await new Promise<void>((done) => {
					setTimeout(done, 0)
				})
				expect(next.get("Server URL").value).toBe("https://second.resource.test/mcp")
				expect(next.get("Server URL").disabled).toBe(false)
				next.submit()
				await waitFor(() => expect(sent).toHaveLength(2))
				expect(sent[1]?.get("credential_id")).toBe("")
				expect(sent[1]?.get("server_url")).toBe("https://second.resource.test/mcp")
				expect(sent[1]?.get("client_secret")).toBe("second-server-secret")
			} finally {
				await next.unmount()
			}
		} finally {
			first.resolve(refusal("unavailable"))
			await page.unmount()
		}
	})

	it("keeps the reserved credential on a manual-client retry and clears the client secret even when setup fails", async () => {
		const sent: Array<URLSearchParams> = []
		const callback = "https://dashboard.workspace.test/connections/callback/" + "a".repeat(64)
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			sent.push(submittedFields(url, init))
			return refusal("client_required", {
				credential_id: "vcrd_reserved",
				redirect_uri: callback,
			})
		})
		const page = await mountOAuth()
		try {
			await page.open()
			setServer(page.get("Server URL"), "https://tools.resource.test/mcp")
			page.submit()
			await within(page.container).findByText(/This server requires an OAuth client ID/u)
			expect(sent).toHaveLength(1)
			expect(sent[0]?.get("credential_id")).toBe("")
			expect(page.get("Redirect URI").value).toBe(callback)
			enter(page.get("OAuth client ID"), "catalog-client")
			enter(page.get("Scopes"), "catalog:read")
			enter(page.get("OAuth client secret"), "private-client-secret")
			expect(page.container.innerHTML).not.toContain("private-client-secret")
			page.submit()
			await waitFor(() => expect(sent).toHaveLength(2))
			expect(sent[1]?.get("credential_id")).toBe("vcrd_reserved")
			expect(sent[1]?.get("client_secret")).toBe("private-client-secret")
			await waitFor(() => expect(page.get("OAuth client secret").value).toBe(""))
			expect(page.get("OAuth client ID").value).toBe("catalog-client")
			expect(page.get("Scopes").value).toBe("catalog:read")
			await waitFor(() =>
				expect(button(page.container, "Connect an MCP server").disabled).toBe(false),
			)
			button(page.container, "Connect an MCP server").click()
			await waitFor(() => expect(page.container.querySelector("form")).toBeNull())
			await page.open()
			expect(page.get("Server URL").value).toBe("https://tools.resource.test/mcp")
			page.submit()
			await waitFor(() => expect(sent).toHaveLength(3))
			expect(sent[2]?.get("credential_id")).toBe("vcrd_reserved")
			expect(sent[2]?.get("client_id")).toBe("catalog-client")
			expect(sent[2]?.get("scope")).toBe("catalog:read")
			expect(sent[2]?.get("client_secret")).toBe("")
			expect(JSON.stringify(page.model())).not.toContain("private-client-secret")
		} finally {
			await page.unmount()
		}
	})

	it("shows reconnection when the server requires a new sign-in and sends the existing credential", async () => {
		const sent: Array<URLSearchParams> = []
		vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
			if (init.method === "POST") {
				sent.push(submittedFields(url, init))
				return refusal("changed", { credential_id: "vcrd_tools" })
			}
			const status = new URL(url, "https://dashboard.workspace.test")
			expect(status.pathname).toBe("/connections/status")
			expect(status.searchParams.get("vault")).toBe("vlt_tools")
			expect(status.searchParams.get("credential")).toBe("vcrd_tools")
			return Response.json({
				state: "reconnect",
				expires_at: null,
				issuer: null,
				server_url: null,
			})
		})
		const page = await mountOAuth({
			credentialId: "vcrd_tools",
			serverUrl: "https://tools.resource.test/mcp",
		})
		try {
			await within(page.container).findByText("Sign-in required")
			await page.open("Reconnect")
			page.submit()
			await within(page.container).findByText(/This credential changed while connecting/u)
			expect(sent[0]?.get("credential_id")).toBe("vcrd_tools")
			expect(sent[0]?.get("server_url")).toBe("https://tools.resource.test/mcp")
		} finally {
			await page.unmount()
		}
	})

	it.each([
		["reconnect", "client_rejected", "The provider no longer recognises this app."],
		["reconnect", "invalid_grant", "The provider ended this sign-in."],
		["connected", "client_rejected", "The provider no longer recognises this app."],
	])("says why a %s connection needs attention (%s)", async (state, reason, sentence) => {
		vi.stubGlobal("fetch", async () =>
			Response.json({ state, reason, expires_at: null, issuer: null, server_url: null }),
		)
		const page = await mountOAuth({
			credentialId: "vcrd_tools",
			serverUrl: "https://tools.resource.test/mcp",
		})
		try {
			await within(page.container).findByText(new RegExp(sentence, "u"))
		} finally {
			await page.unmount()
		}
	})

	it("says nothing while a connected sign-in waits out a short provider outage", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json({
				state: "connected",
				reason: "server_error",
				expires_at: null,
				issuer: null,
				server_url: null,
			}),
		)
		const page = await mountOAuth({
			credentialId: "vcrd_tools",
			serverUrl: "https://tools.resource.test/mcp",
		})
		try {
			await within(page.container).findByText("Connected")
			expect(page.container.textContent).not.toMatch(/provider/u)
		} finally {
			await page.unmount()
		}
	})
})
