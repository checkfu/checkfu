import { serve } from "@emulators/core"
import line from "@checkfu/integrations/services/line"
import { createHmac } from "node:crypto"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

const messageEvent = (userId: string, id: string, text: string) => ({
	type: "message",
	mode: "active",
	webhookEventId: id,
	source: { type: "user", userId },
	message: { type: "text", id, text },
})

it(
	"routes a signed message batch to one checked private conversation",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		// https://developers.line.biz/en/reference/messaging-api/#get-bot-info
		// https://developers.line.biz/en/reference/messaging-api/#get-profile
		const origin = "https://api.line.me"
		const [example] = line.reference.surfaces.events.examples
		const bot = example.expected.account
		const user = "U680c2d9b7a7b4796a40c333d325bd9c3"
		const foreign = "U080c2d9b7a7b4796a40c333d325bd9c3"
		const token = "fixture-line-reply-token"
		const paths: Array<string> = []
		const replies: Array<{
			readonly to: string
			readonly messages: ReadonlyArray<{ readonly type: string; readonly text: string }>
		}> = []
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const url = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (url?.origin !== origin || request.headers.get("authorization") !== `Bearer ${token}`) {
					return new Response(null, { status: 403 })
				}
				paths.push(url.pathname)
				if (request.method === "GET" && url.pathname === "/v2/bot/info") {
					return Response.json({ userId: bot })
				}
				if (request.method === "GET" && url.pathname === `/v2/bot/profile/${user}`) {
					return Response.json({ userId: user })
				}
				if (request.method === "POST" && url.pathname === "/v2/bot/message/push") {
					replies.push((await request.json()) as (typeof replies)[number])
					return Response.json({ sentMessages: [{ id: "fixture-response" }] })
				}
				return new Response(null, { status: 404 })
			},
		})
		if (!gateway.listening) {
			await once(gateway, "listening")
		}
		const address = gateway.address()
		if (address === null || typeof address === "string") {
			throw new Error("The signed channel fixture did not bind a port.")
		}
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Batch reply",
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
				api.createResource("/v1/agents", { name: "Signed channel agent", model: "gpt-4o-mini" }),
				api.createResource("/v1/environments", { name: "Signed channel environment" }),
				api.createResource("/v1/vaults", { display_name: "Signed channel vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token,
					scope: { match: "prefix", targets: [`${origin}/v2/bot/`] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const binding = await api.createResource<{ id: string; path: string }>(
				"/v1/inbound_channels",
				{
					type: line.id,
					identity_id: bot,
					space: user,
					agent_id: agent.id,
					environment_id: environment.id,
					signing_secret: example.secret,
					credential: { vault_id: vault.id, credential_id: credential.id },
				},
			)
			const post = (
				body: string,
				signature = createHmac("sha256", example.secret).update(body).digest("base64"),
			) =>
				fetch(baseUrl + binding.path, {
					method: "POST",
					headers: { "content-type": "application/json", "x-line-signature": signature },
					body,
					signal,
				})
			const first = messageEvent(user, "01HATT9P832TB1DEF1X5C3EVY7", "First signed message")
			const second = messageEvent(user, "01HATT9P832TB1DEF1X5C3EVY8", "Second signed message")
			const outside = messageEvent(foreign, "01HATT9P832TB1DEF1X5C3EVY9", "Foreign signed message")
			const batch = JSON.stringify({ destination: bot, events: [first, outside, second] })
			expect(
				await (await post(JSON.stringify({ destination: foreign, events: [first] }))).json(),
			).toEqual({ status: "ignored" })
			expect((await post(batch, "invalid-signature")).status).toBe(401)
			expect(await (await post(batch)).json()).toEqual({ status: "accepted" })
			expect(await (await post(batch)).json()).toEqual({ status: "accepted" })
			expect(await (await post(example.body, example.headers["x-line-signature"])).json()).toEqual({
				status: "ignored",
			})
			// The second message reaches the session while the first is being answered. Sent before the model is
			// called, it joins that turn and one reply answers both; sent after, it gets a turn and a reply of its own.
			await expect
				.poll(() => model.requests.at(-1)?.userTexts, { timeout: 45_000 })
				.toEqual([first.message.text, second.message.text])
			const turns = model.requests.length
			expect([1, 2]).toContain(turns)
			await expect
				.poll(() => replies, { timeout: 45_000 })
				.toEqual(
					Array.from({ length: turns }, () => ({
						to: user,
						messages: [{ type: "text", text: "Batch reply" }],
					})),
				)
			expect(model.requests).toHaveLength(turns)
			expect(paths).toEqual([
				"/v2/bot/info",
				`/v2/bot/profile/${user}`,
				...Array.from({ length: turns }, () => "/v2/bot/message/push"),
			])
			expect(
				(await api.apiFetch(`/v1/inbound_channels/${binding.id}`, { method: "DELETE", signal }))
					.status,
			).toBe(200)
			expect((await post(batch)).status).toBe(404)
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
