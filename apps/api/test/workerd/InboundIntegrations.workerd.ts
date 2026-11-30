import { createHmac, generateKeyPairSync, sign } from "node:crypto"
import { createServer } from "node:http"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

const fakeDiscord = async () => {
	const replies: Array<{ readonly path: string; readonly method: string; readonly body: unknown }> =
		[]
	const server = createServer((request, response) => {
		request.setEncoding("utf8")
		let text = ""
		request.on("data", (chunk: string) => {
			text += chunk
		})
		request.on("end", () => {
			replies.push({
				path: request.url ?? "",
				method: request.method ?? "",
				body: JSON.parse(text),
			})
			// Force the Durable Object to retry the same original response.
			response.writeHead(replies.length === 1 ? 503 : 200).end()
		})
	})
	await new Promise<void>((ready) => {
		server.listen(0, "127.0.0.1", ready)
	})
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Missing Discord fixture port")
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		replies,
		close: () =>
			new Promise<void>((done) => {
				server.close(() => done())
			}),
	}
}

it(
	"accepts one signed webhook delivery and one Discord interaction and returns the agent reply",
	{ tags: ["acceptance", "inbound-integrations"], timeout: 300_000 },
	async ({ signal }) => {
		const discord = await fakeDiscord()
		const provider = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: `Echo: ${request.lastUserText}`,
			inputTokens: 12,
			outputTokens: 8,
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				oauthProviderUrl: discord.url,
				signal,
				fixture: {
					config: "apps/api/test/workerd/InboundFixture.stack.ts",
					stack: "InboundFixture",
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
			const agent = await api.createResource<{ readonly id: string }>("/v1/agents", {
				name: "Inbound fixture",
				model: "gpt-4o-mini",
			})
			const env = await api.createResource<{ readonly id: string }>("/v1/environments", {
				name: "Inbound environment",
			})
			const created = await api.apiJson<{ readonly id: string }>("/v1/deployments", {
				method: "POST",
				headers: { "idempotency-key": "inbound-deployment-fixture" },
				body: {
					name: "External deliveries",
					agent: agent.id,
					environment_id: env.id,
					initial_events: [
						{ type: "user.message", content: [{ type: "text", text: "@everyone fixture" }] },
					],
				},
			})
			expect([201, 202], JSON.stringify(created.body)).toContain(created.status)
			const deployment = await api.pollResourceReady<{ readonly id: string }>(
				`/v1/deployments/${created.body.id}`,
			)
			const bindings = "/v1/inbound_bindings"
			expect(
				(
					await fetch(baseUrl + bindings, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ type: "webhook", deployment_id: deployment.id }),
					})
				).status,
			).toBe(401)
			const webhook = await api.createResource<{
				readonly id: string
				readonly path: string
				readonly signing_secret: string
			}>(bindings, { type: "webhook", deployment_id: deployment.id })
			const input = '{ "event": "example" }\n'
			const post = (path: string, body: string, headers: HeadersInit) =>
				fetch(baseUrl + path, { method: "POST", body, headers, signal })
			const delivery = (timestamp: number) => ({
				"webhook-id": "delivery_42",
				"webhook-timestamp": String(timestamp),
				"webhook-signature":
					"v1," +
					createHmac("sha256", Buffer.from(webhook.signing_secret.slice("whsec_".length), "base64"))
						.update(`delivery_42.${timestamp}.${input}`)
						.digest("base64"),
			})
			const seconds = Math.floor(Date.now() / 1000)
			const signed = delivery(seconds)
			expect((await post(webhook.path, "a".repeat(65_537), signed)).status).toBe(413)
			expect((await post(webhook.path, input + " ", signed)).status).toBe(401)
			expect((await post(webhook.path, input, delivery(seconds - 301))).status).toBe(401)
			const [accepted, duplicate] = await Promise.all([
				post(webhook.path, input, signed),
				post(webhook.path, input, signed),
			])
			expect(accepted.status, await accepted.clone().text()).toBe(200)
			expect(duplicate.status, await duplicate.clone().text()).toBe(200)
			const result = (await accepted.json()) as {
				readonly session_id: string
				readonly run_id: string
			}
			expect(await duplicate.json()).toEqual(result)
			await api.waitForSession(
				result.session_id,
				(session) => session.status === "idle" && session.turn === 1,
			)
			expect(provider.requests).toHaveLength(1)
			expect((await api.apiFetch(`${bindings}/${webhook.id}`, { method: "DELETE" })).status).toBe(
				204,
			)
			expect((await post(webhook.path, input, signed)).status).toBe(404)

			const { publicKey, privateKey } = generateKeyPairSync("ed25519")
			const channel = await api.createResource<{ readonly id: string; readonly path: string }>(
				bindings,
				{
					type: "discord",
					deployment_id: deployment.id,
					application_id: "123",
					guild_id: "456",
					channel_id: "789",
					public_key: publicKey
						.export({ type: "spki", format: "der" })
						.subarray(-32)
						.toString("hex"),
				},
			)
			const interaction = (payload: unknown) => {
				const body = JSON.stringify(payload)
				const timestamp = String(Math.floor(Date.now() / 1000))
				return post(channel.path, body, {
					"x-signature-timestamp": timestamp,
					"x-signature-ed25519": sign(null, Buffer.from(timestamp + body), privateKey).toString(
						"hex",
					),
				})
			}
			expect((await post(channel.path, '{"type":1}', {})).status).toBe(401)
			expect(await (await interaction({ type: 1 })).json()).toEqual({ type: 1 })
			const command = {
				type: 2,
				id: "987",
				application_id: "123",
				guild_id: "456",
				channel_id: "789",
				token: "fake_interaction_token",
				data: { name: "checkfu", type: 1 },
			}
			expect(await (await interaction({ ...command, channel_id: "foreign" })).json()).toMatchObject(
				{ type: 4 },
			)
			const [ack, replay] = await Promise.all([interaction(command), interaction(command)])
			expect(await ack.json()).toEqual({ type: 5, data: { flags: 64 } })
			expect(await replay.json()).toEqual({ type: 5, data: { flags: 64 } })
			const listRuns = () =>
				api.apiJson<{ readonly data: ReadonlyArray<{ session_id: string }> }>(
					`/v1/deployment_runs?deployment_id=${deployment.id}`,
				)
			await expect
				.poll(async () => (await listRuns()).body.data.length, { timeout: 20_000 })
				.toBe(2)
			await expect.poll(() => discord.replies.length, { timeout: 30_000 }).toBe(2)
			expect(discord.replies).toEqual(
				Array.from({ length: 2 }, () => ({
					path: "/api/v10/webhooks/123/fake_interaction_token/messages/@original",
					method: "PATCH",
					body: { content: "Echo: @everyone fixture", allowed_mentions: { parse: [] } },
				})),
			)
			expect(provider.requests).toHaveLength(2)
			const listed = await listRuns()
			expect(listed.body.data).toHaveLength(2)
			expect(listed.body.data.some((run) => run.session_id === result.session_id)).toBe(true)
		} finally {
			await worker?.stop()
			await provider.close()
			await discord.close()
		}
	},
)
