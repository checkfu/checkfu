import { serve } from "@emulators/core"
import { setupSteps } from "@checkfu/integrations/webhooks"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

interface BotRequest {
	readonly chat_id?: string | number
	readonly message_id?: string | number
	readonly text?: string
	readonly reply_markup?: {
		readonly inline_keyboard: ReadonlyArray<ReadonlyArray<{ readonly callback_data: string }>>
	}
}

// Telegram takes a method's parameters as a form or as JSON.
const readBotRequest = async (request: Request): Promise<BotRequest> =>
	request.headers.get("content-type")?.startsWith("application/json") === true
		? ((await request.json()) as BotRequest)
		: (Object.fromEntries(new URLSearchParams(await request.text())) as BotRequest)

it(
	"gives each private conversation of a bot its own Session and reply, shows typing while a turn runs, answers a refusal, takes an approval from a button, and admits only listed senders",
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
		const buttons: Array<{ readonly chat_id: string; readonly ids: ReadonlyArray<string> }> = []
		const edits: Array<Record<string, string>> = []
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
					const { chat_id, text, reply_markup } = await readBotRequest(request)
					replies.push({ chat_id: String(chat_id), text: String(text) })
					const keyboard = reply_markup?.inline_keyboard
					if (keyboard !== undefined) {
						buttons.push({
							chat_id: String(chat_id),
							ids: keyboard.flat().map(({ callback_data }) => callback_data),
						})
					}
					return Response.json({ ok: true, result: { message_id: 100 } })
				}
				if (request.method === "POST" && url.pathname === botPrefix + "/editMessageText") {
					const { chat_id, message_id, text } = await readBotRequest(request)
					edits.push({
						chat_id: String(chat_id),
						message_id: String(message_id),
						text: String(text),
					})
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
			if (request.lastUserText.startsWith("Refuse")) {
				return { kind: "reply", text: "No", refusal: true }
			}
			if (request.lastUserText.startsWith("Report")) {
				return request.toolOutputs.length === 0
					? {
							kind: "tool_call",
							name: "send_channel_message",
							arguments: { text: "Approved report" },
						}
					: { kind: "reply", text: "Reported" }
			}
			if (request.lastUserText.startsWith("Slow")) {
				await delay(4000)
			}
			return { kind: "reply", text: `Reply to ${request.lastUserText}` }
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
				api.createResource("/v1/agents", { name: "Private channel agent", model: TEST_MODEL }),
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
			const slow = chat + 2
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
			expect(await (await post(slow, binding.path, "Slow question")).json()).toEqual({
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
					{ chat_id: String(slow), text: "Reply to Slow question" },
				])
			expect(typing).toContainEqual({ chat_id: String(slow), action: "typing" })
			const conversations = await api.apiJson<{
				readonly data: ReadonlyArray<{ readonly session_id: string }>
			}>(`/v1/inbound_channels/${binding.id}/conversations`, { signal })
			expect(new Set(conversations.body.data.map(({ session_id }) => session_id)).size).toBe(3)
			expect(model.requests.map((request) => request.userTexts)).toHaveLength(3)

			const sentTo = (chatId: number) =>
				replies.flatMap((reply) => (reply["chat_id"] === String(chatId) ? [reply["text"]] : []))
			const refused = chat + 3
			expect(await (await post(refused, binding.path, "Refuse this")).json()).toEqual({
				status: "accepted",
			})
			await expect
				.poll(() => sentTo(refused), { timeout: 45_000 })
				.toEqual(["I can't help with that request."])

			const asking = chat + 4
			expect(await (await post(asking, binding.path, "Report this")).json()).toEqual({
				status: "accepted",
			})
			const notice: unknown = expect.stringMatching(
				/^I need approval to use send_channel_message before I can continue\. Answer by \d{1,2} [A-Z][a-z]+, \d\d:\d\d UTC\. A message to me here, even "yes", cancels this request\.\nSend to this conversation: Approved report$/u,
			)
			await expect.poll(() => sentTo(asking), { timeout: 45_000 }).toEqual([notice])
			const [approve] = buttons.find(({ chat_id }) => chat_id === String(asking))?.ids ?? []
			// https://core.telegram.org/bots/api#callbackquery
			const pressed = await fetch(baseUrl + binding.path, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-telegram-bot-api-secret-token": callbackSecret,
				},
				body: JSON.stringify({
					update_id: 2,
					callback_query: {
						id: "fixture-press",
						from: { id: asking },
						message: { message_id: 100, chat: { id: asking, type: "private" } },
						data: approve,
					},
				}),
				signal,
			})
			expect(await pressed.json()).toEqual({
				method: "answerCallbackQuery",
				callback_query_id: "fixture-press",
			})
			await expect
				.poll(() => sentTo(asking), { timeout: 45_000 })
				.toEqual([notice, "Approved report", "Reported"])
			expect(edits).toEqual([
				{
					chat_id: String(asking),
					message_id: "100",
					text: "Request to use send_channel_message\n\nApproved.",
				},
			])
			expect(
				calls.flatMap(({ pathname }) =>
					pathname === botPrefix + "/sendChatAction" || pathname === botPrefix + "/editMessageText"
						? []
						: [pathname],
				),
			).toEqual([
				botPrefix + "/getMe",
				botPrefix + "/getMe",
				...replies.map(() => botPrefix + "/sendMessage"),
			])
			expect(replies).toHaveLength(7)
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

