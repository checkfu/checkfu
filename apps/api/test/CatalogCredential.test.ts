import { describe, expect, it, vi } from "vitest"
import stripeDefinition from "@checkfu/integrations/services/stripe"
import type { ServiceDefinition } from "@checkfu/integrations/validate"
import {
	catalogCredentialCheckable,
	checkCatalogCredential,
} from "../src/Connection/CatalogCredential.ts"

const token = "integration-test-only"
const stripe = { service: "stripe", credential: "api_key", token }

describe("catalog credential checks", () => {
	it("uses the catalog target and send rule through the normal credentialed transport", async () => {
		const fetcher = vi.fn<typeof fetch>(async (input) => {
			const request = new Request(input)
			expect(request.url).toBe("https://api.stripe.com/v1/account")
			expect(request.method).toBe("GET")
			expect(request.redirect).toBe("manual")
			expect(request.headers.get("authorization")).toBe("Bearer " + token)
			expect(request.headers.has("x-checkfu-credential")).toBe(false)
			expect(request.headers.get("user-agent")).toBe("Checkfu-Tools/1.0")
			return Response.json({ object: "account", id: "acct_fixture" })
		})
		expect(await checkCatalogCredential(stripe, fetcher)).toEqual({
			ok: true,
			account: "acct_fixture",
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: ["https://api.stripe.com/"] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			},
		})
		expect(fetcher).toHaveBeenCalledTimes(1)
	})

	it("names a host setting written with a scheme, a path or a port before any check", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => Response.json({}))
		const message =
			"Enter the ActiveCampaign API host as a host name only, such as youraccount.api-us1.com, without https:// or a path."
		for (const api_host of [
			"https://x.api-us1.com/path",
			"x.api-us1.com/path",
			"x.api-us1.com:8443",
			"not a host",
		]) {
			expect(
				await checkCatalogCredential(
					{ service: "activecampaign", credential: "api_key", token, settings: { api_host } },
					fetcher,
				),
				api_host,
			).toEqual({ ok: false, message })
		}
		expect(fetcher).not.toHaveBeenCalled()
	})

	it("checks a catalog credential whose token is attached to the request path", async () => {
		const botToken = "12345:bot_fixture"
		const fetcher = vi.fn<typeof fetch>(async (input) => {
			const request = new Request(input)
			expect(request.url).toBe(`https://api.telegram.org/bot${botToken}/getMe`)
			expect(request.redirect).toBe("manual")
			expect(request.headers.has("authorization")).toBe(false)
			return Response.json({ ok: true, result: { id: 12_345, username: "fixture_bot" } })
		})
		expect(
			await checkCatalogCredential(
				{ service: "telegram", credential: "bot_token", token: botToken },
				fetcher,
			),
		).toEqual({
			ok: true,
			account: "fixture_bot",
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: ["https://api.telegram.org/"] },
				send: { type: "path_prefix", prefix: "/bot{token}" },
			},
		})
		expect(fetcher).toHaveBeenCalledTimes(1)
	})

	it("checks a credential a definition places in a query parameter", async () => {
		const service = structuredClone(stripeDefinition) as ServiceDefinition
		const surface = service.reference.surfaces.api as { accepts: ReadonlyArray<unknown> }
		surface.accepts = [{ credential: "api_key", send: { query: "api_key" } }]
		const fetcher = vi.fn<typeof fetch>(async (input) => {
			const request = new Request(input)
			expect(request.url).toBe(`https://api.stripe.com/v1/account?api_key=${token}`)
			expect(request.headers.has("authorization")).toBe(false)
			return Response.json({ object: "account", id: `acct_${token}` })
		})
		expect(
			await checkCatalogCredential({ service, credential: "api_key", token }, fetcher),
		).toEqual({
			ok: true,
			account: "acct_[redacted]",
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: ["https://api.stripe.com/"] },
				send: { type: "query", name: "api_key" },
			},
		})
		expect(fetcher).toHaveBeenCalledTimes(1)
	})

	it("returns the vendor rejection without echoing the token", async () => {
		const fetcher = vi.fn<typeof fetch>(async () =>
			Response.json({ error: { message: "Invalid API key " + token } }, { status: 401 }),
		)
		const result = await checkCatalogCredential(stripe, fetcher)
		expect(result).toMatchObject({ ok: false, message: expect.stringContaining("Invalid API key") })
		expect(JSON.stringify(result)).not.toContain(token)
	})

	it("marks a check as refused only when the service answered that it does not take the credential", async () => {
		const answers: ReadonlyArray<readonly [string, () => Response | Promise<Response>, boolean]> = [
			["401", () => Response.json({}, { status: 401 }), true],
			["403", () => new Response("Forbidden", { status: 403 }), true],
			["404", () => Response.json({}, { status: 404 }), true],
			["200 with another answer", () => Response.json({ ok: false }), true],
			["200 with a page", () => new Response("<html>Back soon</html>"), false],
			["408", () => new Response(null, { status: 408 }), false],
			["429", () => Response.json({}, { status: 429 }), false],
			["500", () => Response.json({}, { status: 500 }), false],
			["503", () => new Response(null, { status: 503 }), false],
			["302", () => new Response(null, { status: 302, headers: { location: "/" } }), false],
			["no answer", () => Promise.reject(new TypeError("fetch failed")), false],
		]
		for (const [name, answer, refused] of answers) {
			const result = await checkCatalogCredential(stripe, async () => answer())
			expect(result.ok, name).toBe(false)
			expect("refused" in result, name).toBe(refused)
		}
	})

	it("checks a protected catalog resource only after the same anonymous GET is denied", async () => {
		const resource = {
			service: "meilisearch",
			credential: "api_key",
			settings: { host: "search.example.com", index_uid: "selected_index" },
			token,
		}
		const stats = { numberOfDocuments: 0, isIndexing: false, fieldDistribution: {} }
		for (const anonymousStatus of [200, 302, 404, 429, 500, 401, 403]) {
			const fetcher = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(Response.json(stats, { status: anonymousStatus }))
				.mockResolvedValueOnce(Response.json(stats))
			const protectedResource = anonymousStatus === 401 || anonymousStatus === 403
			expect(await checkCatalogCredential(resource, fetcher)).toMatchObject({
				ok: protectedResource,
			})
			expect(fetcher).toHaveBeenCalledTimes(protectedResource ? 2 : 1)
			for (const [index, [input]] of fetcher.mock.calls.entries()) {
				const request = new Request(input)
				expect(request.url).toBe("https://search.example.com/indexes/selected_index/stats")
				expect(request.method).toBe("GET")
				expect(request.redirect).toBe("manual")
				expect(request.headers.has("x-checkfu-credential")).toBe(false)
				expect(request.headers.get("authorization")).toBe(index === 0 ? null : "Bearer " + token)
				expect(request.headers.get("user-agent")).toBe("Checkfu-Tools/1.0")
				if (index === 0) {
					expect(request.credentials).toBe("omit")
				}
			}
		}
	})

	it("discards redirects and refuses an invalid path token or a private catalog destination", async () => {
		const fetcher = vi.fn<typeof fetch>(
			async () =>
				new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } }),
		)
		expect(await checkCatalogCredential(stripe, fetcher)).toMatchObject({ ok: false })
		expect(fetcher).toHaveBeenCalledTimes(1)
		fetcher.mockClear()
		expect(
			await checkCatalogCredential(
				{ service: "telegram", credential: "bot_token", token: "invalid/token" },
				fetcher,
			),
		).toMatchObject({ ok: false })
		expect(
			await checkCatalogCredential(
				{
					service: "gitlab",
					credential: "fine_grained_token",
					token,
					settings: { host: "localhost" },
				},
				fetcher,
			),
		).toMatchObject({ ok: false })
		expect(fetcher).not.toHaveBeenCalled()
	})

	it("earns an access token with a catalog client ID and secret, checks with it, and stores a client_credentials rule", async () => {
		const client = "falcon-client-1:falcon-SECRET"
		const fetcher = vi.fn<typeof fetch>(async (input) => {
			const request = new Request(input)
			expect(request.redirect).toBe("manual")
			if (request.url === "https://api.us-2.crowdstrike.com/oauth2/token") {
				expect(request.headers.has("authorization")).toBe(false)
				expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual({
					grant_type: "client_credentials",
					client_id: "falcon-client-1",
					client_secret: "falcon-SECRET",
				})
				return Response.json({ token_type: "bearer", expires_in: 1799, access_token: "earned" })
			}
			expect(request.url).toBe(
				"https://api.us-2.crowdstrike.com/devices/queries/devices/v1?limit=1",
			)
			expect(request.headers.get("authorization")).toBe("Bearer earned")
			return Response.json({ resources: [], errors: [] })
		})
		const settings = { host: "api.us-2.crowdstrike.com" }
		expect(
			await checkCatalogCredential(
				{ service: "crowdstrike", credential: "client", token: client, settings },
				fetcher,
			),
		).toMatchObject({
			ok: true,
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: ["https://api.us-2.crowdstrike.com/"] },
				send: {
					type: "client_credentials",
					token_url: "https://api.us-2.crowdstrike.com/oauth2/token",
					client_auth: "body",
				},
			},
		})
		expect(fetcher).toHaveBeenCalledTimes(2)
		expect(
			await checkCatalogCredential(
				{ service: "crowdstrike", credential: "client", token: "no-colon-in-this", settings },
				fetcher,
			),
		).toEqual({ ok: false, message: expect.stringContaining("client_id:client_secret") })
		expect(
			await checkCatalogCredential(
				{ service: "crowdstrike", credential: "client", token: client },
				fetcher,
			),
		).toEqual({ ok: false, message: "The service's token address needs its settings." })
		expect(fetcher).toHaveBeenCalledTimes(2)
		expect(catalogCredentialCheckable("crowdstrike", "client")).toBe(true)
		expect(catalogCredentialCheckable("spotify", "app")).toBe(true)
		expect(catalogCredentialCheckable("twitch", "app")).toBe(false)
	})
})
