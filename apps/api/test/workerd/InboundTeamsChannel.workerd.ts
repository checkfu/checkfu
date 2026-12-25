import { serve } from "@emulators/core"
import teams from "@checkfu/integrations/services/microsoft-teams"
import {
	channelSigningKeys,
	fakeService,
	signedChannelDelivery,
} from "@checkfu/integrations/testing"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

it(
	"admits a token-proven Teams message, refuses redirected keys and replies with a minted bearer",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const appId = "8e0b8d4a-1111-4222-8333-444455556666"
		const password = "fixture-teams-bot-password"
		const tenant = "2432b57b-0abd-43db-aa7b-16eadd115d34"
		const tokenOrigin = "https://login.microsoftonline.com"
		const tokenUrl = `${tokenOrigin}/${tenant}/oauth2/v2.0/token`
		const keysUrl = "https://login.botframework.com/v1/.well-known/keys"
		const serviceUrl = "https://smba.trafficmanager.net/amer"
		const conversation = "a:1workerd-personal-conversation"
		const minted = "minted-workerd-bearer"
		const keys = await channelSigningKeys("microsoft-teams")
		if (keys === null) {
			throw new Error("Microsoft Teams has no token proof.")
		}
		const service = fakeService(teams, { credentials: { bot: { access_token: minted } } })
		const grants: Array<string> = []
		let keyFetches = 0
		let followed = 0
		let redirectKeys = true
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (new URL(request.url).pathname === "/followed") {
					followed += 1
					return Response.json({ keys: keys.keySet.keys })
				}
				const upstream = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (upstream?.href === keysUrl) {
					keyFetches += 1
					return redirectKeys
						? new Response(null, {
								status: 302,
								headers: { location: new URL("/followed", request.url).href },
							})
						: Response.json({ keys: keys.keySet.keys })
				}
				if (upstream?.href === tokenUrl && request.method === "POST") {
					expect(request.headers.get("authorization")).toBe(`Basic ${btoa(`${appId}:${password}`)}`)
					grants.push(await request.text())
					return Response.json({ token_type: "Bearer", expires_in: 3600, access_token: minted })
				}
				if (upstream === null) {
					return new Response(null, { status: 404 })
				}
				const headers = new Headers(request.headers)
				headers.delete("x-fixture-provider-url")
				return service(
					new Request(upstream, { method: request.method, headers, body: await request.text() }),
				)
			},
		})
		if (!gateway.listening) {
			await once(gateway, "listening")
		}
		const address = gateway.address()
		if (address === null || typeof address === "string") {
			throw new Error("The Teams fixture did not bind a port.")
		}
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Teams reply",
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: tokenOrigin,
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/InboundRegistrationFixture.stack.ts",
					stack: "InboundRegistrationFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Teams agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Teams environment" }),
				api.createResource("/v1/vaults", { display_name: "Teams vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: password,
					scope: { match: "prefix", targets: [tokenUrl] },
					send: { type: "basic", username: appId, password: "{token}" },
				},
			})
			const binding = await api.createResource<{ id: string; path: string; bot_user_id: string }>(
				"/v1/inbound_channels",
				{
					type: "microsoft-teams",
					space: tenant,
					settings: { tenant },
					agent_id: agent.id,
					environment_id: environment.id,
					credential: { vault_id: vault.id, credential_id: credential.id },
				},
			)
			expect(binding.bot_user_id).toBe(appId)
			expect(grants).toHaveLength(1)
			const deliver = async (
				text: string,
				{
					audience = appId,
					address,
				}: { readonly audience?: string; readonly address?: string } = {},
			) => {
				const signed = await signedChannelDelivery(
					"microsoft-teams",
					{ text, id: text, space: conversation, route: tenant, base: serviceUrl },
					"",
					{ jwt: { keys, audience } },
				)
				if (!signed.ok) {
					throw new Error(signed.reason)
				}
				const signedBody = await signed.request.text()
				const body =
					address === undefined
						? signedBody
						: signedBody.replace(`"serviceUrl":"${serviceUrl}"`, `"serviceUrl":"${address}"`)
				expect(body === signedBody).toBe(address === undefined)
				return fetch(baseUrl + binding.path, {
					method: "POST",
					headers: Object.fromEntries(signed.request.headers),
					body,
					signal,
				})
			}
			expect((await deliver("Redirected keys")).status).toBe(503)
			expect(keyFetches).toBe(1)
			expect(followed).toBe(0)
			redirectKeys = false
			expect(await (await deliver("Hello Teams")).json()).toEqual({ status: "accepted" })
			expect(keyFetches).toBe(2)
			const otherBot = "0f0f0f0f-1111-4222-8333-444455556666"
			expect((await deliver("Another bot", { audience: otherBot })).status).toBe(401)
			const otherAddress = "https://smba.infra.gcc.teams.microsoft.com/amer/"
			expect((await deliver("Another address", { address: otherAddress })).status).toBe(401)
			await model.waitForRequest((request) => request.lastUserText === "Hello Teams", 45_000)
			await expect.poll(() => service.calls.length, { timeout: 45_000 }).toBe(1)
			expect(service.calls[0]).toMatchObject({
				kind: "reply",
				url: `${serviceUrl}/v3/conversations/${encodeURIComponent(conversation)}/activities`,
				body: { type: "message", text: "Teams reply" },
			})
			expect(grants).toHaveLength(1)
		} finally {
			await worker?.stop()
			await model.close()
			await new Promise<void>((resolve) => {
				gateway.close(() => resolve())
				gateway.closeAllConnections()
			})
		}
	},
)
