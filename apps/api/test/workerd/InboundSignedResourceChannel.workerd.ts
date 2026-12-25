import { serve } from "@emulators/core"
import linq from "@checkfu/integrations/services/linq"
import { signStandardWebhook } from "@checkfu/integrations/webhooks"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

it(
	"routes a signed resource message to its checked private chat and replies once",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const [example] = linq.reference.surfaces.events.examples
		const payload = JSON.parse(example.body) as {
			readonly event_id: string
			readonly created_at: string
			readonly data: { readonly chat: { readonly id: string; readonly is_group: boolean } }
		}
		const space = payload.data.chat.id
		const origin = "https://api.linqapp.com"
		const chatPath = `/api/partner/v3/chats/${space}`
		const token = "fixture-resource-channel-token"
		const requests: Array<string> = []
		const replies: Array<unknown> = []
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const url = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (url?.origin !== origin || request.headers.get("authorization") !== `Bearer ${token}`) {
					return new Response(null, { status: 403 })
				}
				requests.push(`${request.method} ${url.pathname}`)
				if (request.method === "GET" && url.pathname === chatPath) {
					return Response.json({ id: space, is_group: false })
				}
				if (request.method === "POST" && url.pathname === `${chatPath}/messages`) {
					replies.push(await request.json())
					return Response.json({ chat_id: space, message: { id: "fixture-reply" } })
				}
				return new Response(null, { status: 404 })
			},
		})
		if (!gateway.listening) {
			await once(gateway, "listening")
		}
		const address = gateway.address()
		if (address === null || typeof address === "string") {
			throw new Error("The resource channel fixture did not bind a port.")
		}
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Private reply",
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
			const base = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => base,
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Resource channel agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Resource channel environment" }),
				api.createResource("/v1/vaults", { display_name: "Resource channel vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token,
					scope: { match: "prefix", targets: [`${origin}${chatPath}`] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const binding = await api.createResource<{ id: string; path: string }>(
				"/v1/inbound_channels",
				{
					type: linq.id,
					identity_id: space,
					agent_id: agent.id,
					environment_id: environment.id,
					signing_secret: example.secret,
					credential: { vault_id: vault.id, credential_id: credential.id },
				},
			)
			const post = async (event: typeof payload, valid = true) => {
				const body = JSON.stringify({ ...event, created_at: new Date().toISOString() })
				const timestampSeconds = Math.floor(Date.now() / 1000)
				const signature = valid
					? await signStandardWebhook({
							id: event.event_id,
							timestampSeconds,
							payload: body,
							secrets: example.secret,
						})
					: "v1,invalid"
				return fetch(base + binding.path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"webhook-id": event.event_id,
						"webhook-timestamp": String(timestampSeconds),
						"webhook-signature": signature,
					},
					body,
					signal,
				})
			}
			expect(requests).toEqual([`GET ${chatPath}`])
			for (const chat of [
				{ id: "550e8400-e29b-41d4-a716-446655440000", is_group: false },
				{ id: space, is_group: true },
			]) {
				expect(await (await post({ ...payload, data: { ...payload.data, chat } })).json()).toEqual({
					status: "ignored",
				})
			}
			expect((await post(payload, false)).status).toBe(401)
			expect(await (await post(payload)).json()).toEqual({ status: "accepted" })
			expect(
				await (await post({ ...payload, event_id: "d11a1fb4-9512-4bc0-8a53-da8313fcb07b" })).json(),
			).toEqual({ status: "accepted" })
			await expect
				.poll(() => replies, { timeout: 45_000 })
				.toEqual([{ message: { parts: [{ type: "text", value: "Private reply" }] } }])
			expect(model.requests.map((request) => request.lastUserText)).toEqual(["Fixture text"])
			expect(requests).toEqual([`GET ${chatPath}`, `GET ${chatPath}`, `POST ${chatPath}/messages`])
			expect(
				(await api.apiFetch(`/v1/inbound_channels/${binding.id}`, { method: "DELETE", signal }))
					.status,
			).toBe(200)
			expect((await post(payload)).status).toBe(404)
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
