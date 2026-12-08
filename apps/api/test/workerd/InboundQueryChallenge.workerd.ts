import { serve } from "@emulators/core"
import messenger from "@checkfu/integrations/services/facebook-messenger"
import { createHmac } from "node:crypto"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

const signDelivery = (body: string, secret: string) =>
	`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`

it(
	"checks a catalog callback token independently of signed message delivery",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		// https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks
		// https://developers.facebook.com/documentation/business-messaging/messenger-platform/identity/user-profile
		const origin = "https://graph.facebook.com"
		const [example] = messenger.reference.surfaces.events.examples
		const [event] = example.expected.events
		const page = event.account
		const user = "12446668880"
		const vaultToken = "fixture-messenger-page-access"
		const verificationToken = "fixture-messenger-verification-token"
		const requests: Array<string> = []
		const replies: Array<{
			readonly recipient: { readonly id: string }
			readonly messaging_type: string
			readonly message: { readonly text: string }
		}> = []
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const url = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (
					url?.origin !== origin ||
					request.headers.get("authorization") !== `Bearer ${vaultToken}`
				) {
					return new Response(null, { status: 403 })
				}
				requests.push(`${request.method} ${url.pathname}${url.search}`)
				if (request.method === "GET" && url.pathname === "/v27.0/me") {
					return Response.json({ id: page, name: "Fixture page" })
				}
				if (request.method === "GET" && url.pathname === `/v27.0/${user}`) {
					return Response.json({ id: user })
				}
				if (request.method === "POST" && url.pathname === "/v27.0/me/messages") {
					replies.push((await request.json()) as (typeof replies)[number])
					return Response.json({ recipient_id: user, message_id: "m_fixture_reply" })
				}
				return new Response(null, { status: 404 })
			},
		})
		if (!gateway.listening) {
			await once(gateway, "listening")
		}
		const address = gateway.address()
		if (address === null || typeof address === "string") {
			throw new Error("The channel test gateway did not bind a port.")
		}
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Scoped reply",
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: origin,
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/CatalogPollingFixture.stack.ts",
					stack: "CatalogPollingFixture",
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
				api.createResource("/v1/agents", { name: "Query challenge agent", model: "gpt-4o-mini" }),
				api.createResource("/v1/environments", { name: "Query challenge environment" }),
				api.createResource("/v1/vaults", { display_name: "Query challenge vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: vaultToken,
					scope: { match: "prefix", targets: [`${origin}/v27.0/`] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const input = {
				type: messenger.id,
				identity_id: page,
				space: user,
				agent_id: agent.id,
				environment_id: environment.id,
				signing_secret: example.secret,
				credential: { vault_id: vault.id, credential_id: credential.id },
			}
			const create = (payload: typeof input & { verification_token?: string }) =>
				api.apiFetch("/v1/inbound_channels", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: payload,
					signal,
				})
			const binding = await api.createResource<{ id: string; path: string }>(
				"/v1/inbound_channels",
				{
					...input,
					verification_token: verificationToken,
				},
			)
			const verify = (token: string, repeat = false) => {
				const url = new URL(binding.path, baseUrl)
				url.searchParams.set("hub.mode", "subscribe")
				url.searchParams.set("hub.challenge", "1158201444")
				url.searchParams.set("hub.verify_token", token)
				if (repeat) {
					url.searchParams.append("hub.verify_token", token)
				}
				return fetch(url, { signal })
			}
			const accepted = await verify(verificationToken)
			expect(accepted.status).toBe(200)
			expect(accepted.headers.get("content-type")).toContain("text/plain")
			expect(accepted.headers.get("cache-control")).toContain("no-store")
			expect(await accepted.text()).toBe("1158201444")
			expect((await verify(example.secret)).status).toBe(404)
			expect((await verify(verificationToken, true)).status).toBe(404)
			for (const invalid of [input, { ...input, verification_token: example.secret }]) {
				const response = await create(invalid)
				expect(response.status).toBe(400)
				expect(await response.json()).toMatchObject({
					error: {
						message:
							"Provide a separate verification token for a channel that uses query verification.",
					},
				})
			}

			const details = await api.apiFetch(`/v1/inbound_channels/${binding.id}`)
			expect(details.ok).toBe(true)
			for (const value of [JSON.stringify(binding), await details.text()]) {
				expect(value).not.toContain(verificationToken)
				expect(value).not.toContain(example.secret)
				expect(value).not.toContain(vaultToken)
			}
			expect(model.requests).toHaveLength(0)

			const deliver = (body: string, signature: string) =>
				fetch(baseUrl + binding.path, {
					method: "POST",
					headers: { "content-type": "application/json", "x-hub-signature-256": signature },
					body,
					signal,
				})
			expect(
				(await deliver(example.body, signDelivery(example.body, verificationToken))).status,
			).toBe(401)
			const foreign = example.body.replaceAll(page, "14446668889")
			expect(await (await deliver(foreign, signDelivery(foreign, example.secret))).json()).toEqual({
				status: "ignored",
			})
			const signature = example.headers["X-Hub-Signature-256"]
			expect(await (await deliver(example.body, signature)).json()).toEqual({ status: "accepted" })
			expect(await (await deliver(example.body, signature)).json()).toEqual({ status: "accepted" })
			await expect
				.poll(() => replies, { timeout: 45_000 })
				.toEqual([
					{
						recipient: { id: user },
						messaging_type: "RESPONSE",
						message: { text: "Scoped reply" },
					},
				])
			expect(model.requests.map((request) => request.lastUserText)).toEqual([
				"Hello from the fixture",
			])
			expect(requests).toEqual([
				"GET /v27.0/me?fields=id%2Cname",
				`GET /v27.0/${user}?fields=id`,
				"POST /v27.0/me/messages",
			])
			expect(
				(await api.apiFetch(`/v1/inbound_channels/${binding.id}`, { method: "DELETE", signal }))
					.status,
			).toBe(200)
			expect((await verify(verificationToken)).status).toBe(404)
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
