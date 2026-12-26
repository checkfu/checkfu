import { BEARER_SEND } from "@checkfu/sdk/CredentialTarget"
import { afterEach, describe, expect, it } from "vitest"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import { supplyOAuthGrant, suppliedOAuthSummary } from "../src/Connection/SuppliedOAuth.ts"
import type { SuppliedOAuthGrant } from "../src/Connection/SuppliedOAuth.ts"
import { makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import { makeCustodyDatabase, testCustodyEncryption } from "./helpers/CustodyDatabase.ts"
import { startScriptedMcpServer } from "./workerd/ScriptedMcpServer.ts"

const server = "https://tools.example/mcp"
const credential = "supplied"
const auth = {
	type: "static_secret" as const,
	scope: { match: "exact" as const, targets: [server] as const },
	send: BEARER_SEND,
}
const ACCESS = "supplied-access-private"
const REFRESH = "supplied-refresh-private"
const CLIENT_SECRET = "supplied-client-private"
const NEW_ACCESS = "supplied-new-access-private"
const NEW_REFRESH = "supplied-new-refresh-private"
const supplied: SuppliedOAuthGrant = {
	server_url: server,
	access_token: ACCESS,
	expires_at: 1000,
	refresh: {
		refresh_token: REFRESH,
		token_endpoint: "https://auth.example/oauth/token",
		client_id: "app-client",
		client_secret: CLIENT_SECRET,
		client_auth: "client_secret_post",
		scope: "",
		resource: null,
	},
}

const databases: Array<ReturnType<typeof makeCustodyDatabase>> = []
const closing: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const close of closing.splice(0).reverse()) {
		await close()
	}
	for (const db of databases.splice(0)) {
		db.close()
	}
})

const fixture = (grant: SuppliedOAuthGrant, tokenEndpoint: (request: Request) => Response) => {
	const db = makeCustodyDatabase()
	databases.push(db)
	const encryption = testCustodyEncryption()
	const custody = makeSecretCustody(
		db.sql,
		{
			replaced: (id) => grants.replaced(id),
			erased: (id) => grants.erased(id),
			sealed: () => grants.sealed(),
		},
		encryption,
	)
	const grants = makeOAuthGrantStore(db.sql, custody, encryption)
	expect(supplyOAuthGrant(db.sql, credential, auth, grant, "create", { encryption })).toEqual({
		refused: null,
	})
	const sent: Array<Request> = []
	const credentials = makeOAuthCredentials(custody, grants, {
		fetch: async (input, init) => {
			const request = new Request(input, init)
			sent.push(request.clone())
			return tokenEndpoint(request)
		},
		now: () => 2000,
		live: async () => true,
		retain: () => {},
	})
	return { db, custody, grants, credentials, sent }
}

const rotation = () =>
	Response.json({
		access_token: NEW_ACCESS,
		refresh_token: NEW_REFRESH,
		token_type: "Bearer",
		expires_in: 3600,
		scope: "tools:read",
	})

