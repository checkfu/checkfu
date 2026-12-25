import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { Checkfu } from "../src/Checkfu.ts"
import { CheckfuClient } from "../src/Client.ts"
import { secret } from "../src/index.ts"
import { encodeJsonBody } from "../src/PromiseRuntime.ts"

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

	it("refuses a value that is not set, such as a missing environment variable", () => {
		const missing: Record<string, string> = {}
		expect(() => secret(missing["SERVICE_API_KEY"]!)).toThrow(
			"secret() needs a string and got undefined. Check that the environment variable it reads is set.",
		)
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

	it("refuses an Effect Redacted value instead of sending its placeholder text", async () => {
		const { bodies, client } = capture()
		const error = await refusal(
			client.vaults.credentials.create(credential.vault_id, {
				auth: { ...scoped, token: Redacted.make("ghp_redacted_value") as never },
			}),
		)
		expect(error).toContain("Expected a string or secret(value) from @checkfu/sdk\n  at auth.token")
		expect(error).not.toContain("ghp_redacted_value")
		expect(bodies).toEqual([])
	})

	it("names where in the body an Effect Redacted value sits, array items included", () => {
		const body = {
			resources: [{ type: "github_repository", authorization_token: Redacted.make("ghp_x") }],
		}
		expect(() => encodeJsonBody(body)).toThrow(
			"Expected a string or secret(value) from @checkfu/sdk\n  at resources[0].authorization_token",
		)
	})

	it("is accepted for a repository's token and sent as a plain JSON string", async () => {
		const { bodies, client } = capture()
		const repository = {
			type: "github_repository",
			url: "https://github.com/acme/site",
			authorization_token: secret("ghp_example_token_value"),
		} as const
		await client.sessions
			.create({ agent: "agnt_1", resources: [repository] })
			.catch(() => undefined)
		await client.sessions.resources
			.update("sesrsc_1", {
				session_id: "sess_1",
				authorization_token: repository.authorization_token,
			})
			.catch(() => undefined)
		expect(bodies).toEqual([
			{
				agent: "agnt_1",
				resources: [{ ...repository, authorization_token: "ghp_example_token_value" }],
			},
			{ authorization_token: "ghp_example_token_value" },
		])
	})

	it("sends credential updates given as auth", async () => {
		const { bodies, client } = capture()
		const ids = { vault_id: credential.vault_id }
		await client.vaults.credentials
			.update(credential.id, {
				...ids,
				auth: { type: "mcp_oauth", access_token: "oauth_access_value" },
			})
			.catch(() => undefined)
		expect(bodies).toEqual([{ auth: { type: "mcp_oauth", access_token: "oauth_access_value" } }])
	})

	// The Effect client checks request fields before sending; the Promise client sends them as given
	// and the API answers with the same rule.
	const captureEffect = () => {
		const bodies: Array<unknown> = []
		const layer = CheckfuClient.layerFetch({
			apiKey: "ck_test_key",
			baseURL: "http://localhost:1337",
			maxRetries: 0,
			fetch: async (input, init) => {
				bodies.push(await new Request(input, init).json())
				return Response.json(credential, { status: 201 })
			},
		})
		const create = (token: unknown) =>
			refusal(
				Effect.runPromise(
					Effect.flatMap(CheckfuClient, (client) =>
						client.vaults.credentials.create(credential.vault_id, {
							auth: { ...scoped, token: token as string },
						}),
					).pipe(Effect.provide(layer)),
				),
			)
		return { bodies, create }
	}

	it("names the broken rule without the value", async () => {
		const { bodies, create } = captureEffect()
		for (const token of ["abc123", secret("abc123")]) {
			const error = await create(token)
			expect(String(error)).toContain("A credential token has at least 8 characters.")
			expect(String(error)).not.toContain("abc123")
		}
		const spaced = await create("has a space")
		expect(String(spaced)).toContain("only visible ASCII characters")
		expect(String(spaced)).not.toContain("has a space")
		expect(bodies).toEqual([])
	})

	it("explains a secret made by another copy of effect", async () => {
		const { bodies, create } = captureEffect()
		const foreign = Object.assign(Object.create(null), { "~effect/Redacted": {} })
		const error = await create(foreign)
		expect(String(error)).toContain("Expected a string or secret(value) from @checkfu/sdk")
		expect(String(error)).toContain("auth.token")
		expect(bodies).toEqual([])
	})
})
