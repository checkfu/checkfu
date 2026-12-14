import { serve } from "@emulators/core"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

it(
	"gives each private conversation of a bot its own Session and reply, splits a long reply, shows typing, and admits only listed senders",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		// Telegram documents the bot check and the reply as methods under the same bot token.
		// https://core.telegram.org/bots/api
		const origin = "https://api.telegram.org"
		const bot = 123_456
		const chat = 654_321
		const token = `${bot}:fixture-bot-token`
		const botPrefix = `/bot${token}`
		const callbackSecret = "fixture-private-workerd-callback"
		const calls: Array<URL> = []
		const replies: Array<Record<string, string>> = []
		const typing: Array<Record<string, string>> = []
		const paragraphs = ["a".repeat(3000), "b".repeat(3000)] as const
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
				if (request.method === "POST" && url.pathname === botPrefix + "/sendMessage") {
					replies.push(Object.fromEntries(new URLSearchParams(await request.text())))
					return Response.json({ ok: true, result: { message_id: 100 } })
				}
				if (request.method === "POST" && url.pathname === botPrefix + "/sendChatAction") {
					typing.push(Object.fromEntries(new URLSearchParams(await request.text())))
					return Response.json({ ok: true, result: true })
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
		const model = await startFakeOpenAIResponsesServer(async (request) => {
			if (!request.lastUserText.startsWith("Long")) {
				return { kind: "reply", text: `Reply to ${request.lastUserText}` }
			}
			await delay(4000)
			return { kind: "reply", text: paragraphs.join("\n\n") }
		})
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
			const input = {
				type: "telegram",
				identity_id: String(bot),
				agent_id: agent.id,
				environment_id: environment.id,
				signing_secret: callbackSecret,
				credential: { vault_id: vault.id, credential_id: credential.id },
			}
			expect(
				(
					await api.apiJson("/v1/inbound_channels", {
						method: "POST",
						body: { ...input, space: String(chat) },
						signal,
					})
				).status,
			).toBe(400)
			type Binding = { id: string; path: string }
			const binding = await api.createResource<Binding>("/v1/inbound_channels", input)
			const guarded = await api.createResource<Binding>("/v1/inbound_channels", {
				...input,
				senders: { type: "listed", ids: [String(chat)] },
			})
			const other = chat + 1
			const long = chat + 2
			const post = (chatId: number, path = binding.path, text = `Message from ${chatId}`) =>
				fetch(baseUrl + path, {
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
							text,
						},
					}),
					signal,
				})
			expect(await (await post(other, guarded.path)).json()).toEqual({ status: "ignored" })
			expect(await (await post(chat)).json()).toEqual({ status: "accepted" })
			expect(await (await post(chat)).json()).toEqual({ status: "accepted" })
			expect(await (await post(other)).json()).toEqual({ status: "accepted" })
			expect(await (await post(long, binding.path, "Long answer please")).json()).toEqual({
				status: "accepted",
			})
			await expect
				.poll(
					() =>
						replies.toSorted((left, right) =>
							(left["chat_id"] ?? "").localeCompare(right["chat_id"] ?? ""),
						),
					{
						timeout: 45_000,
					},
				)
				.toEqual([
					{ chat_id: String(chat), text: `Reply to Message from ${chat}` },
					{ chat_id: String(other), text: `Reply to Message from ${other}` },
					{ chat_id: String(long), text: `${paragraphs[0]}\n\n` },
					{ chat_id: String(long), text: paragraphs[1] },
				])
			expect(typing).toContainEqual({ chat_id: String(long), action: "typing" })
			const conversations = await api.apiJson<{
				readonly data: ReadonlyArray<{ readonly session_id: string }>
			}>(`/v1/inbound_channels/${binding.id}/conversations`, { signal })
			expect(new Set(conversations.body.data.map(({ session_id }) => session_id)).size).toBe(3)
			expect(model.requests.map((request) => request.userTexts)).toHaveLength(3)
			expect(
				calls.flatMap(({ pathname }) =>
					pathname === botPrefix + "/sendChatAction" ? [] : [pathname],
				),
			).toEqual([
				botPrefix + "/getMe",
				botPrefix + "/getMe",
				botPrefix + "/sendMessage",
				botPrefix + "/sendMessage",
				botPrefix + "/sendMessage",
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
