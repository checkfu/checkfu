import gitlab from "@checkfu/integrations/services/gitlab"
import { fakeService } from "@checkfu/integrations/testing"
import { expect, it } from "vitest"
import { connect, recorded, runCall, signIn, startConnectSignIn } from "./ConnectSignInVendor.ts"

const CLIENT = { clientId: "workerd-client", clientSecret: "client-SECRET-workerd-7c2e" }
const LIFETIME = 4
const expired = () =>
	new Promise<void>((settle) => {
		setTimeout(settle, LIFETIME * 1000 + 200)
	})

interface Shown {
	readonly id: string
	readonly custody: string
	readonly auth: {
		readonly type: string
		readonly expires_at: string | null
		readonly refresh: { readonly token_endpoint: string } | null
	}
}

it(
	"refuses API calls once the service ends a sign-in's grant and works again after a new sign-in",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ signal }) => {
		const origin = "https://gitlab.com"
		const tokenUrl = `${origin}/oauth/token`
		const userUrl = `${origin}/api/v4/user`
		const vendor = fakeService(gitlab, { credentials: {}, oauth: { app: CLIENT } })
		let revoked = false
		const { seen, issued, answer } = recorded(
			async (request) =>
				revoked &&
				request.url === tokenUrl &&
				new URLSearchParams(await request.clone().text()).get("grant_type") === "refresh_token"
					? Response.json(
							{ error: "invalid_grant", error_description: "The grant was revoked." },
							{ status: 400 },
						)
					: vendor(request),
			tokenUrl,
			LIFETIME,
		)
		const stack = await startConnectSignIn(origin, answer, signal)
		try {
			const { redirectUri, vaultId, credentialId } = await signIn(
				stack,
				vendor,
				"gitlab",
				origin,
				CLIENT,
			)
			const dead = { vault_id: vaultId, credential_id: credentialId }
			const shown = async (id: string, live = true) => {
				const read = await stack.apiJson<Shown>(`/v1/vaults/${vaultId}/credentials/${id}`)
				expect(read.status, JSON.stringify(read.body)).toBe(200)
				stack.transcript.push(JSON.stringify(read.body))
				expect(typeof read.body.auth.expires_at).toBe(live ? "string" : "object")
				return read.body
			}
			const user = { method: "GET", url: userUrl }
			expect((await runCall(stack, signal, user, dead)).run.status).toBe("succeeded")
			expect(seen.at(-1)).toEqual({
				url: userUrl,
				authorization: `Bearer ${issued[0]?.access_token}`,
				form: {},
			})
			expect(await shown(credentialId)).toMatchObject({
				custody: "held",
				auth: { type: "api_oauth", refresh: { token_endpoint: tokenUrl } },
			})

			revoked = true
			await expired()
			const sent = seen.length
			const refused = await runCall(stack, signal, user, dead)
			expect(refused.run, refused.text).toMatchObject({
				status: "failed",
				steps: [{ node: "call", exit: "error", error: { type: "http_failed" } }],
			})
			expect(seen.slice(sent)).toMatchObject([
				{
					url: tokenUrl,
					form: { grant_type: "refresh_token", refresh_token: issued[0]?.refresh_token },
				},
			])
			expect((await runCall(stack, signal, user, dead)).run.status).toBe("failed")
			expect(seen).toHaveLength(sent + 1)
			expect(await shown(credentialId, false)).toMatchObject({
				custody: "held",
				auth: { type: "api_oauth", expires_at: null, refresh: { token_endpoint: tokenUrl } },
			})

			revoked = false
			const again = await connect(stack, vendor, "gitlab", origin, vaultId, redirectUri)
			expect(again.credentials.map(({ auth }) => auth.type)).toEqual(["api_oauth", "api_oauth"])
			const fresh = again.credentials.find(({ id }) => id !== credentialId)?.id ?? ""
			expect(await shown(fresh)).toMatchObject({
				custody: "held",
				auth: { type: "api_oauth", refresh: { token_endpoint: tokenUrl } },
			})
			expect(
				(await runCall(stack, signal, user, { vault_id: vaultId, credential_id: fresh })).run
					.status,
			).toBe("succeeded")
			expect(seen.at(-1)).toEqual({
				url: userUrl,
				authorization: `Bearer ${issued[1]?.access_token}`,
				form: {},
			})
			const before = seen.length
			expect((await runCall(stack, signal, user, dead)).run.status).toBe("failed")
			expect(seen).toHaveLength(before)
		} finally {
			const text = await stack.stop()
			expect(text).not.toContain(CLIENT.clientSecret)
			expect(text).not.toMatch(/(?:access|refresh)_fixture_\d/u)
		}
	},
)
