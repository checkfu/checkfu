import { describe, expect, it } from "vitest"
import * as Schema from "effect/Schema"
import {
	exchangeOAuthCode,
	prepareOAuthAuthorization,
	startOAuthAuthorization,
	oauthRedirect,
} from "../src/Connection/OAuthAuthorization.ts"

const server = "https://tools.example/mcp"
const origin = "https://dashboard.example"
const issuer = "https://auth.example"
const redirect = origin + "/connections/callback"
const metadata = {
	issuer,
	authorization_endpoint: issuer + "/authorize",
	token_endpoint: issuer + "/token",
	response_types_supported: ["code"],
	code_challenge_methods_supported: ["S256"],
	token_endpoint_auth_methods_supported: ["none"],
	client_id_metadata_document_supported: true,
	authorization_response_iss_parameter_supported: true,
	scopes_supported: ["read", "admin", "offline_access"],
}
const fixture = (
	options: {
		readonly metadata?: Readonly<Record<string, Schema.Json>>
		readonly resource?: string
		readonly oidc?: boolean
		readonly token?: Readonly<Record<string, Schema.Json>>
		readonly challengeScope?: string | null
		readonly resourceScopes?: ReadonlyArray<string>
		readonly publicMcpResponse?: boolean
	} = {},
) => {
	const requests: Array<Request> = []
	const send: typeof fetch = async (input, init) => {
		const request = new Request(input, init)
		requests.push(request)
		expect(request.redirect).toBe("manual")
		const url = new URL(request.url)
		if (request.url === server) {
			if (options.publicMcpResponse === true) {
				return Response.json({
					jsonrpc: "2.0",
					id: "authorization-discovery",
					error: { code: -32_601, message: "Unknown method" },
				})
			}
			return new Response(null, {
				status: 401,
				headers: {
					"www-authenticate":
						`Bearer resource_metadata="https://tools.example/.well-known/oauth-protected-resource/mcp"` +
						(options.challengeScope === null
							? ""
							: `, scope="${options.challengeScope ?? "read"}"`),
				},
			})
		}
		if (
			url.origin === new URL(server).origin &&
			url.pathname.includes("/.well-known/oauth-protected-resource")
		) {
			return Response.json({
				resource: options.resource ?? server,
				authorization_servers: [issuer],
				...(options.resourceScopes === undefined
					? {}
					: { scopes_supported: options.resourceScopes }),
			})
		}
		if (url.pathname.includes("/.well-known/oauth-authorization-server")) {
			return options.oidc
				? new Response(null, { status: 404 })
				: Response.json({ ...metadata, ...options.metadata })
		}
		if (url.pathname.includes("/.well-known/openid-configuration")) {
			return Response.json({
				...metadata,
				...options.metadata,
				jwks_uri: issuer + "/jwks",
				subject_types_supported: ["public"],
				id_token_signing_alg_values_supported: ["RS256"],
			})
		}
		if (request.url === issuer + "/register") {
			return Response.json({
				...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
					await request.clone().json(),
				),
				client_id: "registered-client",
			})
		}
		if (request.url === issuer + "/token") {
			return Response.json({
				access_token: "private-access",
				token_type: "Bearer",
				scope: "read",
				...options.token,
			})
		}
		throw new Error("Unexpected fixture HTTP request.")
	}
	return {
		requests,
		send,
		prepare: () => prepareOAuthAuthorization({ server, origin, scope: "read", fetch: send }),
	}
}

