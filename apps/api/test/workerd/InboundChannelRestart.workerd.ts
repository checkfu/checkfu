import { serve } from "@emulators/core"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

interface SentMessage {
	readonly text?: string
}

it(
	"tells the sender that a turn stopped when the Worker was killed in it, and answers a message that came during that turn once, in the turn it moved to",
	{ timeout: 2 * PI_WORKER_STARTUP_TIMEOUT_MS + 300_000 },
	async ({ signal }) => {
		// https://core.telegram.org/bots/api
		const origin = "https://api.telegram.org"
		const bot = 323_456
		const chat = 854_321
		const token = `${bot}:fixture-restart-bot-token`
		const botPrefix = `/bot${token}`
		const callbackSecret = "fixture-restart-workerd-callback"
		const replies: Array<string> = []
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const url = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (url?.origin !== origin) {
					return new Response(null, { status: 403 })
				}
				if (request.method === "GET" && url.pathname === botPrefix + "/getMe") {
					return Response.json({ ok: true, result: { id: bot, is_bot: true } })
				}
				if (request.method === "POST" && url.pathname === botPrefix + "/sendMessage") {
					// Telegram takes a method's parameters as a form or as JSON.
					const sent =
						request.headers.get("content-type")?.startsWith("application/json") === true
							? ((await request.json()) as SentMessage)
							: (Object.fromEntries(new URLSearchParams(await request.text())) as SentMessage)
					replies.push(String(sent.text))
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
			throw new Error("The restart fixture did not bind a port.")
		}
		let holding = true
		const model = await startFakeOpenAIResponsesServer((request) =>
			holding && request.lastUserText === "First question"
				? { kind: "hold" }
				: { kind: "reply", text: `Reply to ${request.lastUserText}` },
		)
		const start = (stage?: string) =>
			startAlchemyDev(model.baseUrl, model.baseUrl, stage, {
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
		let worker: Awaited<ReturnType<typeof start>> | undefined
		try {
			worker = await start()
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Restart channel agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Restart channel environment" }),
				api.createResource("/v1/vaults", { display_name: "Restart channel vault" }),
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
					agent_id: agent.id,
					environment_id: environment.id,
					signing_secret: callbackSecret,
					credential: { vault_id: vault.id, credential_id: credential.id },
				},
			)
			let update = 0
			const post = async (text: string) => {
				update += 1
				const response = await fetch((worker?.baseUrl ?? "") + binding.path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-telegram-bot-api-secret-token": callbackSecret,
					},
					body: JSON.stringify({
						update_id: update,
						message: {
							message_id: update,
							chat: { id: chat, type: "private" },
							from: { id: chat },
							text,
						},
					}),
					signal,
				})
				expect(await response.json()).toEqual({ status: "accepted" })
			}
			/** The conversation's session, how many messages it holds and how many of them wait for a later turn. */
			const conversation = async () => {
				const listed = await api.apiJson<{
					readonly data: ReadonlyArray<{ readonly session_id: string }>
				}>(`/v1/inbound_channels/${binding.id}/conversations`, { signal })
				const id = listed.body.data[0]?.session_id ?? ""
				const session = await api.apiJson<{ readonly status: string; readonly turn: number }>(
					`/v1/sessions/${id}`,
					{ signal },
				)
				const inputs = await api.apiJson<{ readonly data: ReadonlyArray<unknown> }>(
					`/v1/sessions/${id}/inputs`,
					{ signal },
				)
				const events = await api.listAllEvents(id)
				return {
					status: session.body.status,
					turn: session.body.turn,
					messages: events.filter(({ type }) => type === "user.message").length,
					waiting: inputs.body.data.length,
				}
			}

			await post("First question")
			const held = await model.waitForRequest(
				(request) => request.lastUserText === "First question",
				60_000,
			)
			// The second message joins the turn that is waiting for its model.
			await post("Second question")
			await expect
				.poll(conversation, { timeout: 60_000 })
				.toEqual({ status: "running", turn: 1, messages: 2, waiting: 0 })
			expect(replies).toEqual([])

			const { stage } = worker
			await worker.crash()
			await expect.poll(held.aborted, { timeout: 15_000 }).toBe(true)
			holding = false
			worker = await start(stage)

			// The killed turn ends without an answer: its sender is told, and its second message moves to a turn of its own.
			const stopped = "I stopped before I could finish that request. You can ask again."
			await expect
				.poll(() => replies, { timeout: 180_000 })
				.toEqual([stopped, "Reply to Second question"])
			await expect
				.poll(conversation, { timeout: 30_000 })
				.toEqual({ status: "idle", turn: 2, messages: 2, waiting: 0 })
			await post("Third question")
			await expect
				.poll(() => replies, { timeout: 90_000 })
				.toEqual([stopped, "Reply to Second question", "Reply to Third question"])
			// The model was not asked the killed turn's question again.
			expect(
				model.requests.filter((request) => request.lastUserText === "First question"),
			).toHaveLength(1)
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