describe("OAuth tokens supplied through the vault API", () => {
	it("refreshes an expired access token before the MCP request and keeps the rotated tokens", async () => {
		const upstream = await startScriptedMcpServer()
		closing.push(() => upstream.close())
		const f = fixture(supplied, rotation)
		const vault = makeVaultMcp(
			f.custody,
			async (input, init) => fetch(new Request(upstream.url, new Request(input, init))),
			f.credentials.resolve,
		)
		closing.push(() => vault.drop())
		const listed = await vault.list(credential, "session", server, 100_000, "list")
		expect(listed).toMatchObject({ ok: true })
		expect(f.sent).toHaveLength(1)
		const [refresh] = f.sent
		expect(refresh?.url).toBe("https://auth.example/oauth/token")
		const form = new URLSearchParams(await refresh!.text())
		expect(form.get("grant_type")).toBe("refresh_token")
		expect(form.get("refresh_token")).toBe(REFRESH)
		expect(form.get("client_id")).toBe("app-client")
		expect(form.get("client_secret")).toBe(CLIENT_SECRET)
		expect(form.has("resource")).toBe(false)
		expect(form.has("scope")).toBe(false)
		expect(form.has("redirect_uri")).toBe(false)
		expect(upstream.authorizations.length).toBeGreaterThan(0)
		expect(upstream.authorizations.every((value) => value === `Bearer ${NEW_ACCESS}`)).toBe(true)
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: {
				lifecycle: { phase: "ready" },
				access_token: NEW_ACCESS,
				refresh_token: NEW_REFRESH,
				expires_at: 2000 + 3600 * 1000,
				scope: "tools:read",
			},
		})
		expect(suppliedOAuthSummary(f.grants.read(credential))).toEqual({
			expires_at: 2000 + 3600 * 1000,
			refresh: {
				token_endpoint: "https://auth.example/oauth/token",
				client_id: "app-client",
				client_auth: "client_secret_post",
				scope: "tools:read",
				resource: null,
			},
		})
		const output = JSON.stringify(listed)
		for (const secret of [ACCESS, REFRESH, CLIENT_SECRET, NEW_ACCESS, NEW_REFRESH]) {
			expect(output).not.toContain(secret)
		}
	})

	it("refreshes once after the MCP server rejects the access token, then lists with the new one", async () => {
		const upstream = await startScriptedMcpServer()
		closing.push(() => upstream.close())
		const f = fixture({ ...supplied, expires_at: null }, rotation)
		let rejected = 0
		const vault = makeVaultMcp(
			f.custody,
			async (input, init) => {
				const request = new Request(input, init)
				if (request.headers.get("authorization") === `Bearer ${ACCESS}`) {
					rejected++
					return new Response(null, { status: 401 })
				}
				return fetch(new Request(upstream.url, request))
			},
			f.credentials.resolve,
		)
		closing.push(() => vault.drop())
		expect(await vault.list(credential, "session", server, 100_000, "list")).toMatchObject({
			ok: true,
		})
		expect(rejected).toBe(1)
		expect(f.sent).toHaveLength(1)
		expect(upstream.authorizations.every((value) => value === `Bearer ${NEW_ACCESS}`)).toBe(true)
	})

	it("asks for authorization when the refresh fails or when an expired token has no refresh", async () => {
		const failing = fixture(supplied, () =>
			Response.json({ error: "invalid_grant" }, { status: 400 }),
		)
		const refused = await failing.credentials.resolve(credential, server)
		expect(refused).toEqual({
			refused: `Credential ${credential} needs to be reconnected: its sign-in does not work. Replace its tokens, then try again.`,
			kind: "authentication",
			reconnect: true,
		})
		expect(failing.sent).toHaveLength(1)
		expect(failing.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "reauthorize" }, access_token: null, refresh_token: null },
		})
		expect(await failing.credentials.resolve(credential, server)).toEqual(refused)
		expect(suppliedOAuthSummary(failing.grants.read(credential))).toEqual({
			expires_at: null,
			refresh: null,
		})

		const linked = fixture({ ...supplied, refresh: null, connect_link: true }, rotation)
		expect(await linked.credentials.resolve(credential, server)).toMatchObject({
			refused: `Credential ${credential} needs to be reconnected: its sign-in does not work. Sign in again from a connect link, or replace its tokens, then try again.`,
			reconnect: true,
		})

		const unrefreshed = fixture({ ...supplied, refresh: null }, rotation)
		expect(await unrefreshed.credentials.resolve(credential, server)).toHaveProperty("refused")
		expect(unrefreshed.sent).toHaveLength(0)
	})

	it("keeps the requested scope as the bound on what a refresh may grant", async () => {
		const bounded = fixture(
			{ ...supplied, refresh: { ...supplied.refresh!, scope: "tools:write" } },
			rotation,
		)
		expect(await bounded.credentials.resolve(credential, server)).toHaveProperty("refused")
		expect(new URLSearchParams(await bounded.sent[0]!.text()).get("scope")).toBe("tools:write")
	})

	it("repeats the stored authorization callback on refresh", async () => {
		const redirect_uri = "https://api.example/connect/callback/key"
		const f = fixture({ ...supplied, refresh: { ...supplied.refresh!, redirect_uri } }, rotation)
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			held: { token: NEW_ACCESS },
		})
		const form = new URLSearchParams(await f.sent[0]!.text())
		expect(form.get("grant_type")).toBe("refresh_token")
		expect(form.get("redirect_uri")).toBe(redirect_uri)
	})

	it("replaces the tokens and refresh settings on rotation and leaves a retried create alone", async () => {
		const f = fixture({ ...supplied, expires_at: 9000 }, rotation)
		const encryption = testCustodyEncryption()
		expect(
			supplyOAuthGrant(
				f.db.sql,
				credential,
				auth,
				{ ...supplied, access_token: "other" },
				"create",
				{ encryption },
			),
		).toEqual({ refused: null })
		expect(f.grants.read(credential)).toMatchObject({ grant: { access_token: ACCESS } })
		expect(
			supplyOAuthGrant(
				f.db.sql,
				credential,
				auth,
				{ ...supplied, access_token: NEW_ACCESS, expires_at: null, refresh: null },
				"replace",
				{ encryption },
			),
		).toEqual({ refused: null })
		const lease = await f.credentials.resolve(credential, server)
		expect(lease).toMatchObject({ held: { token: NEW_ACCESS } })
		expect(suppliedOAuthSummary(f.grants.read(credential))).toEqual({
			expires_at: null,
			refresh: null,
		})
		f.custody.erase(credential)
		expect(
			supplyOAuthGrant(f.db.sql, credential, auth, supplied, "replace", { encryption }),
		).toEqual({
			refused: "erased",
		})
		expect(suppliedOAuthSummary(f.grants.read(credential))).toBeNull()
	})
})
