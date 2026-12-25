import { serve } from "@emulators/core"
import type { ChannelBridgeReply } from "@checkfu/sdk/ChannelBridge"
import {
	channelBridgeOptions,
	readChannelBridgeReply,
	signChannelBridgeMessage,
} from "@checkfu/sdk/ChannelBridge"
import { createHmac } from "node:crypto"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import dashboard from "../../../app/worker.ts"
import { dashboardSecret, fixtureApi } from "../../../app/test/helpers/DashboardSession.ts"
import { TEST_API_KEY, startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const sign = (body: string, secret: string) =>
	`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`

it(
	"binds a custom signed conversation and replies through its exact Vault credential",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const origin = "https://messages.example.test"
		const replyUrl = origin + "/v1/replies"
		const signingSecret = "fixture-custom-channel-signing-key"
		const incomingBridgeKey = "whsec_" + Buffer.alloc(32, 10).toString("base64")
		const outgoingBridgeKey = "whsec_" + Buffer.alloc(32, 20).toString("base64")
		const vaultToken = "fixture-custom-channel-reply-token"
		const identity = "owner-account"
		const space = "direct-room"
		const requests: Array<{ method: string; url: string; authorized: boolean }> = []
		const replies: Array<unknown> = []
		const replyKeys: Array<string | null> = []
		const bridgeReplies: Array<ChannelBridgeReply> = []
		const service = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const url = request.headers.get("x-fixture-provider-url") ?? ""
				const authorized = request.headers.get("authorization") === `Bearer ${vaultToken}`
				requests.push({ method: request.method, url, authorized })
				if (!authorized || request.method !== "POST" || url !== replyUrl) {
					return new Response(null, { status: 403 })
				}
				if (request.headers.has("webhook-signature")) {
					const reply = await readChannelBridgeReply(request, { secret: outgoingBridgeKey, space })
					if (reply === null) {
						return new Response(null, { status: 401 })
					}
					bridgeReplies.push(reply)
				} else {
					replyKeys.push(request.headers.get("idempotency-key"))
					replies.push(await request.json())
				}
				return Response.json({ id: "fixture-reply" })
			},
		})
		if (!service.listening) {
			await once(service, "listening")
		}
		const address = service.address()
		if (address === null || typeof address === "string") {
			throw new Error("The custom channel fixture gateway did not bind a port.")
		}
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Reply to the bound conversation",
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
				api.createResource("/v1/agents", { name: "Custom channel agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Custom channel environment" }),
				api.createResource("/v1/vaults", { display_name: "Custom channel vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: vaultToken,
					scope: { match: "exact", targets: [replyUrl] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const input = {
				type: "custom",
				identity_id: identity,
				agent_id: agent.id,
				environment_id: environment.id,
				signing_secret: signingSecret,
				credential: { vault_id: vault.id, credential_id: credential.id },
				options: {
					verifier: "hmac_header",
					algorithm: "hmac_sha256",
					encoding: "hex",
					signature_header: "X-Fixture-Channel-Signature",
					signature_prefix: "sha256=",
					kind: "direct",
					event_path: "event",
					message_event: "message",
					message_id: "id",
					account: "recipient.account",
					space: "recipient.room",
					sender: "author",
					text: "text",
					reply_url: replyUrl,
					reply_space: "room",
					reply_text: "message",
					reply_response_id: "id",
					reply_idempotency_key: "required",
				},
			}
			const refuse = (reply_url: string) =>
				api.apiFetch("/v1/inbound_channels", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: { ...input, options: { ...input.options, reply_url } },
					signal,
				})
			const outsideScope = await refuse(origin + "/outside-credential-scope")
			expect(outsideScope.status).toBe(400)
			expect(await outsideScope.json()).toMatchObject({
				error: { message: "Choose a Vault credential scoped to the custom reply URL." },
			})
			const conflictingVault = await api.createResource("/v1/vaults", {
				display_name: "Custom channel key collision",
			})
			const conflictingCredential = await api.createResource(
				`/v1/vaults/${conflictingVault.id}/credentials`,
				{
					auth: {
						type: "static_secret",
						token: vaultToken,
						scope: { match: "exact", targets: [replyUrl] },
						send: { type: "header", name: "Idempotency-Key", value: "{token}" },
					},
				},
			)
			const conflict = await api.apiFetch("/v1/inbound_channels", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: {
					...input,
					credential: { vault_id: conflictingVault.id, credential_id: conflictingCredential.id },
				},
				signal,
			})
			expect(conflict.status).toBe(400)
			expect(await conflict.json()).toMatchObject({
				error: { message: "Choose a Vault credential scoped to the custom reply URL." },
			})
			const localEndpoint = await refuse("https://localhost/v1/replies")
			expect(localEndpoint.status).toBe(400)
			expect(await localEndpoint.json()).toMatchObject({
				error: { message: "Provide a signed direct-message definition for a custom channel." },
			})
			const binding = await api.createResource<{ id: string; path: string }>(
				"/v1/inbound_channels",
				input,
			)
			expect(requests).toEqual([])
			const app = "https://dashboard.example"
			const proxy = fixtureApi(TEST_API_KEY, fetch)
			const env = {
				CHECKFU_DASHBOARD_SECRET: dashboardSecret,
				CHECKFU_PUBLIC_API_URL: baseUrl,
				OWNER_API: proxy,
				API: proxy,
				ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
			}
			const login = await dashboard.fetch(
				new Request(app + "/auth/sign-in", {
					method: "POST",
					headers: { origin: app },
					body: new URLSearchParams({ key: TEST_API_KEY }),
				}),
				env,
			)
			const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? ""
			const details = await dashboard.fetch(
				new Request(app + `/v1/inbound_channels/${binding.id}`, { headers: { cookie }, signal }),
				env,
			)
			expect(details.ok).toBe(true)
			const readback = await details.text()
			const { receiver_url } = JSON.parse(readback) as { receiver_url: string }
			expect(receiver_url).toBe(baseUrl + binding.path)
			expect(
				(await dashboard.fetch(new Request(app + binding.path, { method: "POST" }), env)).status,
			).toBe(403)
			expect(readback).not.toContain(signingSecret)
			expect(readback).not.toContain(vaultToken)

			const deliver = (id: string, account = identity, room = space, secret = signingSecret) => {
				const body = JSON.stringify({
					event: "message",
					id,
					recipient: { account, room },
					author: "fixture-author",
					text: "Custom message",
				})
				return fetch(receiver_url, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-fixture-channel-signature": sign(body, secret),
					},
					body,
					signal,
				})
			}
			expect((await deliver("bad-signature", identity, space, vaultToken)).status).toBe(401)
			expect(await (await deliver("foreign-account", "other-account")).json()).toEqual({
				status: "ignored",
			})
			expect(model.requests).toHaveLength(0)
			expect(requests).toHaveLength(0)

			expect(await (await deliver("event-one")).json()).toEqual({ status: "accepted" })
			expect(await (await deliver("event-one")).json()).toEqual({ status: "accepted" })
			await expect
				.poll(() => replies, { timeout: 45_000 })
				.toEqual([{ room: space, message: "Reply to the bound conversation" }])
			expect(model.requests.map(({ lastUserText }) => lastUserText)).toEqual(["Custom message"])
			expect(requests).toEqual([{ method: "POST", url: replyUrl, authorized: true }])
			expect(replyKeys).toEqual([expect.stringMatching(/^reply_[0-9a-f]{64}$/u)])
			expect(await (await deliver("event-one", identity, "other-room")).json()).toEqual({
				status: "accepted",
			})
			await expect
				.poll(() => replies, { timeout: 45_000 })
				.toEqual([
					{ room: space, message: "Reply to the bound conversation" },
					{ room: "other-room", message: "Reply to the bound conversation" },
				])
			expect(new Set(replyKeys).size).toBe(2)
			const conversations = await api.apiJson<{
				readonly data: ReadonlyArray<{ readonly session_id: string }>
			}>(`/v1/inbound_channels/${binding.id}/conversations`, { signal })
			expect(new Set(conversations.body.data.map(({ session_id }) => session_id)).size).toBe(2)

			const revoke = await api.apiFetch(`/v1/inbound_channels/${binding.id}`, {
				method: "DELETE",
				signal,
			})
			expect(revoke.status).toBe(200)
			expect((await deliver("revoked")).status).toBe(404)

			const bridge = await api.createResource<{ id: string; path: string }>(
				"/v1/inbound_channels",
				{
					...input,
					signing_secret: incomingBridgeKey,
					reply_signing_secret: outgoingBridgeKey,
					options: channelBridgeOptions(replyUrl),
				},
			)
			const bridged = async (secret = incomingBridgeKey) => {
				const delivery = await signChannelBridgeMessage(
					{
						id: "bridge-message",
						account: identity,
						space,
						sender: "customer",
						text: "Bridge message",
					},
					{ secret },
				)
				return fetch(baseUrl + bridge.path, { method: "POST", ...delivery, signal })
			}
			expect((await bridged(outgoingBridgeKey)).status).toBe(401)
			expect(await (await bridged()).json()).toEqual({ status: "accepted" })
			expect(await (await bridged()).json()).toEqual({ status: "accepted" })
			await expect
				.poll(() => bridgeReplies.map(({ space, text }) => ({ space, text })), { timeout: 45_000 })
				.toEqual([{ space, text: "Reply to the bound conversation" }])
			expect(bridgeReplies[0]?.id).toMatch(/^reply_[0-9a-f]{64}$/u)
			expect(model.requests.map(({ lastUserText }) => lastUserText)).toEqual([
				"Custom message",
				"Custom message",
				"Bridge message",
			])
			expect(requests).toHaveLength(3)
			expect(
				(await api.apiFetch(`/v1/inbound_channels/${bridge.id}`, { method: "DELETE", signal }))
					.status,
			).toBe(200)
			expect((await bridged()).status).toBe(404)
		} finally {
			await worker?.stop()
			await model.close()
			await new Promise<void>((resolve) => {
				service.close(() => resolve())
				service.closeAllConnections()
			})
		}
	},
)
