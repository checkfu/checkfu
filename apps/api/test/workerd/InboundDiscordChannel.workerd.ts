import { serve } from "@emulators/core"
import { setupSteps } from "@checkfu/integrations/webhooks"
import { generateKeyPairSync, sign } from "node:crypto"
import type { KeyObject } from "node:crypto"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

interface Sent {
	readonly method: string
	readonly path: string
	readonly authorization: string | null
	readonly content: string
}

type Value = string | number | Fields | ReadonlyArray<Value>
interface Fields {
	readonly [key: string]: Value
}

const publicHex = (key: KeyObject) =>
	key.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")

const signedPost = (url: string, raw: string, key: KeyObject) => {
	const timestamp = String(Math.floor(Date.now() / 1000))
	return fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-signature-timestamp": timestamp,
			"x-signature-ed25519": sign(null, Buffer.from(timestamp + raw), key).toString("hex"),
		},
		body: raw,
	})
}

it(
	"answers Discord interactions, replies through the interaction and the bot token, and sends to a stored conversation",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 240_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const appId = "1100000000000000001"
		const botId = "1100000000000000002"
		const guildId = "1200000000000000001"
		const guildChannel = "1300000000000000001"
		const dmChannel = "1300000000000000002"
		const botToken = "fixture-discord-bot-token"
		const keys = generateKeyPairSync("ed25519")
		const strangers = generateKeyPairSync("ed25519")
		const publicKey = publicHex(keys.publicKey)
		const sent: Array<Sent> = []
		// Where the worker listens, for the PING Discord sends while an endpoint is being set.
		let listening: string | undefined
		const endpoints: Array<{ readonly url: string; readonly answered: unknown }> = []
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const upstream = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (upstream?.origin !== "https://discord.com") {
					return new Response(null, { status: 404 })
				}
				const authorization = request.headers.get("authorization")
				const path = upstream.pathname
				if (request.method === "GET" && path === "/api/v10/applications/@me") {
					return authorization === `Bot ${botToken}`
						? Response.json({ id: appId, verify_key: publicKey, bot: { id: botId } })
						: Response.json({ message: "401: Unauthorized", code: 0 }, { status: 401 })
				}
				if (request.method === "PATCH" && path === "/api/v10/applications/@me") {
					// https://docs.discord.com/developers/interactions/receiving-and-responding#receiving-an-interaction
					// Discord saves the address only when it answers a signed PING and refuses a wrongly signed one.
					const { interactions_endpoint_url: url } = (await request.json()) as {
						readonly interactions_endpoint_url: string
					}
					const target = URL.parse(url)
					if (authorization !== `Bot ${botToken}` || target === null || listening === undefined) {
						return new Response(null, { status: 401 })
					}
					const local = listening + target.pathname
					const ping = JSON.stringify({ id: "1", application_id: appId, type: 1, version: 1 })
					const pong = await signedPost(local, ping, keys.privateKey)
					const answered: unknown = pong.ok ? await pong.json() : null
					const forged = await signedPost(local, ping, strangers.privateKey)
					endpoints.push({ url, answered })
					return JSON.stringify(answered) === JSON.stringify({ type: 1 }) && forged.status === 401
						? Response.json({ id: appId, interactions_endpoint_url: url })
						: Response.json(
								{
									code: 50_035,
									errors: {
										interactions_endpoint_url: {
											_errors: [{ code: "APPLICATION_INTERACTIONS_ENDPOINT_URL_INVALID" }],
										},
									},
								},
								{ status: 400 },
							)
				}
				const body = (await request.json()) as { readonly content: string }
				if (path.includes("/expired-token/")) {
					return Response.json({ message: "Invalid Webhook Token", code: 50_027 }, { status: 401 })
				}
				sent.push({ method: request.method, path, authorization, content: body.content })
				return Response.json({ id: `1500000000000000${String(sent.length).padStart(3, "0")}` })
			},
		})
		if (!gateway.listening) {
			await once(gateway, "listening")
		}
		const address = gateway.address()
		if (address === null || typeof address === "string") {
			throw new Error("The Discord fixture did not bind a port.")
		}
		const model = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: `Discord reply to ${request.lastUserText}`,
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: "https://discord.com",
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
			listening = baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Discord agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Discord environment" }),
				api.createResource("/v1/vaults", { display_name: "Discord vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: botToken,
					scope: { match: "prefix", targets: ["https://discord.com/api/"] },
					send: { type: "header", name: "Authorization", value: "Bot {token}" },
				},
			})
			const input = {
				type: "discord",
				space: appId,
				signing_secret: publicKey,
				agent_id: agent.id,
				environment_id: environment.id,
				credential: { vault_id: vault.id, credential_id: credential.id },
			}
			for (const refused of [
				{ ...input, signing_secret: "not-a-discord-public-key" },
				{ ...input, signing_secret: publicHex(strangers.publicKey) },
				{ ...input, space: "1100000000000000009" },
				{ ...input, team_id: guildId },
			]) {
				expect(
					(await api.apiJson("/v1/inbound_channels", { method: "POST", body: refused })).status,
				).toBe(400)
			}
			const binding = await api.createResource<{
				id: string
				path: string
				bot_user_id: string
				receiver_url: string
			}>("/v1/inbound_channels", input)
			expect(binding).toMatchObject({ bot_user_id: botId, registration: { status: "registered" } })
			// The bot token's application names the channel and the key its interactions are signed with,
			// and the application is pointed at the channel after it answered Discord's PING.
			const { space: _, signing_secret: __, ...unnamed } = input
			const read = await api.createResource<{
				id: string
				path: string
				space: string
				receiver_url: string
			}>("/v1/inbound_channels", unnamed)
			expect(read).toMatchObject({
				space: appId,
				registration: { status: "registered" },
				setup: {
					steps: setupSteps("discord", { url: read.receiver_url, registered: true }),
					values: {},
				},
			})
			expect(endpoints).toEqual([
				{ url: binding.receiver_url, answered: { type: 1 } },
				{ url: read.receiver_url, answered: { type: 1 } },
			])
			expect((await api.apiJson(`/v1/inbound_channels/${read.id}`)).body).toMatchObject({
				registration: { status: "registered" },
			})

			let sequence = 0
			const interact = async (
				body: Fields,
				{
					key = keys.privateKey,
					ageSeconds = 0,
					path = binding.path,
				}: { readonly key?: KeyObject; readonly ageSeconds?: number; readonly path?: string } = {},
			) => {
				sequence += 1
				const raw = JSON.stringify({
					id: `14000000000000000${String(sequence).padStart(2, "0")}`,
					application_id: appId,
					version: 1,
					...body,
				})
				const timestamp = String(Math.floor(Date.now() / 1000) - ageSeconds)
				const response = await fetch(baseUrl + path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-signature-timestamp": timestamp,
						"x-signature-ed25519": sign(null, Buffer.from(timestamp + raw), key).toString("hex"),
					},
					body: raw,
					signal,
				})
				return { status: response.status, body: (await response.json()) as unknown }
			}
			const command = (text: string, token: string, place: Fields) =>
				interact({
					type: 2,
					token,
					...place,
					data: { type: 1, name: "ask", options: [{ name: "text", type: 3, value: text }] },
				})
			const inGuild = {
				guild_id: guildId,
				channel_id: guildChannel,
				context: 0,
				member: { user: { id: "1600000000000000001" } },
			}

			expect(await interact({ type: 1, token: "ping-token" })).toEqual({
				status: 200,
				body: { type: 1 },
			})
			expect(await interact({ type: 1, token: "ping-token" }, { path: read.path })).toEqual({
				status: 200,
				body: { type: 1 },
			})
			expect(
				(
					await interact(
						{ type: 1, token: "ping-token" },
						{ key: strangers.privateKey, path: read.path },
					)
				).status,
			).toBe(401)
			expect(
				(await interact({ type: 1, token: "ping-token" }, { key: strangers.privateKey })).status,
			).toBe(401)
			expect((await interact({ type: 1, token: "ping-token" }, { ageSeconds: 600 })).status).toBe(
				401,
			)
			expect(
				(
					await interact(
						{ type: 2, token: "forged-token", ...inGuild },
						{ key: strangers.privateKey },
					)
				).status,
			).toBe(401)

			expect(await command("Hello Discord", "interaction-token-1", inGuild)).toEqual({
				status: 200,
				body: { type: 5 },
			})
			await expect
				.poll(() => sent, { timeout: 60_000 })
				.toEqual([
					{
						method: "PATCH",
						path: `/api/v10/webhooks/${appId}/interaction-token-1/messages/@original`,
						authorization: null,
						content: "Discord reply to Hello Discord",
					},
				])

			expect(
				await interact({
					type: 3,
					token: "interaction-token-2",
					...inGuild,
					message: { id: "1500000000000000001" },
					data: { component_type: 2, custom_id: "approve" },
				}),
			).toEqual({ status: 200, body: { type: 5 } })
			await expect
				.poll(() => sent.at(-1)?.content, { timeout: 60_000 })
				.toBe("Discord reply to approve")
			expect(sent.at(-1)?.path).toContain("/interaction-token-2/")

			expect(
				await command("Late hello", "expired-token", {
					channel_id: dmChannel,
					context: 1,
					user: { id: "1600000000000000001" },
				}),
			).toEqual({ status: 200, body: { type: 5 } })
			await expect
				.poll(() => sent.at(-1), { timeout: 60_000 })
				.toEqual({
					method: "POST",
					path: `/api/v10/channels/${dmChannel}/messages`,
					authorization: `Bot ${botToken}`,
					content: "Discord reply to Late hello",
				})

			const listed = await api.apiJson<{
				readonly data: ReadonlyArray<{ readonly id: string; readonly kind: string }>
			}>(`/v1/inbound_channels/${binding.id}/conversations`)
			expect(listed.status).toBe(200)
			expect(listed.body.data.map(({ kind }) => kind).sort()).toEqual(["direct", "shared"])
			const shared = listed.body.data.find(({ kind }) => kind === "shared")
			if (shared === undefined) {
				throw new Error("The guild conversation was not stored.")
			}
			const messages = `/v1/inbound_channels/${binding.id}/conversations/${shared.id}/messages`
			const proactive = await api.apiJson(messages, {
				method: "POST",
				body: { text: "Daily summary" },
			})
			expect(proactive).toMatchObject({ status: 201, body: { type: "channel_message" } })
			expect(sent.at(-1)).toEqual({
				method: "POST",
				path: `/api/v10/channels/${guildChannel}/messages`,
				authorization: `Bot ${botToken}`,
				content: "Daily summary",
			})
			const delivered = sent.length
			expect(
				(await api.apiJson(messages, { method: "POST", body: { text: "x".repeat(2001) } })).status,
			).toBe(400)
			expect(sent).toHaveLength(delivered)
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
