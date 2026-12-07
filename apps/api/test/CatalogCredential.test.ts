import { describe, expect, it, vi } from "vitest"
import { checkCatalogCredential } from "../src/Connection/CatalogCredential.ts"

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

	it("returns the vendor rejection without echoing the token", async () => {
		const fetcher = vi.fn<typeof fetch>(async () =>
			Response.json({ error: { message: "Invalid API key " + token } }, { status: 401 }),
		)
		const result = await checkCatalogCredential(stripe, fetcher)
		expect(result).toMatchObject({ ok: false, message: expect.stringContaining("Invalid API key") })
		expect(JSON.stringify(result)).not.toContain(token)
	})

	it("discards redirects and refuses an unsupported attachment or private catalog destination", async () => {
		const fetcher = vi.fn<typeof fetch>(
			async () =>
				new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } }),
		)
		expect(await checkCatalogCredential(stripe, fetcher)).toMatchObject({ ok: false })
		expect(fetcher).toHaveBeenCalledTimes(1)
		fetcher.mockClear()
		expect(
			await checkCatalogCredential(
				{ service: "telegram", credential: "bot_token", token },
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
})
