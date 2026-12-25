import { serve } from "@emulators/core"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

interface SubscriptionBody {
	readonly resource: string
	readonly changeType: string
	readonly notificationUrl: string
	readonly lifecycleNotificationUrl: string
	readonly expirationDateTime: string
	readonly clientState: string
}

const tenant = "2432b57b-0abd-43db-aa7b-16eadd115d34"
const team = "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b"
const channel = "19:workerd-fixture@thread.tacv2"
const actor = "8c0a1a67-50ce-4114-bb6c-da9c5dbcf6ca"
const message = "1765285500000"
const subscription = "9f9d1ed0-c9cc-42e7-8d80-a7fc4b0cda3c"

it(
	"recovers an ambiguous resource subscription after a Worker crash and delivers once",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS * 2 + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const provider = "https://graph.microsoft.com"
		const subscriptionPath = "/v1.0/subscriptions"
		const messagePath = `/v1.0/teams/${team}/channels/${encodeURIComponent(channel)}/messages/${message}`
		const credentialToken = "fixture-resource-subscription-vault-token"
		let receipt:
			| (SubscriptionBody & { readonly id: string; readonly creatorId: string })
			| undefined
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		let messageCreatedAt: string | undefined
		const calls: Array<string> = []
		const replies: Array<unknown> = []
		const post = (callback: string, body?: unknown) => {
			const url = new URL(callback)
			return fetch(`${worker?.baseUrl ?? ""}${url.pathname}${url.search}`, {
				method: "POST",
				...(body === undefined
					? {}
					: { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
				signal,
			})
		}
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const upstream = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (
					upstream?.origin !== provider ||
					request.headers.get("authorization") !== `Bearer ${credentialToken}`
				) {
					return new Response(null, { status: 403 })
				}
				const path = upstream.pathname
				calls.push(`${request.method} ${path}`)
				if (request.method === "GET" && path === "/v1.0/me") {
					return Response.json({ id: actor })
				}
				if (path === subscriptionPath && request.method === "POST") {
					const input = (await request.json()) as SubscriptionBody
					expect(input.resource).toBe(`/teams/${team}/channels/${channel}/messages`)
					for (const url of [input.notificationUrl, input.lifecycleNotificationUrl]) {
						expect(new URL(url).origin).toBe("https://inbound-registration.example.com")
						const response = await post(url + "?validationToken=fixture%20validation%2B")
						expect(response.status).toBe(200)
						expect(await response.text()).toBe("fixture validation+")
					}
					receipt = { ...input, id: subscription, creatorId: actor }
					return Response.json({}, { status: 503 })
				}
				if (path === subscriptionPath && request.method === "GET") {
					return Response.json({ value: receipt === undefined ? [] : [receipt] })
				}
				if (path === `${subscriptionPath}/${subscription}` && request.method === "DELETE") {
					receipt = undefined
					return new Response(null, { status: 204 })
				}
				if (path === messagePath && request.method === "GET" && messageCreatedAt !== undefined) {
					return Response.json({
						id: message,
						channelIdentity: { teamId: team, channelId: channel },
						messageType: "message",
						createdDateTime: messageCreatedAt,
						deletedDateTime: null,
						replyToId: null,
						from: { user: { id: "88cf3ed2-2038-4446-ac92-14a306a153bd" } },
						body: { content: "Canonical channel text", contentType: "text" },
					})
				}
				if (path === `${messagePath}/replies` && request.method === "POST") {
					replies.push(await request.json())
					return Response.json(
						{
							id: "1765285500001",
							replyToId: message,
							from: { user: { id: actor, tenantId: tenant } },
						},
						{ status: 201 },
					)
				}
				return new Response(null, { status: 404 })
			},
		})
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Native channel reply",
		}))
		try {
			if (!gateway.listening) {
				await once(gateway, "listening")
			}
			const address = gateway.address()
			if (address === null || typeof address === "string") {
				throw new Error("The resource fixture did not bind a port.")
			}
			const start = (stage?: string) =>
				startAlchemyDev(model.baseUrl, model.baseUrl, stage, {
					oauthProviderUrl: `http://127.0.0.1:${address.port}`,
					oauthProviderOrigin: provider,
					startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
					waitForApply: true,
					fixture: {
						config: "apps/api/test/workerd/InboundRegistrationFixture.stack.ts",
						stack: "InboundRegistrationFixture",
						worker: "ApiWorker",
						harness: true,
					},
					signal,
				})
			worker = await start()
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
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
					token: credentialToken,
					scope: { match: "prefix", targets: [`${provider}/v1.0`] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const binding = await api.createResource<{ id: string; resource_state: string }>(
				"/v1/inbound_channels",
				{
					type: "microsoft-teams",
					agent_id: agent.id,
					environment_id: environment.id,
					credential: { vault_id: vault.id, credential_id: credential.id },
					resource_subscription: { tenant, inputs: { team, channel } },
				},
			)
			expect(binding.resource_state).toBe("pending")
			expect(calls).toEqual(["GET /v1.0/me", `POST ${subscriptionPath}`])
			const active = receipt
			if (active === undefined) {
				throw new Error("The scripted provider did not persist the registration.")
			}
			const stage = worker.stage
			await worker.crash()
			worker = await start(stage)
			const path = `/v1/inbound_channels/${binding.id}`
			await expect
				.poll(() => api.apiJson(path), { timeout: 45_000 })
				.toMatchObject({
					status: 200,
					body: { resource_state: "registered" },
				})
			expect(calls).toEqual(["GET /v1.0/me", `POST ${subscriptionPath}`, `GET ${subscriptionPath}`])
			messageCreatedAt = new Date().toISOString()
			const row = {
				subscriptionId: subscription,
				tenantId: tenant,
				clientState: active.clientState,
				changeType: "created",
				resource: `teams('${team}')/channels('${channel}')/messages('${message}')`,
				resourceData: { id: message, content: "Untrusted callback text" },
			}
			expect(
				(await post(active.notificationUrl, { value: [{ ...row, tenantId: team }] })).status,
			).toBe(401)
			for (const _ of [0, 1]) {
				expect((await post(active.notificationUrl, { value: [row] })).status).toBe(202)
			}
			await expect
				.poll(() => calls, {
					timeout: 30_000,
					message: "The durable channel callback fetches the canonical message.",
				})
				.toContain(`GET ${messagePath}`)
			await expect
				.poll(() => model.requests.map((request) => request.lastUserText), {
					timeout: 90_000,
					message: "The canonical message starts one visible Session turn.",
				})
				.toEqual(["Canonical channel text"])
			await expect
				.poll(() => replies, {
					timeout: 45_000,
					message: "The finished turn posts one reply to the admitted root.",
				})
				.toEqual([{ body: { contentType: "text", content: "Native channel reply" } }])
			expect(calls.filter((call) => call === `GET ${messagePath}`)).toHaveLength(1)
			expect((await api.apiFetch(path, { method: "DELETE", signal })).status).toBe(200)
			expect((await post(active.notificationUrl, { value: [row] })).status).toBe(404)
			await expect.poll(() => receipt, { timeout: 15_000 }).toBeUndefined()
			expect(calls.filter((call) => call === `POST ${subscriptionPath}`)).toHaveLength(1)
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