describe("OAuth authorization protocol", { tags: ["acceptance"] }, () => {
	it("uses a distinct callback and client document when issuer responses are not identified", async () => {
		const f = fixture({ metadata: { authorization_response_iss_parameter_supported: false } })
		const prepared = await f.prepare()
		expect(prepared.redirect).toMatch(
			/^https:\/\/dashboard\.example\/connections\/callback\/[a-f0-9]{64}$/u,
		)
		expect(prepared.redirect).not.toBe(await oauthRedirect(origin, "https://other.example", false))
		expect(prepared.profile.client_id).toBe(
			origin + "/.well-known/oauth-client/" + prepared.redirect.split("/").at(-1),
		)
		await expect(startOAuthAuthorization(prepared, "state", redirect)).rejects.toThrow(
			"callback changed",
		)
	})
	it("uses the challenge permissions without requiring the owner to enter scopes", async () => {
		const f = fixture()
		const prepared = await prepareOAuthAuthorization({ server, origin, scope: "", fetch: f.send })
		expect(prepared.scope).toBe("read offline_access")
		expect(prepared.scope).not.toContain("admin")
	})
	it("discovers OAuth metadata when the MCP endpoint answers without an authorization challenge", async () => {
		const f = fixture({ publicMcpResponse: true })
		const prepared = await f.prepare()
		expect(prepared.profile).toMatchObject({
			issuer,
			resource: server,
			client_id: origin + "/.well-known/oauth-client",
		})
		expect(f.requests.map(({ method, url }) => [method, url])).toEqual([
			["POST", server],
			["GET", "https://tools.example/.well-known/oauth-protected-resource/mcp"],
			["GET", issuer + "/.well-known/oauth-authorization-server"],
		])
	})
	it("requires an owner-supplied client when discovery advertises no registration method", async () => {
		const f = fixture({ metadata: { client_id_metadata_document_supported: false } })
		await expect(f.prepare()).rejects.toMatchObject({ _tag: "OAuthClientRequired" })
		expect(f.requests.filter(({ method }) => method === "POST").map(({ url }) => url)).toEqual([
			server,
		])
	})
	it.each([
		["the challenge's", "read", ["read", "write"], "read offline_access"],
		["the resource's advertised", null, ["read", "write"], "read write offline_access"],
		["no", null, undefined, "offline_access"],
	] as const)(
		"requests %s permissions when the owner enters none",
		async (_, challengeScope, resourceScopes, scope) => {
			const f = fixture({
				challengeScope,
				...(resourceScopes === undefined ? {} : { resourceScopes }),
			})
			const prepared = await prepareOAuthAuthorization({ server, origin, scope: "", fetch: f.send })
			expect(prepared.scope).toBe(scope)
		},
	)
	it.each([false, true])(
		"discovers validated metadata (OIDC fallback: %s), selects a public client and requests only approved permissions",
		async (oidc) => {
			const f = fixture({ oidc })
			const prepared = await f.prepare()
			expect(prepared.profile).toMatchObject({
				client_id: origin + "/.well-known/oauth-client",
				client_secret: null,
				client_auth: "none",
				resource: server,
				issuer,
			})
			expect(prepared.scope).toBe("read offline_access")
			expect(prepared.scope).not.toContain("admin")
			const start = await startOAuthAuthorization(prepared, "private-state", redirect)
			expect(start.authorizationUrl.origin + start.authorizationUrl.pathname).toBe(
				metadata.authorization_endpoint,
			)
			const query = start.authorizationUrl.searchParams
			expect(Object.fromEntries(query)).toMatchObject({
				response_type: "code",
				client_id: prepared.profile.client_id,
				redirect_uri: redirect,
				state: "private-state",
				resource: server,
				scope: prepared.scope,
				code_challenge_method: "S256",
			})
			const hash = new Uint8Array(
				await crypto.subtle.digest("SHA-256", new TextEncoder().encode(start.codeVerifier)),
			)
			const challenge = btoa(String.fromCodePoint(...hash))
				.replaceAll("+", "-")
				.replaceAll("/", "_")
				.replace(/=+$/u, "")
			expect(query.get("code_challenge")).toBe(challenge)
			expect(start.authorizationUrl.href).not.toContain(start.codeVerifier)
			expect(
				f.requests.filter((request) => request.method === "POST").map((request) => request.url),
			).toEqual([server])
		},
	)

	it("registers a web callback and both code and refresh grants when metadata documents are unavailable", async () => {
		const f = fixture({
			metadata: {
				client_id_metadata_document_supported: false,
				registration_endpoint: issuer + "/register",
			},
		})
		const prepared = await f.prepare()
		expect(prepared.profile.client_id).toBe("registered-client")
		const registrations = f.requests.filter((request) => request.url === issuer + "/register")
		expect(registrations).toHaveLength(1)
		expect(await registrations[0]!.json()).toMatchObject({
			redirect_uris: [redirect],
			application_type: "web",
			grant_types: ["authorization_code", "refresh_token"],
			token_endpoint_auth_method: "none",
			scope: "read offline_access",
		})
	})

	it("pins a supplied client to the discovered issuer without exposing its secret in the authorization URL", async () => {
		const f = fixture({
			metadata: { token_endpoint_auth_methods_supported: ["client_secret_basic"] },
		})
		const prepared = await prepareOAuthAuthorization({
			server,
			origin,
			scope: "read",
			fetch: f.send,
			client: { id: "client", secret: "private-client-secret" },
		})
		const start = await startOAuthAuthorization(prepared, "state", redirect)
		expect(start.authorizationUrl.href).not.toContain("private-client-secret")
		expect(prepared.profile.client_auth).toBe("client_secret_basic")
	})

	it.each([
		["foreign issuer", { issuer: "https://other.example" }, server],
		["foreign resource", {}, "https://other.example/mcp"],
		["unrelated resource path", {}, server + "/other"],
		["missing PKCE", { code_challenge_methods_supported: ["plain"] }, server],
		["private token endpoint", { token_endpoint: "https://host.localhost./token" }, server],
		[
			"private authorization endpoint",
			{ authorization_endpoint: "https://127.0.0.1/authorize" },
			server,
		],
	] as const)(
		"rejects %s before any client registration or token request",
		async (_, override, resource) => {
			const f = fixture({ metadata: override, resource })
			await expect(f.prepare()).rejects.toThrow()
			expect(
				f.requests.some((request) => request.method === "POST" && request.url !== server),
			).toBe(false)
		},
	)

	it.each([
		[true, undefined, false],
		[true, issuer, true],
		[false, undefined, true],
		[false, "https://other.example", false],
	] as const)(
		"checks callback issuer before code redemption (advertised %s, returned %s)",
		async (supported, returned, accepted) => {
			const f = fixture({
				metadata: { authorization_response_iss_parameter_supported: supported },
			})
			const prepared = await f.prepare()
			const start = await startOAuthAuthorization(prepared, "state", prepared.redirect)
			const pending = exchangeOAuthCode(
				prepared,
				{
					code: "private-code",
					verifier: start.codeVerifier,
					redirect: prepared.redirect,
					issuer: returned,
				},
				{
					fetch: f.send,
					signal: new AbortController().signal,
					now: () => 2000,
					mayDispatch: async () => true,
				},
			)
			if (accepted) {
				expect(await pending).toEqual({
					access_token: "private-access",
					refresh_token: null,
					expires_at: null,
					refresh_at: null,
					scope: "read",
				})
				const sent = f.requests.filter((request) => request.url === issuer + "/token")
				expect(sent).toHaveLength(1)
				expect(Object.fromEntries(new URLSearchParams(await sent[0]!.text()))).toMatchObject({
					grant_type: "authorization_code",
					code: "private-code",
					code_verifier: start.codeVerifier,
					redirect_uri: prepared.redirect,
					resource: server,
				})
			} else {
				await expect(pending).rejects.toThrow()
				expect(
					f.requests.some((request) => request.method === "POST" && request.url !== server),
				).toBe(false)
			}
		},
	)

	it("does not redeem a code when its durable authorization claim changed", async () => {
		const f = fixture()
		const prepared = await f.prepare()
		await expect(
			exchangeOAuthCode(
				prepared,
				{ code: "private-code", verifier: "verifier", redirect, issuer },
				{
					fetch: f.send,
					signal: new AbortController().signal,
					now: () => 2000,
					mayDispatch: async () => false,
				},
			),
		).rejects.toThrow("connection changed")
		expect(f.requests.some((request) => request.method === "POST" && request.url !== server)).toBe(
			false,
		)
	})
})

