import github from "@checkfu/integrations/services/github"
import { fakeService } from "@checkfu/integrations/testing"
import { afterEach, describe, expect, it } from "vitest"
import { apiSignIn } from "../src/Connection/ApiOAuthSignIn.ts"
import { connectAuthorizationUrl } from "../src/Connection/ConnectSignIn.ts"
import { makeOAuthAuthorizations } from "../src/Connection/OAuthAuthorizations.ts"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeOAuthOwner } from "../src/Connection/OAuthOwner.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import {
	exactToken,
	makeCustodyDatabase,
	testCustodyEncryption,
} from "./helpers/CustodyDatabase.ts"

const CLIENT = { clientId: "Iv1.fixture", clientSecret: "client-secret-private" }
const credential = "github"
const signIn = apiSignIn("github", {})
const closing: Array<() => void> = []
afterEach(() => {
	for (const close of closing.splice(0)) {
		close()
	}
})

const fixture = () => {
	if (signIn === null) {
		throw new Error("GitHub has no API sign-in.")
	}
	const db = makeCustodyDatabase()
	closing.push(db.close)
	const encryption = testCustodyEncryption()
	const custody = makeSecretCustody(
		db.sql,
		{
			replaced: (id) => {
				grants.replaced(id)
				attempts.erased(id)
			},
			erased: (id) => {
				grants.erased(id)
				attempts.erased(id)
			},
			sealed: () => {
				grants.sealed()
				attempts.sealed()
			},
		},
		encryption,
	)
	let clock = 2000
	const now = () => clock
	const grants = makeOAuthGrantStore(db.sql, custody, encryption)
	const attempts = makeOAuthAuthorizations(db.sql, grants, now, encryption)
	const service = fakeService(github, { credentials: {}, oauth: { app: CLIENT } })
	const sent: Array<string> = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		sent.push(request.url)
		return service(request)
	}
	const options = {
		fetch,
		now,
		access: async () => "held" as const,
		reserve: async (write: () => boolean) => db.sql.transaction(write),
		changed: () => {},
		retain: () => {},
		encryption,
	}
	const owner = makeOAuthOwner(db.sql, custody, grants, attempts, options)
	const credentials = makeOAuthCredentials(custody, grants, {
		...options,
		live: async () => true,
	})
	const request = {
		attempt: "attempt",
		credential,
		auth: signIn.auth,
		api: signIn.api,
		nonce: "cookie-nonce",
		state: "vault.attempt.public-state",
		browser: "signed-browser",
		origin: "https://dashboard.example",
		scope: "",
		client: { id: CLIENT.clientId, secret: CLIENT.clientSecret },
	}
	return {
		service,
		owner,
		grants,
		credentials,
		custody,
		fetch,
		sent,
		request,
		tick: (ms: number) => {
			clock += ms
		},
	}
}

describe("API sign-in for a catalog service", () => {
	it("builds a prefix-scoped bearer credential and the service's OAuth endpoints from the catalog", () => {
		expect(signIn).toEqual({
			name: "GitHub",
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: ["https://api.github.com/"] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			},
			api: {
				authorization_endpoint: "https://github.com/login/oauth/authorize",
				token_endpoint: "https://github.com/login/oauth/access_token",
				client_auth: "client_secret_post",
				scope: "",
				params: {},
			},
			scopes: [],
			separator: " ",
			lifetime: null,
		})
		expect(apiSignIn("no-such-service", {})).toBeNull()
		expect(apiSignIn("gitlab", {})).toBeNull()
		const slack = apiSignIn("slack", {})
		expect(slack).toMatchObject({ separator: "," })
		const url = connectAuthorizationUrl(slack!, {
			client_id: "client",
			scopes: ["chat:write", "channels:read"],
			redirect_uri: "https://api.example/connect/callback/key",
			state: "state",
			challenge: "challenge",
		})
		expect(url.searchParams.get("scope")).toBe("chat:write,channels:read")
		expect(url.searchParams.get("state")).toBe("state")
	})

	it("signs in with PKCE and state, stores the tokens and sends them to the API, then refreshes", async () => {
		const f = fixture()
		const started = await f.owner.begin(f.request)
		expect(started.type).toBe("redirect")
		const authorization = new URL(started.type === "redirect" ? started.url : "")
		expect(authorization.origin + authorization.pathname).toBe(
			"https://github.com/login/oauth/authorize",
		)
		expect(authorization.searchParams.get("client_id")).toBe(CLIENT.clientId)
		expect(authorization.searchParams.get("state")).toBe(f.request.state)
		expect(authorization.searchParams.get("code_challenge_method")).toBe("S256")
		const redirect = authorization.searchParams.get("redirect_uri") ?? ""
		expect(redirect).toMatch(/^https:\/\/dashboard\.example\/connections\/callback\/[a-f0-9]{64}$/u)
		const { code } = f.service.authorize("app", authorization.searchParams)
		expect(
			await f.owner.stage("attempt", f.request.nonce, "forged-state", code, undefined, redirect),
		).toBe(false)
		expect(
			await f.owner.stage(
				"attempt",
				f.request.nonce,
				f.request.state,
				code,
				undefined,
				"https://dashboard.example/connections/callback",
			),
		).toBe(false)
		expect(
			await f.owner.stage("attempt", f.request.nonce, f.request.state, code, undefined, redirect),
		).toBe(true)
		expect(await f.owner.confirm("attempt", f.request.nonce, "other-browser")).toEqual({
			type: "refused",
			reason: "unavailable",
		})
		expect(await f.owner.confirm("attempt", f.request.nonce, f.request.browser)).toEqual({
			type: "connected",
		})
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: {
				lifecycle: { phase: "ready" },
				access_token: "access_fixture_1",
				refresh_token: "refresh_fixture_1",
				profile: {
					server_url: "https://api.github.com/",
					token_endpoint: "https://github.com/login/oauth/access_token",
					client_auth: "client_secret_post",
				},
			},
		})
		const api = makeVaultApi(f.custody, f.fetch, f.credentials.resolve)
		const user = { method: "GET", url: "https://api.github.com/user", headers: [] }
		expect(await api(credential, user)).toMatchObject({ ok: true, status: 200 })
		f.tick(3600 * 1000)
		expect(await api(credential, user)).toMatchObject({ ok: true, status: 200 })
		expect(f.grants.read(credential)).toMatchObject({
			grant: { access_token: "access_fixture_2", refresh_token: "refresh_fixture_2" },
		})
		expect(f.service.calls).toHaveLength(2)
	})

	it("asks for the user's client with the callback to register, and refuses an MCP binding", async () => {
		const f = fixture()
		const { client: _client, ...unsigned } = f.request
		const refused = await f.owner.begin(unsigned)
		expect(refused).toMatchObject({ type: "refused", reason: "client_required" })
		expect("redirect_uri" in refused ? refused.redirect_uri : "").toMatch(
			/^https:\/\/dashboard\.example\/connections\/callback\/[a-f0-9]{64}$/u,
		)
		const exact = exactToken("unused", "https://api.github.com/mcp").auth
		expect(await f.owner.begin({ ...f.request, auth: exact })).toEqual({
			type: "refused",
			reason: "unavailable",
		})
		expect(f.sent).toEqual([])
		expect(f.custody.read(credential)).toBeNull()
	})
})
