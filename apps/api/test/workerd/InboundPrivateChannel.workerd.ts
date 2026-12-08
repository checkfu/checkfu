import { serve } from "@emulators/core"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

it(
	"admits a private conversation and sends its reply with a scoped path credential",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		// Telegram documents both checks and the reply as methods under the same bot token.
		// https://core.telegram.org/bots/api
		const origin = "https://api.telegram.org"
		const bot = 123_456
		const chat = 654_321
		const token = `${bot}:fixture-bot-token`
		const botPrefix = `/bot${token}`
		const callbackSecret = "fixture-private-workerd-callback"
		const calls: Array<URL> = []
		const replies: Array<Record<string, string>> = []
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const url = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (url?.origin !== origin || request.headers.has("authorization")) {
					return new Response(null, { status: 403 })
				}
				calls.push(url)
				if (request.method === "GET" && url.pathname === botPrefix + "/getMe") {
					return Response.json({ ok: true, result: { id: bot, is_bot: true } })
				}
				if (request.method === "GET" && url.pathname === botPrefix + "/getChat") {
					return url.searchParams.get("chat_id") === String(chat)
						? Response.json({ ok: true, result: { id: chat, type: "private" } })
						: new Response(null, { status: 404 })
				}
				if (request.method === "POST" && url.pathname === botPrefix + "/sendMessage") {
					replies.push(Object.fromEntries(new URLSearchParams(await request.text())))
					return Response.json({ ok: true, result: { message_id: 100 } })
				}
				return new Response(null, { status: 404 })
			},
		})
		if (!gateway.listening) {
			await once(gateway, "listening")
		}
		const address = gateway.address()
		if (address === null || typeof address === "string") {
			throw new Error("The private conversation fixture did not bind a port.")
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
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Private channel agent", model: "gpt-4o-mini" }),
				api.createResource("/v1/environments", { name: "Private channel environment" }),
				api.createResource("/v1/vaults", { display_name: "Private channel vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token,
					scope: { match: "prefix", targets: [origin] },
					send: { type: "path_prefix", prefix: "/bot{token}" },
				},
			})
			const binding = await api.createResource<{ id: string; path: string }>(
				"/v1/inbound_channels",
				{
					type: "telegram",
					identity_id: String(bot),
					space: String(chat),
					agent_id: agent.id,
					environment_id: environment.id,
					signing_secret: callbackSecret,
					credential: { vault_id: vault.id, credential_id: credential.id },
				},
			)
			const post = (chatId: number) =>
				fetch(baseUrl + binding.path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-telegram-bot-api-secret-token": callbackSecret,
					},
					body: JSON.stringify({
						update_id: 1,
						message: {
							message_id: 1,
							chat: { id: chatId, type: "private" },
							from: { id: chatId },
							text: "Native private conversation message",
						},
					}),
					signal,
				})
			expect(await (await post(chat + 1)).json()).toEqual({ status: "ignored" })
			expect(await (await post(chat)).json()).toEqual({ status: "accepted" })
			expect(await (await post(chat)).json()).toEqual({ status: "accepted" })
			await model.waitForRequest(
				(request) => request.lastUserText === "Native private conversation message",
				45_000,
			)
			await expect
				.poll(() => replies, { timeout: 45_000 })
				.toEqual([{ chat_id: String(chat), text: "Private reply" }])
			expect(calls.map((url) => url.pathname)).toEqual([
				botPrefix + "/getMe",
				botPrefix + "/getChat",
				botPrefix + "/sendMessage",
			])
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