it("adds a catalog OAuth option only on the discovered issuer and authorization endpoint", async () => {
	const catalogServer = "https://calendarmcp.googleapis.com/mcp/v1"
	const catalogIssuer = "https://accounts.google.com"
	const authorizationEndpoint = catalogIssuer + "/o/oauth2/v2/auth"
	const prepared = {
		profile: {
			server_url: catalogServer,
			issuer: catalogIssuer,
			resource: catalogServer,
			authorization_endpoint: authorizationEndpoint,
			token_endpoint: "https://oauth2.googleapis.com/token",
			client_id: "fixture-client",
			client_secret: "fixture-client-secret",
			client_auth: "client_secret_post" as const,
		},
		scope: "calendar.read",
		issParameterSupported: true,
		redirect,
	}
	const start = await startOAuthAuthorization(prepared, "fixture-state", redirect)
	expect(Object.fromEntries(start.authorizationUrl.searchParams)).toMatchObject({
		access_type: "offline",
		client_id: "fixture-client",
		state: "fixture-state",
		code_challenge_method: "S256",
		redirect_uri: redirect,
		scope: prepared.scope,
		resource: catalogServer,
	})
	expect(start.authorizationUrl.href).not.toContain("fixture-client-secret")

	for (const profile of [
		{ ...prepared.profile, server_url: catalogServer + "/other" },
		{ ...prepared.profile, issuer },
		{ ...prepared.profile, authorization_endpoint: authorizationEndpoint + "/other" },
	]) {
		const other = await startOAuthAuthorization({ ...prepared, profile }, "fixture-state", redirect)
		expect(other.authorizationUrl.searchParams.has("access_type")).toBe(false)
	}
})
