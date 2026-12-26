import gitlab from "@checkfu/integrations/services/gitlab"
import { fakeService } from "@checkfu/integrations/testing"
import { expect, it } from "vitest"
import { recorded, runCall, signIn, startConnectSignIn } from "./ConnectSignInVendor.ts"

const CLIENT = { clientId: "workerd-client", clientSecret: "client-SECRET-workerd-before" }
const NEXT_SECRET = "client-SECRET-workerd-after"
const LIFETIME = 4
const expired = () =>
	new Promise<void>((settle) => {
		setTimeout(settle, LIFETIME * 1000 + 200)
	})

const presentedSecret = async (request: Request): Promise<string | null> => {
	const basic = request.headers.get("authorization")
	return basic === null
		? new URLSearchParams(await request.clone().text()).get("client_secret")
		: decodeURIComponent(atob(basic.replace("Basic ", "")).split(":")[1] ?? "")
}

it(
	"keeps a person's sign-in working after the OAuth client's secret changed at the service and here",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ signal }) => {
		const origin = "https://gitlab.com"
		const tokenUrl = `${origin}/oauth/token`
		const elsewhere = `${origin}/another/token`
		const user = { method: "GET", url: `${origin}/api/v4/user` }
		const vendor = fakeService(gitlab, { credentials: {}, oauth: { app: CLIENT } })
		let secret = CLIENT.clientSecret
		const { seen, answer } = recorded(
			async (request) => {
				if (request.url === elsewhere) {
					return Response.json({ error: "invalid_client" }, { status: 401 })
				}
				if (request.url !== tokenUrl || secret === CLIENT.clientSecret) {
					return vendor(request)
				}
				if ((await presentedSecret(request)) !== secret) {
					return Response.json({ error: "invalid_client" }, { status: 401 })
				}
				const headers = new Headers(request.headers)
				const form = new URLSearchParams(await request.text())
				if (headers.has("authorization")) {
					headers.set("authorization", `Basic ${btoa(`${CLIENT.clientId}:${CLIENT.clientSecret}`)}`)
				} else {
					form.set("client_secret", CLIENT.clientSecret)
				}
				headers.delete("content-length")
				return vendor(new Request(tokenUrl, { method: "POST", headers, body: form.toString() }))
			},
			tokenUrl,
			LIFETIME,
		)
		const stack = await startConnectSignIn(origin, answer, signal)
		const tokenRequests = () => seen.filter(({ url }) => url === tokenUrl).length
		try {
			const { vaultId, credentialId } = await signIn(stack, vendor, "gitlab", origin, CLIENT)
			const pair = { vault_id: vaultId, credential_id: credentialId }
			expect((await runCall(stack, signal, user, pair)).run.status).toBe("succeeded")

			secret = NEXT_SECRET
			const clients = await stack.apiJson<{
				readonly data: ReadonlyArray<{ readonly id: string }>
			}>("/v1/oauth_clients")
			const updated = await stack.apiJson(`/v1/oauth_clients/${clients.body.data[0]?.id}`, {
				method: "POST",
				body: { client_secret: NEXT_SECRET },
			})
			expect(updated.status, JSON.stringify(updated.body)).toBe(200)

			await expired()
			const before = tokenRequests()
			const call = await runCall(stack, signal, user, pair)
			expect(call.run.status, call.text).toBe("succeeded")
			expect(tokenRequests()).toBe(before + 2)

			await expired()
			expect((await runCall(stack, signal, user, pair)).run.status).toBe("succeeded")
			expect(tokenRequests()).toBe(before + 3)

			const other = await stack.apiJson<{ readonly id: string }>(
				`/v1/vaults/${vaultId}/credentials`,
				{
					method: "POST",
					body: {
						auth: {
							type: "api_oauth",
							scope: { match: "prefix", targets: [`${origin}/another`] },
							access_token: "another-access",
							expires_at: "2020-01-01T00:00:00Z",
							refresh: {
								refresh_token: "another-refresh",
								token_endpoint: elsewhere,
								client_id: CLIENT.clientId,
								client_secret: "another-secret",
								token_endpoint_auth: "client_secret_post",
							},
						},
					},
				},
			)
			expect(other.status, JSON.stringify(other.body)).toBe(201)
			const refused = await runCall(
				stack,
				signal,
				{ method: "GET", url: `${origin}/another/user` },
				{ vault_id: vaultId, credential_id: other.body.id },
			)
			expect(refused.run.status).toBe("failed")
			expect(seen.filter(({ url }) => url === elsewhere)).toMatchObject([
				{ authorization: null, form: { client_secret: "another-secret" } },
			])
		} finally {
			const text = await stack.stop()
			expect(text).not.toContain(CLIENT.clientSecret)
			expect(text).not.toContain(NEXT_SECRET)
		}
	},
)
