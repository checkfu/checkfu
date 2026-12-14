import { apiOAuth } from "@checkfu/integrations/api"
import gitlab from "@checkfu/integrations/services/gitlab"
import ringcentral from "@checkfu/integrations/services/ringcentral"
import slack from "@checkfu/integrations/services/slack"
import { fakeService } from "@checkfu/integrations/testing"
import { expect, it } from "vitest"
import { recorded, runCall, signIn, startConnectSignIn } from "./ConnectSignInVendor.ts"
import type { ConnectSignInStack } from "./ConnectSignInVendor.ts"

const CLIENT = { clientId: "workerd-client", clientSecret: "client-SECRET-workerd-41bd" }
const QUERY_KEY = "query-SECRET-workerd-93fa"

const call = async (
	stack: ConnectSignInStack,
	signal: AbortSignal,
	request: { readonly method: string; readonly url: string },
	credential: { readonly vault_id: string; readonly credential_id: string },
) => {
	const { run, text } = await runCall(stack, signal, request, credential)
	expect(run, text).toMatchObject({
		status: "succeeded",
		steps: [
			{ node: "call", type: "http", exit: "out", output: { status: 200 } },
			{ node: "done", type: "end" },
		],
	})
}

const LIFETIME = 4
const expired = () =>
	new Promise<void>((settle) => {
		setTimeout(settle, LIFETIME * 1000 + 200)
	})

const noSecrets = (text: string) => {
	expect(text).not.toContain(CLIENT.clientSecret)
	expect(text).not.toContain(QUERY_KEY)
	expect(text).not.toMatch(/(?:access|refresh)_fixture_\d/u)
}

it(
	"signs in to a service that separates scopes with commas and keeps calling its API across refreshes",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ signal }) => {
		const tokenUrl = "https://slack.com/api/oauth.v2.user.access"
		const vendor = fakeService(slack, { credentials: {}, oauth: { app: CLIENT } })
		const { seen, issued, answer } = recorded(vendor, tokenUrl, LIFETIME)
		const stack = await startConnectSignIn("https://slack.com", answer, signal)
		try {
			const { authorization, vaultId, credentialId } = await signIn(
				stack,
				vendor,
				"slack",
				"https://slack.com",
				CLIENT,
			)
			expect(authorization.origin + authorization.pathname).toBe(
				"https://slack.com/oauth/v2_user/authorize",
			)
			const scope = authorization.searchParams.get("scope") ?? ""
			expect(scope).not.toContain(" ")
			const [option] = apiOAuth("slack", {})
			expect(option?.ready === true && option.scopes.length > 1).toBe(true)
			expect(scope.split(",")).toEqual(option?.ready === true ? [...option.scopes] : [])
			expect(seen).toHaveLength(1)
			expect(seen[0]).toMatchObject({ url: tokenUrl, form: { client_id: CLIENT.clientId } })
			expect(seen[0]?.authorization).toMatch(/^Basic /u)
			expect(seen[0]?.form).not.toHaveProperty("client_secret")

			await call(
				stack,
				signal,
				{ method: "POST", url: "https://slack.com/api/auth.test" },
				{ vault_id: vaultId, credential_id: credentialId },
			)
			expect(seen.slice(1)).toEqual([
				{
					url: "https://slack.com/api/auth.test",
					authorization: `Bearer ${issued[0]?.access_token}`,
					form: {},
				},
			])
			expect(vendor.calls).toMatchObject([{ kind: "check", credential: "app" }])

			for (const round of [1, 2]) {
				await expired()
				await call(
					stack,
					signal,
					{ method: "POST", url: "https://slack.com/api/auth.test" },
					{ vault_id: vaultId, credential_id: credentialId },
				)
				const [refresh, sent] = seen.slice(round * 2, round * 2 + 2)
				expect(refresh).toMatchObject({
					url: tokenUrl,
					form: { grant_type: "refresh_token", refresh_token: issued[round - 1]?.refresh_token },
				})
				expect(refresh?.form).not.toHaveProperty("redirect_uri")
				expect(refresh?.form["scope"] ?? scope).toBe(scope)
				expect(sent?.authorization).toBe(`Bearer ${issued[round]?.access_token}`)
			}
		} finally {
			noSecrets(await stack.stop())
		}
	},
)

