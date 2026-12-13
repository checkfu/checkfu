// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import { waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { signInOption, signInService } from "../src/api-sign-in.ts"
import { CatalogApiSignIn } from "../src/pages/CatalogApiSignIn.ts"
import { mountView, stubApi, submit, type } from "./native-dom.ts"

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

it("offers sign-in only for catalog OAuth options the host can complete", () => {
	expect(signInOption("github", {})).toMatchObject({
		ready: true,
		authorizationUrl: "https://github.com/login/oauth/authorize",
	})
	expect(signInOption("slack", {})).toMatchObject({ ready: true, scopeSeparator: "," })
	expect(signInOption("zendesk", {})).toBeUndefined()
	expect(signInOption("zendesk", { subdomain: "acme" })).toMatchObject({ ready: true })
	expect(signInOption("no-such-service", {})).toBeUndefined()
})

it("names the one service whose sign-in builds a credential's target and send rule", () => {
	const bearer = { header: "Authorization", value: "Bearer {token}" }
	expect(signInService({ target: "https://api.github.com/", ...bearer })).toBe("github")
	expect(
		signInService({
			target: "https://api.github.com/",
			header: "authorization",
			value: bearer.value,
		}),
	).toBe("github")
	expect(
		signInService({ target: "https://api.github.com/", header: "X-Token", value: "{token}" }),
	).toBeNull()
	expect(signInService({ target: "https://graph.microsoft.com/", ...bearer })).toBeNull()
	expect(signInService({ target: "https://api.example.com/", ...bearer })).toBeNull()
})

it.each([
	{ second: "redirect", opened: true },
	{ second: "already_exists", opened: false },
] as const)(
	"signs in again to the vault's existing credential for the service ($second)",
	async ({ second, opened }) => {
		const authorize = "https://github.com/login/oauth/authorize?state=synthetic"
		stubApi(() => ({
			body: {
				data: [{ id: "vlt_1", display_name: "Acme", archived_at: null }],
				next_page: null,
			},
		}))
		const api = globalThis.fetch
		const starts: Array<Readonly<Record<string, string>>> = []
		vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
			if (path !== "/connections/start") {
				return api(path, init)
			}
			const fields = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")))
			starts.push(fields)
			return starts.length === 1 || second === "already_exists"
				? Response.json(
						{ type: "refused", reason: "already_exists", credential_id: "vcrd_github" },
						{ status: 409 },
					)
				: Response.json({ type: "redirect", url: authorize, credential_id: "vcrd_github" })
		})
		const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined)
		const page = await mountView("/agents/new?api=github", (container) =>
			BrowserHost.mountEffect(CatalogApiSignIn, { service: "github" }, container),
		)
		const view = within(page.container)
		await waitFor(() => expect(view.getByRole("option", { name: "Acme" })).toBeTruthy())
		await type(view.getByLabelText<HTMLInputElement>("Client ID"), "synthetic-client")
		const secret = view.getByLabelText<HTMLInputElement>("Client secret")
		secret.value = "synthetic-secret"
		await submit(secret.closest("form"))
		await waitFor(() => expect(starts).toHaveLength(2))
		const first = {
			vault_id: "vlt_1",
			service: "github",
			client_id: "synthetic-client",
			client_secret: "synthetic-secret",
		}
		expect(starts).toEqual([first, { ...first, credential_id: "vcrd_github" }])
		if (opened) {
			await waitFor(() => expect(assign).toHaveBeenCalledWith(authorize))
		} else {
			await view.findByText(/already has a credential in this vault/u)
			expect(assign).not.toHaveBeenCalled()
		}
		await page.unmount()
	},
)
