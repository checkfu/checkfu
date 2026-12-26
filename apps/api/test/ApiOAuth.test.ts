import { apiOAuth } from "@checkfu/integrations/api"
import github from "@checkfu/integrations/services/github"
import { fakeService } from "@checkfu/integrations/testing"
import { BEARER_SEND } from "@checkfu/sdk/CredentialTarget"
import { afterEach, describe, expect, it } from "vitest"
import { CREDENTIAL_HEADER } from "../src/Workspace/MachineCredentials.ts"
import { makeMachineFetch } from "../src/Connection/MachineFetch.ts"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import { supplyOAuthGrant } from "../src/Connection/SuppliedOAuth.ts"
import type { SuppliedOAuthGrant } from "../src/Connection/SuppliedOAuth.ts"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { makeCustodyDatabase, testCustodyEncryption } from "./helpers/CustodyDatabase.ts"

const API = "https://api.github.com/"
const credential = "github-oauth"
const auth = {
	type: "static_secret" as const,
	scope: { match: "prefix" as const, targets: [API] },
	send: BEARER_SEND,
}
const CLIENT = { clientId: "Iv1.fixture", clientSecret: "client-secret-private" }
const REDIRECT = "https://app.example/connections/callback/api"
const [option] = apiOAuth(github)
if (option === undefined || !option.ready) {
	throw new Error("The GitHub definition has no ready OAuth option.")
}

const databases: Array<ReturnType<typeof makeCustodyDatabase>> = []
afterEach(() => {
	for (const db of databases.splice(0)) {
		db.close()
	}
})

const signIn = async (service: ReturnType<typeof fakeService>) => {
	const { code } = service.authorize(option.id, {
		client_id: CLIENT.clientId,
		response_type: "code",
		redirect_uri: REDIRECT,
		state: "state",
	})
	const response = await service(option.tokenUrl, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: REDIRECT,
			client_id: CLIENT.clientId,
			client_secret: CLIENT.clientSecret,
		}),
	})
	const tokens = (await response.json()) as { access_token: string; refresh_token: string }
	return tokens
}

const fixture = async (expiresAt: number | null, now = 10_000) => {
	const service = fakeService(github, { credentials: {}, oauth: { [option.id]: CLIENT } })
	const tokens = await signIn(service)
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
	const grant: SuppliedOAuthGrant = {
		server_url: API,
		access_token: tokens.access_token,
		expires_at: expiresAt,
		refresh: {
			refresh_token: tokens.refresh_token,
			token_endpoint: option.tokenUrl,
			client_id: CLIENT.clientId,
			client_secret: CLIENT.clientSecret,
			client_auth: "client_secret_post",
			scope: "",
			resource: null,
		},
	}
	expect(supplyOAuthGrant(db.sql, credential, auth, grant, "create", { encryption })).toEqual({
		refused: null,
	})
	const sent: Array<Request> = []
	const network = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		sent.push(request.clone())
		return service(request)
	}
	const credentials = makeOAuthCredentials(custody, grants, {
		fetch: network,
		now: () => now,
		live: async () => true,
		retain: () => {},
	})
	return { service, tokens, custody, grants, credentials, network, sent }
}

const getUser = { method: "GET", url: `${API}user`, headers: [] }

describe("api_oauth credentials", () => {
	it("refreshes an expired access token with the service's token endpoint before an API call", async () => {
		const f = await fixture(5000)
		const api = makeVaultApi(f.custody, f.network, f.credentials.resolve)
		const answer = await api(credential, getUser)
		expect(answer).toMatchObject({ ok: true, status: 200 })
		expect(f.sent.map((request) => request.url)).toEqual([option.tokenUrl, `${API}user`])
		const form = new URLSearchParams(await f.sent[0]!.text())
		expect(form.get("grant_type")).toBe("refresh_token")
		expect(form.get("refresh_token")).toBe(f.tokens.refresh_token)
		expect(f.sent[1]!.headers.get("authorization")).toBe("Bearer access_fixture_2")
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: {
				lifecycle: { phase: "ready" },
				access_token: "access_fixture_2",
				refresh_token: "refresh_fixture_2",
				expires_at: 10_000 + 3600 * 1000,
			},
		})
		expect(f.service.calls).toHaveLength(1)
	})

	it("refreshes once after the API rejects the access token", async () => {
		const f = await fixture(null)
		f.service.revoke(f.tokens.access_token)
		const api = makeVaultApi(f.custody, f.network, f.credentials.resolve)
		expect(await api(credential, getUser)).toMatchObject({ ok: true, status: 401 })
		expect(await api(credential, getUser)).toMatchObject({ ok: true, status: 200 })
		expect(f.sent.map((request) => request.url)).toEqual([
			`${API}user`,
			option.tokenUrl,
			`${API}user`,
		])
	})

	it("adds the access token to sandbox egress under the prefix and refuses other hosts", async () => {
		const f = await fixture(null)
		const machine = makeMachineFetch(f.custody, f.network, f.credentials.resolve)
		const call = (url: string) =>
			machine(new Request(url, { headers: { [CREDENTIAL_HEADER]: credential } }))
		expect((await call(`${API}user`)).status).toBe(200)
		expect(f.sent.at(-1)?.headers.get("authorization")).toBe(`Bearer ${f.tokens.access_token}`)
		const elsewhere = await call("https://api.gitlab.com/user")
		expect(elsewhere.status).toBe(403)
		expect(f.sent.some((request) => request.url.includes("gitlab"))).toBe(false)
	})

	it("redacts the access token from API answers", async () => {
		const f = await fixture(null)
		const api = makeVaultApi(
			f.custody,
			async (input, init) => {
				const request = new Request(input, init)
				return Response.json(
					{ echoed: request.headers.get("authorization") },
					{ headers: { "x-echo": request.headers.get("authorization") ?? "" } },
				)
			},
			f.credentials.resolve,
		)
		const answer = await api(credential, getUser)
		expect(answer).toMatchObject({ ok: true, status: 200 })
		expect(JSON.stringify(answer)).not.toContain(f.tokens.access_token)
	})

	it("asks for new tokens through the API when the service ends the grant", async () => {
		const f = await fixture(5000)
		f.service.revoke(f.tokens.refresh_token)
		expect(await f.credentials.resolve(credential, `${API}user`)).toEqual({
			refused:
				"This credential's OAuth tokens no longer work. Sign in again from a connect link, or update the credential with new tokens through the API.",
			kind: "authentication",
			reconnect: true,
		})
		const unsent = () => Promise.reject(new Error("Unexpected request"))
		expect(
			await makeVaultApi(f.custody, unsent, f.credentials.resolve)(credential, getUser),
		).toMatchObject({ ok: false, reconnect: true })
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "reauthorize" }, access_token: null },
		})
	})
})