it(
	"repeats the callback address on every refresh of a rotating sign-in and sends a key in the query",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ signal }) => {
		const tokenUrl = "https://gitlab.com/oauth/token"
		const userUrl = "https://gitlab.com/api/v4/user"
		const versionUrl = "https://gitlab.com/api/v4/version"
		const vendor = fakeService(gitlab, { credentials: {}, oauth: { app: CLIENT } })
		const { seen, issued, answer } = recorded(vendor, tokenUrl, LIFETIME)
		const stack = await startConnectSignIn(
			"https://gitlab.com",
			(request) => {
				if (!request.url.startsWith(versionUrl)) {
					return answer(request)
				}
				seen.push({
					url: request.url,
					authorization: request.headers.get("authorization"),
					form: {},
				})
				return Promise.resolve(Response.json({ version: "1" }))
			},
			signal,
		)
		try {
			const { redirectUri, vaultId, credentialId } = await signIn(
				stack,
				vendor,
				"gitlab",
				"https://gitlab.com",
				CLIENT,
			)
			expect(seen).toHaveLength(1)
			expect(seen[0]).toMatchObject({
				url: tokenUrl,
				authorization: null,
				form: {
					grant_type: "authorization_code",
					redirect_uri: redirectUri,
					client_secret: CLIENT.clientSecret,
				},
			})
			const credential = { vault_id: vaultId, credential_id: credentialId }

			for (const round of [1, 2]) {
				await expired()
				await call(stack, signal, { method: "GET", url: userUrl }, credential)
				expect(seen.slice(round * 2 - 1, round * 2 + 1)).toEqual([
					{
						url: tokenUrl,
						authorization: null,
						form: {
							grant_type: "refresh_token",
							refresh_token: issued[round - 1]?.refresh_token,
							redirect_uri: redirectUri,
							client_id: CLIENT.clientId,
							client_secret: CLIENT.clientSecret,
							...(round === 1 ? {} : { scope: "api" }),
						},
					},
					{ url: userUrl, authorization: `Bearer ${issued[round]?.access_token}`, form: {} },
				])
			}
			expect(new Set(issued.map((tokens) => tokens.refresh_token)).size).toBe(3)

			const key = await stack.apiJson<{ readonly id: string }>(
				`/v1/vaults/${vaultId}/credentials`,
				{
					method: "POST",
					body: {
						auth: {
							type: "static_secret",
							token: QUERY_KEY,
							scope: { match: "prefix", targets: ["https://gitlab.com/api/v4/"] },
							send: { type: "query", name: "private_token" },
						},
					},
				},
			)
			expect(key.status, JSON.stringify(key.body)).toBe(201)
			await call(
				stack,
				signal,
				{ method: "GET", url: versionUrl },
				{ vault_id: vaultId, credential_id: key.body.id },
			)
			expect(seen.slice(5)).toEqual([
				{ url: `${versionUrl}?private_token=${QUERY_KEY}`, authorization: null, form: {} },
			])
		} finally {
			noSecrets(await stack.stop())
		}
	},
)

it(
	"signs in to a service that takes no key and calls its API with the bearer across a refresh",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ signal }) => {
		const origin = "https://platform.ringcentral.com"
		const tokenUrl = `${origin}/restapi/oauth/token`
		const extensionUrl = `${origin}/restapi/v1.0/account/~/extension/~`
		const vendor = fakeService(ringcentral, { credentials: {}, oauth: { ringex_oauth: CLIENT } })
		const { seen, issued, answer } = recorded(vendor, tokenUrl, LIFETIME)
		const stack = await startConnectSignIn(origin, answer, signal)
		try {
			const { vaultId, credentialId } = await signIn(
				stack,
				vendor,
				"ringcentral",
				origin,
				CLIENT,
				"ringex_oauth",
			)
			const pages = stack.transcript.join("\n")
			expect(pages).toContain("<button>Sign in with RingCentral RingEX</button></form></body>")
			expect(pages).not.toContain('name="token"')
			expect(seen).toHaveLength(1)
			expect(seen[0]).toMatchObject({ url: tokenUrl, form: { grant_type: "authorization_code" } })
			expect(seen[0]?.authorization).toMatch(/^Basic /u)
			const credential = { vault_id: vaultId, credential_id: credentialId }

			await call(stack, signal, { method: "GET", url: extensionUrl }, credential)
			expect(seen.slice(1)).toEqual([
				{ url: extensionUrl, authorization: `Bearer ${issued[0]?.access_token}`, form: {} },
			])
			expect(vendor.calls).toMatchObject([{ kind: "check", credential: "ringex_oauth" }])

			await expired()
			await call(stack, signal, { method: "GET", url: extensionUrl }, credential)
			expect(seen[2]).toMatchObject({
				url: tokenUrl,
				form: { grant_type: "refresh_token", refresh_token: issued[0]?.refresh_token },
			})
			expect(seen[3]?.authorization).toBe(`Bearer ${issued[1]?.access_token}`)
			expect(seen).toHaveLength(4)
		} finally {
			noSecrets(await stack.stop())
		}
	},
)
