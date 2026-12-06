import { describe, expect, it } from "@effect/vitest"
import { Checkfu } from "../src/Checkfu.ts"
import { secret } from "../src/index.ts"

const credential = {
	id: "cred_0123456789abcdef0123456789abcdef",
	type: "vault_credential",
	metadata: {},
	vault_id: "vlt_0123456789abcdef0123456789abcdef",
	display_name: "GitHub",
	auth: {
		type: "static_secret",
		scope: { match: "exact", targets: ["https://api.githubcopilot.com/mcp/"] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	},
	custody: "held",
	created_at: "2026-11-28T00:00:00.000Z",
	updated_at: "2026-11-28T00:00:00.000Z",
	archived_at: null,
}

const refusal = (request: Promise<unknown>): Promise<string> => request.then(() => "sent", String)

describe("secret()", () => {
	it("hides the value when printed", () => {
		const token = secret("ghp_example_token_value")
		expect(String(token)).not.toContain("ghp_example_token_value")
		expect(JSON.stringify({ token })).not.toContain("ghp_example_token_value")
		expect(Checkfu.secret).toBe(secret)
	})

	it("is accepted by secret request fields and sent as a plain JSON string", async () => {
		const bodies: Array<unknown> = []
		const client = new Checkfu({
			apiKey: "ck_test_key",
			baseURL: "http://localhost:1337",
			maxRetries: 0,
			fetch: async (input, init) => {
				bodies.push(await new Request(input, init).json())
				return Response.json(credential, { status: 201 })
			},
		})
		const created = await client.vaults.credentials.create(credential.vault_id, {
			display_name: "GitHub",
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: ["https://api.githubcopilot.com/mcp/"] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				token: secret("ghp_example_token_value"),
			},
		})
		expect(bodies[0]).toMatchObject({ auth: { token: "ghp_example_token_value" } })
		expect(created.id).toBe(credential.id)
	})

	const capture = () => {
		const bodies: Array<unknown> = []
		const client = new Checkfu({
			apiKey: "ck_test_key",
			baseURL: "http://localhost:1337",
			maxRetries: 0,
			fetch: async (input, init) => {
				bodies.push(await new Request(input, init).json())
				return Response.json(credential, { status: 201 })
			},
		})
		return { bodies, client }
	}

	const scoped = {
		type: "static_secret",
		scope: { match: "exact", targets: ["https://api.githubcopilot.com/mcp/"] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	} as const

	it("accepts a plain string for a secret field", async () => {
		const { bodies, client } = capture()
		await client.vaults.credentials.create(credential.vault_id, {
			auth: { ...scoped, token: "ghp_plain_token_value" },
		})
		expect(bodies[0]).toMatchObject({ auth: { token: "ghp_plain_token_value" } })
	})

	it("sends a static_bearer credential as written", async () => {
		const { bodies, client } = capture()
		await client.vaults.credentials.create(credential.vault_id, {
			auth: {
				type: "static_bearer",
				mcp_server_url: "https://api.githubcopilot.com/mcp/",
				token: "ghp_plain_token_value",
			},
		})
		expect(bodies[0]).toEqual({
			auth: {
				type: "static_bearer",
				mcp_server_url: "https://api.githubcopilot.com/mcp/",
				token: "ghp_plain_token_value",
			},
		})
	})

	it("sends credential updates given as auth", async () => {
		const { bodies, client } = capture()
		const ids = { vault_id: credential.vault_id }
		await client.vaults.credentials
			.update(credential.id, {
				...ids,
				auth: { type: "static_bearer", token: "ghp_rotated_value" },
			})
			.catch(() => undefined)
		await client.vaults.credentials
			.update(credential.id, {
				...ids,
				auth: { type: "mcp_oauth", access_token: "oauth_access_value" },
			})
			.catch(() => undefined)
		expect(bodies).toEqual([
			{ auth: { type: "static_bearer", token: "ghp_rotated_value" } },
			{ auth: { type: "mcp_oauth", access_token: "oauth_access_value" } },
		])
	})

	it("names the broken rule without the value", async () => {
		const { bodies, client } = capture()
		for (const token of ["abc123", secret("abc123")]) {
			const error = await refusal(
				client.vaults.credentials.create(credential.vault_id, { auth: { ...scoped, token } }),
			)
			expect(String(error)).toContain("A credential token has at least 8 characters.")
			expect(String(error)).not.toContain("abc123")
		}
		const spaced = await refusal(
			client.vaults.credentials.create(credential.vault_id, {
				auth: { ...scoped, token: "has a space" },
			}),
		)
		expect(String(spaced)).toContain("only visible ASCII characters")
		expect(String(spaced)).not.toContain("has a space")
		expect(bodies).toEqual([])
	})

	it("explains a secret made by another copy of effect", async () => {
		const { bodies, client } = capture()
		const foreign = Object.assign(Object.create(null), { "~effect/Redacted": {} })
		const error = await refusal(
			client.vaults.credentials.create(credential.vault_id, {
				auth: { ...scoped, token: foreign },
			}),
		)
		expect(String(error)).toContain("Expected a string or secret(value) from @checkfu/sdk")
		expect(String(error)).toContain('["auth"]["token"]')
		expect(bodies).toEqual([])
	})
})