it(
	"registers a Telegram bot's webhook with a secret it makes, admits the deliveries Telegram signs with it, and removes the webhook on revoke",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		// https://core.telegram.org/bots/api#setwebhook
		const origin = "https://api.telegram.org"
		const bot = 223_456
		const chat = 754_321
		const token = `${bot}:fixture-registered-bot-token`
		const botPrefix = `/bot${token}`
		const hooks: Array<{
			readonly url?: string
			readonly allowed_updates?: ReadonlyArray<string>
			readonly secret_token?: string
		}> = []
		const removed: Array<string> = []
		const replies: Array<Record<string, string>> = []
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const url = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (url?.origin !== origin || request.headers.has("authorization")) {
					return new Response(null, { status: 403 })
				}
				if (request.method === "GET" && url.pathname === botPrefix + "/getMe") {
					return Response.json({ ok: true, result: { id: bot, is_bot: true } })
				}
				if (request.method === "POST" && url.pathname === botPrefix + "/setWebhook") {
					hooks.push((await request.json()) as (typeof hooks)[number])
					return Response.json({ ok: true, result: true })
				}
				if (request.method === "POST" && url.pathname === botPrefix + "/deleteWebhook") {
					removed.push(url.pathname)
					return Response.json({ ok: true, result: true })
				}
				if (request.method === "POST" && url.pathname === botPrefix + "/sendMessage") {
					replies.push(Object.fromEntries(new URLSearchParams(await request.text())))
					return Response.json({ ok: true, result: { message_id: 100 } })
				}
				if (request.method === "POST" && url.pathname === botPrefix + "/sendChatAction") {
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
			throw new Error("The Telegram registration fixture did not bind a port.")
		}
		const model = await startFakeOpenAIResponsesServer(async (request) => ({
			kind: "reply",
			text: `Reply to ${request.lastUserText}`,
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
				api.createResource("/v1/agents", { name: "Telegram agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Telegram environment" }),
				api.createResource("/v1/vaults", { display_name: "Telegram vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token,
					scope: { match: "prefix", targets: [origin] },
					send: { type: "path_prefix", prefix: "/bot{token}" },
				},
			})
			const binding = await api.createResource<{
				id: string
				path: string
				identity_id: string
				receiver_url: string
				registration: { status: string }
			}>("/v1/inbound_channels", {
				type: "telegram",
				agent_id: agent.id,
				environment_id: environment.id,
				credential: { vault_id: vault.id, credential_id: credential.id },
			})
			expect(binding).toMatchObject({
				identity_id: String(bot),
				receiver_url: `https://inbound-registration.example.com${binding.path}`,
				registration: { status: "registered" },
				setup: {
					steps: setupSteps("telegram", { url: binding.receiver_url, registered: true }),
					values: {},
				},
			})
			expect(hooks).toHaveLength(1)
			const [hook] = hooks
			expect(hook).toMatchObject({ url: binding.receiver_url, allowed_updates: ["message"] })
			const secret = hook?.secret_token
			if (typeof secret !== "string") {
				throw new Error("The webhook was registered without a secret.")
			}
			expect(JSON.stringify(binding)).not.toContain(secret)
			const post = (header: string) =>
				fetch(baseUrl + binding.path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-telegram-bot-api-secret-token": header,
					},
					body: JSON.stringify({
						update_id: 1,
						message: {
							message_id: 1,
							chat: { id: chat, type: "private" },
							from: { id: chat },
							text: "Hello registered bot",
						},
					}),
					signal,
				})
			expect((await post("not-the-registered-secret")).status).toBe(401)
			expect(await (await post(secret)).json()).toEqual({ status: "accepted" })
			await expect
				.poll(() => replies, { timeout: 45_000 })
				.toEqual([{ chat_id: String(chat), text: "Reply to Hello registered bot" }])
			expect(
				(await api.apiJson(`/v1/inbound_channels/${binding.id}`, { method: "DELETE", signal }))
					.status,
			).toBe(200)
			expect(removed).toEqual([botPrefix + "/deleteWebhook"])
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
