import { apiOAuth } from "@checkfu/integrations/api"
import gitlab from "@checkfu/integrations/services/gitlab"
import slack from "@checkfu/integrations/services/slack"
import { fakeService } from "@checkfu/integrations/testing"
import type { FakeService } from "@checkfu/integrations/testing"
import { expect, it } from "vitest"
import { startConnectSignIn } from "./ConnectSignInVendor.ts"

const CLIENT = { clientId: "workerd-client", clientSecret: "client-SECRET-workerd-41bd" }
const QUERY_KEY = "query-SECRET-workerd-93fa"

interface Seen {
	readonly url: string
	readonly authorization: string | null
	readonly form: Readonly<Record<string, string>>
}

interface Issued {
	readonly access_token: string
	readonly refresh_token: string
}

// The vendor's side: every request it saw, every token pair it issued, and tokens that last
// `lifetime` seconds when one is given.
const recorded = (vendor: FakeService, tokenUrl: string, lifetime?: number) => {
	const seen: Array<Seen> = []
	const issued: Array<Issued> = []
	const answer = async (request: Request): Promise<Response> => {
		const text = await request.clone().text()
		seen.push({
			url: request.url,
			authorization: request.headers.get("authorization"),
			form: Object.fromEntries(new URLSearchParams(text)),
		})
		const response = await vendor(request)
		if (request.url !== tokenUrl || !response.ok) {
			return response
		}
		const tokens = (await response.json()) as Issued
		issued.push(tokens)
		return Response.json(lifetime === undefined ? tokens : { ...tokens, expires_in: lifetime })
	}
	return { seen, issued, answer }
}

type Stack = Awaited<ReturnType<typeof startConnectSignIn>>

const signIn = async (stack: Stack, vendor: FakeService, service: string, origin: string) => {
	const { apiJson, page, transcript } = stack
	const client = await apiJson<{ readonly redirect_uri: string }>("/v1/oauth_clients", {
		method: "POST",
		body: { service, client_id: CLIENT.clientId, client_secret: CLIENT.clientSecret },
	})
	expect(client.status, JSON.stringify(client.body)).toBe(201)
	transcript.push(JSON.stringify(client.body))
	const vault = await apiJson<{ readonly id: string }>("/v1/vaults", {
		method: "POST",
		body: { display_name: "Workerd end user" },
	})
	const link = await apiJson<{ readonly url: string }>(
		`/v1/vaults/${vault.body.id}/connect_sessions`,
		{ method: "POST", body: { services: [service] } },
	)
	const path = new URL(link.body.url).pathname
	const shown = await page(path)
	expect(shown.status).toBe(200)
	expect(shown.csp).toContain(`form-action 'self' ${origin};`)
	const started = await page(path, { service, intent: "sign_in" })
	expect(started.status).toBe(303)
	const authorization = new URL(started.location ?? "")
	expect(authorization.searchParams.get("redirect_uri")).toBe(client.body.redirect_uri)
	const callback = new URL(vendor.authorize("app", authorization.searchParams).redirectUrl ?? "")
	const done = await page(`${callback.pathname}${callback.search}`)
	expect(done.status, done.body).toBe(200)
	const saved = await apiJson<{
		readonly data: ReadonlyArray<{ readonly id: string; readonly auth: { readonly type: string } }>
	}>(`/v1/vaults/${vault.body.id}/credentials`)
	transcript.push(JSON.stringify(saved.body))
	expect(saved.body.data.map(({ auth }) => auth.type)).toEqual(["api_oauth"])
	return {
		authorization,
		redirectUri: client.body.redirect_uri,
		vaultId: vault.body.id,
		credentialId: saved.body.data[0]?.id ?? "",
	}
}

// One API request sent by a workflow with a vault credential, as an agent's tool call would be.
const call = async (
	stack: Stack,
	signal: AbortSignal,
	request: { readonly method: string; readonly url: string },
	credential: { readonly vault_id: string; readonly credential_id: string },
) => {
	const { apiJson, transcript } = stack
	const automation = await apiJson<{ readonly id: string }>("/v1/automations", {
		method: "POST",
		headers: { "idempotency-key": crypto.randomUUID() },
		body: {
			name: `Call ${request.url}`,
			start: "call",
			nodes: {
				call: { type: "http", ...request, credential, then: { out: "done", error: null } },
				done: { type: "end", result: "Called." },
			},
		},
		signal,
	})
	expect(automation.status, JSON.stringify(automation.body)).toBe(201)
	const firing = await apiJson<{ readonly id: string }>(
		`/v1/automations/${automation.body.id}/run_with_input`,
		{ method: "POST", body: { input: {} }, signal },
	)
	expect(firing.status, JSON.stringify(firing.body)).toBe(201)
	const run = () => apiJson<{ readonly status: string }>(`/v1/automation_runs/${firing.body.id}`)
	await expect
		.poll(async () => (await run()).body.status, { timeout: 60_000 })
		.not.toMatch(/^(?:queued|running)$/u)
	const settled = await run()
	transcript.push(JSON.stringify(settled.body))
	expect(settled.body, JSON.stringify(settled.body)).toMatchObject({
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
