import { createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { createServer } from "node:http"
import type { AutomationRun, InboundBindingPage } from "@checkfu/sdk/Api"
import type { JsonObject } from "effect/Schema"
import { expect, it } from "vitest"
import { signedWebhookHeaders } from "./AutomationTriggerFixtures.ts"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { startGitHubEmulator } from "./GitHubEmulator.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, stripAnsi } from "./WorkerdStack.ts"

const fakeDiscord = async () => {
	const replies: Array<{ readonly path: string; readonly method: string; readonly body: unknown }> =
		[]
	const attempts: Array<number> = []
	let rateLimitedAt: number | undefined
	const server = createServer((request, response) => {
		request.setEncoding("utf8")
		let text = ""
		request.on("data", (chunk: string) => {
			text += chunk
		})
		request.on("end", () => {
			attempts.push(Date.now())
			replies.push({
				path: request.url ?? "",
				method: request.method ?? "",
				body: JSON.parse(text),
			})
			if (replies.length === 1) {
				setTimeout(() => {
					rateLimitedAt = Date.now()
					response.writeHead(429, { "retry-after": "1.25" }).end()
				}, 1650)
			} else {
				response.writeHead(replies.length === 2 ? 503 : 200).end()
			}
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
		attempts,
		rateLimitedAt: () => rateLimitedAt,
		close: () =>
			new Promise<void>((done) => {
				server.close(() => done())
			}),
	}
}

const fixtureSigningSecret = (source: string) =>
	(source === "paddle" ? "pdl_ntfset_" : "whsec_") + randomBytes(32).toString("base64")

it(
	"fires each added native webhook once with its own imported secret",
	{ timeout: 480_000, tags: ["acceptance", "inbound-native-webhook-sources"] },
	async ({ signal }) => {
		const provider = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: "Echo: " + request.lastUserText,
			inputTokens: 12,
			outputTokens: 8,
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				oauthProviderUrl: provider.baseUrl,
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
			const agent = await api.createResource("/v1/agents", {
				name: "Webhook fixture agent",
				model: "gpt-4o-mini",
			})
			const environment = await api.createResource("/v1/environments", {
				name: "Webhook fixture environment",
			})
			const created = await api.apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": crypto.randomUUID() },
				body: {
					name: "Native webhook Automation",
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [
						{ type: "user.message", content: [{ type: "text", text: "Review event" }] },
					],
				},
			})
			expect([201, 202], JSON.stringify(created.body)).toContain(created.status)
			const automation = await api.pollResourceReady<{ readonly id: string }>(
				"/v1/automations/" + created.body.id,
			)
			const bindings = "/v1/inbound_bindings"
			const define = (type: string, event: string) =>
				api.apiJson<{ readonly id: string; readonly path: string }>(bindings, {
					method: "POST",
					body: { type, event, automation_id: automation.id },
					signal,
				})
			const definitions = [
				{
					source: "clerk",
					event: "user.created",
					ignored: "user.updated",
					prefix: "svix-",
					standard: true,
				},
				{
					source: "resend",
					event: "email.received",
					ignored: "email.delivered",
					prefix: "svix-",
					standard: true,
				},
				{
					source: "polar",
					event: "order.paid",
					ignored: "order.refunded",
					prefix: "webhook-",
					standard: true,
				},
				{
					source: "stripe",
					event: "checkout.session.completed",
					ignored: "charge.refunded",
					standard: false,
				},
				{
					source: "paddle",
					event: "transaction.completed",
					ignored: "subscription.canceled",
					standard: false,
				},
			] as const
			const install = (id: string, secret: string) =>
				api.apiFetch(`${bindings}/${id}/signing_secret`, {
					method: "PUT",
					body: { signing_secret: secret },
					signal,
				})
			const sessions = new Set<string>()
			for (const definition of definitions) {
				const { source, event, ignored } = definition
				const unsupported = await define(source, "invalid.event")
				expect(unsupported.status).toBe(400)
				expect(unsupported.body).toMatchObject({
					error: { message: "Choose an event supported by the selected webhook source." },
				})
				const { status, body: binding } = await define(source, event)
				expect(status, JSON.stringify(binding)).toBe(201)
				expect(binding).not.toHaveProperty("signing_secret")
				const firstSecret = fixtureSigningSecret(source)
				const replacement = fixtureSigningSecret(source)
				const deliver = (
					key: string,
					eventName: string = event,
					id = "evt_" + randomBytes(12).toString("hex"),
				) => {
					const body = JSON.stringify(
						source === "paddle"
							? { event_type: eventName, event_id: id, data: { marker: source } }
							: { type: eventName, id, data: { marker: source } },
					)
					const time = String(Math.floor(Date.now() / 1000))
					const headers = new Headers({ "content-type": "application/json" })
					if (definition.standard) {
						const secret = Buffer.from(key.slice("whsec_".length), "base64")
						const signature = createHmac("sha256", secret)
							.update(`${id}.${time}.`)
							.update(body)
							.digest("base64")
						headers.set(definition.prefix + "id", id)
						headers.set(definition.prefix + "timestamp", time)
						headers.set(definition.prefix + "signature", "v1," + signature)
					} else {
						const paddle = source === "paddle"
						const signature = createHmac("sha256", key)
							.update(time + (paddle ? ":" : "."))
							.update(body)
							.digest("hex")
						headers.set(
							paddle ? "paddle-signature" : "stripe-signature",
							paddle ? `ts=${time};h1=${signature}` : `t=${time},v1=${signature}`,
						)
					}
					return fetch(baseUrl + binding.path, { method: "POST", body, headers, signal })
				}
				expect((await deliver(firstSecret)).status).toBe(401)
				expect((await install(binding.id, "invalid_secret_value")).status).toBe(400)
				expect((await install(binding.id, firstSecret)).status).toBe(204)
				expect(await (await deliver(firstSecret, ignored)).json()).toEqual({ status: "ignored" })
				expect((await install(binding.id, replacement)).status).toBe(204)
				expect((await deliver(firstSecret)).status).toBe(401)
				const id = "evt_" + randomBytes(12).toString("hex")
				const original = await deliver(replacement, event, id)
				const replay = await deliver(replacement, event, id)
				expect([original.status, replay.status]).toEqual([200, 200])
				const receipt = (await original.json()) as { readonly session_id: string }
				expect(receipt.session_id).toEqual(expect.any(String))
				sessions.add(receipt.session_id)
				expect(await replay.json()).toEqual(receipt)
				await api.waitForSession(
					receipt.session_id,
					(session) => session.status === "idle" && session.turn === 1,
				)
			}

			const history = () =>
				api.apiJson<{
					readonly data: ReadonlyArray<{
						session_id: string
					}>
				}>(`/v1/automation_runs?automation_id=${automation.id}`, { signal })
			expect(sessions.size).toBe(definitions.length)
			await expect
				.poll(
					async () => {
						const response = await history()
						expect(response.status).toBe(200)
						return response.body.data.map(({ session_id }) => session_id).sort()
					},
					{ timeout: 30_000 },
				)
				.toEqual([...sessions].sort())
			expect(provider.requests).toHaveLength(definitions.length)
			const endpoints = await api.apiJson<InboundBindingPage>(bindings, { signal })
			expect(
				endpoints.body.data
					.map(({ type, event, needs_signing_secret }) => ({
						type,
						event,
						needs_signing_secret,
					}))
					.toSorted((left, right) => left.type.localeCompare(right.type)),
			).toEqual(
				definitions
					.map(({ source, event }) => ({ type: source, event, needs_signing_secret: false }))
					.toSorted((left, right) => left.type.localeCompare(right.type)),
			)
		} finally {
			await worker?.stop()
			await provider.close()
		}
	},
)

it(
	"runs configured automations from signed webhooks and rotates credentials through installed clients",
	{
		tags: [
			"acceptance",
			"inbound-integrations",
			"inbound-endpoint-list-mcp",
			"connected-channel-reply",
		],
		timeout: 360_000,
	},
	async ({ signal, task }) => {
		const discord = await fakeDiscord()
		const githubReply = Promise.withResolvers<void>()
		let holdNextReply = false
		const provider = await startFakeOpenAIResponsesServer(async (request) => {
			if (holdNextReply) {
				holdNextReply = false
				await githubReply.promise
			}
			const issue = request.lastUserText.match(/^Read issue ([1-9][0-9]*)\.$/u)?.[1]
			if (issue !== undefined) {
				const result = request.toolOutputs.at(-1)
				return result === undefined
					? {
							kind: "tool_call",
							name: "codemode",
							arguments: {
								code: `return await tools.mcp__issues__get_issue({id:${JSON.stringify(issue)}})`,
							},
						}
					: { kind: "reply", text: result }
			}
			return {
				kind: "reply",
				text: `Echo: ${request.lastUserText}`,
				inputTokens: 12,
				outputTokens: 8,
			}
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		let githubEmulator: Awaited<ReturnType<typeof startGitHubEmulator>> | undefined
		let issueConnector: Awaited<ReturnType<typeof startFakeMcpServer>> | undefined
		let installed: Awaited<ReturnType<typeof installCodingClients>> | undefined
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
			const mcpAddress = () =>
				stripAnsi(worker?.logs.join("") ?? "").match(
					/\[McpWorker\] ready at (http:\/\/[^\s]+)/u,
				)?.[1]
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
			const createAutomation = async (key: string, body: JsonObject) => {
				const created = await api.apiJson<{ readonly id: string }>("/v1/automations", {
					method: "POST",
					headers: { "idempotency-key": key },
					body,
				})
				expect([201, 202], JSON.stringify(created.body)).toContain(created.status)
				return api.pollResourceReady<{ readonly id: string }>(`/v1/automations/${created.body.id}`)
			}
			const automation = await createAutomation("inbound-automation-fixture", {
				name: "External deliveries",
				agent: agent.id,
				environment_id: env.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "@everyone fixture" }] },
				],
			})
			const bindings = "/v1/inbound_bindings"
			const inventory: Array<string> = []
			for (let start = 0; start < 126; start += 6) {
				const created = await Promise.all(
					Array.from({ length: 6 }, () =>
						api.createResource(bindings, {
							type: "linear",
							automation_id: automation.id,
							organization_id: "32bf886a-8150-460a-b5ba-5e2873e83606",
							event: "Issue.create",
						}),
					),
				)
				inventory.push(...created.map(({ id }) => id))
			}
			inventory.sort()
			const revoke = async (id: string) => {
				expect((await api.apiFetch(`${bindings}/${id}`, { method: "DELETE" })).status).toBe(204)
			}
			for (const id of inventory.slice(0, 100)) {
				await revoke(id)
			}
			const live = inventory.slice(100)
			const listInventory = async (cursor?: string) => {
				const url =
					cursor === undefined ? bindings : `${bindings}?page=${encodeURIComponent(cursor)}`
				const { status, body } = await api.apiJson<InboundBindingPage>(url)
				expect(status).toBe(200)
				return body
			}
			const first = await listInventory()
			expect(first.data.map(({ id }) => id)).toEqual(live.slice(0, 25))
			expect(first.next_page).toBe(live[24])
			const firstId = live[0]
			const cursor = live[24]
			if (firstId === undefined || cursor === undefined) {
				throw new Error("The binding test did not create a complete inventory.")
			}
			expect(first.data[0]).toEqual({
				id: firstId,
				path: `/v1/incoming/${firstId}`,
				type: "linear",
				source_account: "32bf886a-8150-460a-b5ba-5e2873e83606",
				needs_signing_secret: true,
				automation_id: automation.id,
				event: "Issue.create",
			})
			await revoke(firstId)
			const second = await listInventory(cursor)
			expect(second.data.map(({ id }) => id)).toEqual(live.slice(25))
			expect(second.next_page).toBeNull()
			const single = await listInventory()
			expect(single.data.map(({ id }) => id)).toEqual(live.slice(1))
			expect(single.next_page).toBeNull()
			for (const id of live.slice(1)) {
				await revoke(id)
			}
			expect(await listInventory()).toEqual({ data: [], next_page: null })
			expect(
				(
					await fetch(baseUrl + bindings, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ type: "webhook", automation_id: automation.id }),
					})
				).status,
			).toBe(401)
			const webhook = await api.createResource<{
				readonly id: string
				readonly path: string
				readonly signing_secret: string
			}>(bindings, { type: "webhook", automation_id: automation.id })
			const input = '{ "event": "example" }\n'
			const deliveryId = "source:delivery_42"
			const post = (path: string, body: string, headers: HeadersInit) =>
				fetch(baseUrl + path, { method: "POST", body, headers, signal })
			const delivery = (timestamp: number) =>
				signedWebhookHeaders(webhook.signing_secret, deliveryId, timestamp, input)
			const seconds = Math.floor(Date.now() / 1000)
			const signed = delivery(seconds)
			expect((await post(webhook.path, "a".repeat(65_537), signed)).status).toBe(413)
			const invalid = await post(webhook.path, input + " ", signed)
			expect(invalid.status).toBe(401)
			expect(await invalid.json()).toEqual({ error: "Invalid or expired signature." })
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
			const exactRun = await api.apiJson(`/v1/automation_runs/${result.run_id}`)
			expect(exactRun).toMatchObject({
				status: 200,
				body: { id: result.run_id, session_id: result.session_id, automation_id: automation.id },
			})
			await api.waitForSession(
				result.session_id,
				(session) => session.status === "idle" && session.turn === 1,
			)
			expect(provider.requests).toHaveLength(1)
			expect((await api.apiFetch(`${bindings}/${webhook.id}`, { method: "DELETE" })).status).toBe(
				204,
			)
			const revokedWebhook = await post(webhook.path, input, signed)
			expect(revokedWebhook.status).toBe(404)
			expect(await revokedWebhook.json()).toEqual({ error: "Inbound endpoint not found." })

			const { publicKey, privateKey } = generateKeyPairSync("ed25519")
			const channel = await api.createResource<{ readonly id: string; readonly path: string }>(
				bindings,
				{
					type: "discord",
					automation_id: automation.id,
					application_id: "123",
					guild_id: "456",
					channel_id: "789",
					public_key: publicKey
						.export({ type: "spki", format: "der" })
						.subarray(-32)
						.toString("hex"),
				},
			)
			const interaction = (payload: unknown, path = channel.path) => {
				const body = JSON.stringify(payload)
				const timestamp = String(Math.floor(Date.now() / 1000))
				return post(path, body, {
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
				api.apiJson<{
					readonly data: ReadonlyArray<
						Pick<AutomationRun, "id" | "first_turn"> & { readonly session_id: string }
					>
				}>(`/v1/automation_runs?automation_id=${automation.id}`)
			await expect
				.poll(async () => (await listRuns()).body.data.length, { timeout: 20_000 })
				.toBe(2)
			await expect.poll(() => discord.replies.length, { timeout: 30_000 }).toBe(3)
			const rateLimitedAt = discord.rateLimitedAt()
			const retriedAt = discord.attempts[1]
			if (rateLimitedAt === undefined || retriedAt === undefined) {
				throw new Error("The Discord receiver did not record its rate limit and retry.")
			}
			expect(retriedAt - rateLimitedAt).toBeGreaterThanOrEqual(1250)
			expect(discord.replies).toEqual(
				Array.from({ length: 3 }, () => ({
					path: "/api/v10/webhooks/123/fake_interaction_token/messages/@original",
					method: "PATCH",
					body: { content: "Echo: @everyone fixture", allowed_mentions: { parse: [] } },
				})),
			)
			expect(provider.requests).toHaveLength(2)
			const listed = await listRuns()
			expect(listed.body.data).toHaveLength(2)
			expect(listed.body.data.some((run) => run.session_id === result.session_id)).toBe(true)

			const account = "ae69a7ad-9d20-459f-9d46-152f5376b8a3"
			const anotherAccount = "7a748c43-156f-456a-ab8e-461b4def544b"
			const token = randomBytes(32).toString("base64url")
			const endpoint = (payload: Readonly<Record<string, string>>) =>
				api.createResource<{
					readonly id: string
					readonly path: string
					readonly signing_secret?: string
				}>(bindings, { ...payload, automation_id: automation.id })
			const signedPost = (
				path: string,
				payload: JsonObject,
				secret: string,
				header: string,
				prefix = "sha256=",
			) => {
				const body = JSON.stringify(payload) + "\n"
				return post(path, body, {
					[header]: prefix + createHmac("sha256", secret).update(body).digest("hex"),
				})
			}
			const emulatedGitHub = (githubEmulator = await startGitHubEmulator())
			const repository = await emulatedGitHub.repository()
			const github = await endpoint({
				type: "github",
				repository_id: String(repository.id),
				event: "issues.opened",
			})
			const githubEvent = {
				repository: { id: repository.id },
				action: "opened",
				issue: { number: 1 },
			}
			const githubSecret = github.signing_secret ?? ""
			expect(githubSecret).toMatch(/^whsec_/u)
			const githubPost = (event: JsonObject, key = githubSecret) =>
				signedPost(github.path, event, key, "x-hub-signature-256")
			expect((await githubPost(githubEvent, token)).status).toBe(401)
			expect(await (await githubPost({ ...githubEvent, repository: { id: 4321 } })).json()).toEqual(
				{ status: "ignored" },
			)
			expect(await (await githubPost({ ...githubEvent, action: "closed" })).json()).toEqual({
				status: "ignored",
			})
			const hook = await emulatedGitHub.subscribe(baseUrl + github.path, githubSecret)
			const issueTitle = `Incident ${crypto.randomUUID()}`
			holdNextReply = true
			const openedIssue = await emulatedGitHub.openIssue(issueTitle)
			const issueDelivery = () =>
				emulatedGitHub.deliveries(hook.id).find(({ event }) => event === "issues")
			await expect.poll(issueDelivery, { timeout: 20_000 }).toMatchObject({ status_code: 200 })
			const firstIssueDelivery = issueDelivery()
			if (firstIssueDelivery === undefined) {
				throw new Error("The emulator did not record the successful issue delivery.")
			}
			expect(firstIssueDelivery.payload).toMatchObject({
				action: "opened",
				repository: { id: repository.id },
			})
			await expect
				.poll(async () => (await listRuns()).body.data.length, { timeout: 20_000 })
				.toBe(3)
			const runFromIssue = (runs: Awaited<ReturnType<typeof listRuns>>) =>
				runs.body.data.find((run) => listed.body.data.every((previous) => previous.id !== run.id))
			await expect
				.poll(async () => runFromIssue(await listRuns()), { timeout: 20_000 })
				.toMatchObject({ first_turn: { status: "running" } })
			const githubRuns = await listRuns()
			const githubRun = runFromIssue(githubRuns)
			if (githubRun === undefined) {
				throw new Error("Checkfu did not start a run for the emulated issue.")
			}
			await expect.poll(() => provider.requests.length, { timeout: 20_000 }).toBe(3)
			expect(await emulatedGitHub.redeliver(firstIssueDelivery.id)).toMatchObject({
				status_code: 200,
			})
			expect((await listRuns()).body.data).toEqual(githubRuns.body.data)

			githubReply.resolve()
			await api.waitForSession(
				githubRun.session_id,
				(session) => session.status === "idle" && session.turn === 1,
			)
			const firstTurnEnd = (events: Awaited<ReturnType<typeof api.listAllEvents>>) =>
				events.find((event) => event.type === "session.status_idle" && event.turn === 1)
			await expect
				.poll(async () => firstTurnEnd(await api.listAllEvents(githubRun.session_id)), {
					timeout: 20_000,
				})
				.toMatchObject({ stop_reason: { type: "end_turn" } })
			const githubEvents = await api.listAllEvents(githubRun.session_id)
			const githubTranscript = JSON.stringify(githubEvents)
			expect(githubTranscript).toContain(
				`GitHub issue: checkfu-fixture/event-routing#${openedIssue.number}`,
			)
			expect(githubTranscript).not.toContain(issueTitle)
			const terminal = firstTurnEnd(githubEvents)
			if (terminal === undefined) {
				throw new Error("The issue Session did not record completion of its first turn.")
			}
			await expect
				.poll(async () => runFromIssue(await listRuns()), { timeout: 20_000 })
				.toMatchObject({
					id: githubRun.id,
					session_id: githubRun.session_id,
					first_turn: { status: "completed", stop_reason: "end_turn", event_seq: terminal.seq },
				})
			const settledGitHubRuns = await listRuns()
			expect(await emulatedGitHub.redeliver(firstIssueDelivery.id)).toMatchObject({
				status_code: 200,
			})
			expect((await listRuns()).body.data).toEqual(settledGitHubRuns.body.data)
			expect(provider.requests).toHaveLength(3)

			const linear = await endpoint({
				type: "linear",
				organization_id: account,
				event: "Issue.create",
			})
			expect(linear.signing_secret).toBeUndefined()
			const issueId = "04d123b2-91aa-4db5-bd28-de850acd2e52"
			const privateIssueText = "Raw issue description must stay out of the session."
			const linearPost = (
				timestamp: number,
				key = token,
				dataId = issueId,
				organizationId = account,
			) =>
				signedPost(
					linear.path,
					{
						type: "Issue",
						action: "create",
						webhookTimestamp: timestamp,
						organizationId,
						data: { id: dataId, description: privateIssueText },
					},
					key,
					"linear-signature",
					"",
				)
			const linearSecretPath = `${bindings}/${linear.id}/signing_secret`
			expect((await linearPost(Date.now())).status).toBe(401)
			expect(
				(await api.apiFetch(linearSecretPath, { method: "PUT", body: { signing_secret: token } }))
					.status,
			).toBe(204)
			expect((await linearPost(Date.now() - 61_000)).status).toBe(401)

			const notion = await endpoint({
				type: "notion",
				workspace_id: account,
				event: "page.content_updated",
			})
			const setupPath = `${bindings}/${notion.id}/setup`
			const confirmPath = `${bindings}/${notion.id}/confirm`
			const notionPage = "59abb10e-7c88-42d5-be15-866b3368f400"
			const notionEvent = {
				type: "page.content_updated",
				workspace_id: account,
				id: "2c26bb18-a2e7-40d7-a556-319b8ef4be63",
				entity: { type: "page", id: notionPage },
				data: { title: "Raw page title must stay out of the session." },
			}
			const notionPost = (event: JsonObject) =>
				signedPost(notion.path, event, token, "x-notion-signature")
			expect((await api.apiJson(setupPath)).body).toEqual({ status: "awaiting_challenge" })
			expect((await notionPost(notionEvent)).status).toBe(401)
			expect(
				(await post(notion.path, JSON.stringify({ verification_token: token }), {})).status,
			).toBe(200)
			expect((await fetch(baseUrl + setupPath)).status).toBe(401)
			expect((await api.apiJson(setupPath)).body).toEqual({
				status: "awaiting_confirmation",
				verification_token: token,
			})
			expect(
				(
					await api.apiJson(confirmPath, {
						method: "POST",
						body: { verification_token: "different_verification_key" },
					})
				).status,
			).toBe(409)
			expect((await notionPost(notionEvent)).status).toBe(401)
			expect(
				(await api.apiFetch(confirmPath, { method: "POST", body: { verification_token: token } }))
					.status,
			).toBe(204)
			expect((await api.apiJson(setupPath)).body).toEqual({ status: "ready" })
			expect(
				await (await notionPost({ ...notionEvent, workspace_id: anotherAccount })).json(),
			).toEqual({ status: "ignored" })

			const listing = await api.apiJson<{
				readonly data: ReadonlyArray<{ readonly id: string; readonly type: string }>
			}>(bindings)
			expect(listing.status).toBe(200)
			expect(listing.body.data.map(({ type }) => type).sort()).toEqual([
				"discord",
				"github",
				"linear",
				"notion",
			])
			expect(JSON.stringify(listing.body)).not.toContain(token)
			expect(JSON.stringify(listing.body)).not.toContain(githubSecret)

			for (const [type, deliver] of [
				["linear", () => linearPost(Date.now())],
				["notion", () => notionPost(notionEvent)],
			] as const) {
				const [first, again] = await Promise.all([deliver(), deliver()])
				expect(first.status, await first.clone().text()).toBe(200)
				expect(again.status, await again.clone().text()).toBe(200)
				const run = (await first.json()) as { readonly session_id: string }
				expect(await again.json()).toEqual(run)
				await api.waitForSession(
					run.session_id,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const events = JSON.stringify(await api.listAllEvents(run.session_id))
				expect(events.includes(issueId)).toBe(type === "linear")
				expect(events.includes(`Notion page ID: ${notionPage}`)).toBe(type === "notion")
				expect(events).not.toContain(notionEvent.data.title)
				expect(events).not.toContain(privateIssueText)
			}
			expect(provider.requests).toHaveLength(5)
			expect((await listRuns()).body.data).toHaveLength(5)
			const rotated = randomBytes(32).toString("base64url")
			expect(
				(await api.apiFetch(linearSecretPath, { method: "PUT", body: { signing_secret: rotated } }))
					.status,
			).toBe(204)
			expect((await linearPost(Date.now())).status).toBe(401)
			expect((await linearPost(Date.now(), rotated)).status).toBe(200)
			const otherOrganization = await linearPost(
				Date.now(),
				rotated,
				issueId,
				"another-organization",
			)
			expect(await otherOrganization.json()).toEqual({ status: "ignored" })
			expect((await listRuns()).body.data).toHaveLength(5)
			const malformed = "x".repeat(36)
			const withoutContext = await linearPost(Date.now(), rotated, malformed)
			expect(withoutContext.status).toBe(200)
			const { session_id } = (await withoutContext.json()) as { readonly session_id: string }
			await api.waitForSession(
				session_id,
				(session) => session.status === "idle" && session.turn === 1,
			)
			const safeEvents = JSON.stringify(await api.listAllEvents(session_id))
			expect(safeEvents).not.toContain(malformed)
			expect(safeEvents).not.toContain("Linear issue ID")
			expect((await api.apiFetch(`${bindings}/${notion.id}`, { method: "DELETE" })).status).toBe(
				204,
			)
			expect((await notionPost(notionEvent)).status).toBe(404)

			installed = await installCodingClients()
			Object.assign(task.meta, { candidateIntegrity: installed.candidateIntegrity })
			const consumers = await installed.connect(baseUrl, agent.id, env.id, signal)
			for (const surface of ["cli", "sdk"] as const) {
				const organizationId = crypto.randomUUID()
				const previous = randomBytes(32).toString("hex")
				const next = randomBytes(32).toString("hex")
				const binding = await consumers.createInboundBinding(surface, {
					type: "linear",
					automation_id: automation.id,
					organization_id: organizationId,
					event: "Issue.create",
				})
				const deliveryFor = (id: string) => {
					const payload = {
						type: "Issue",
						action: "create",
						webhookTimestamp: Date.now(),
						organizationId,
						data: { id, description: privateIssueText },
					}
					return (secret: string) =>
						signedPost(binding.path, payload, secret, "linear-signature", "")
				}
				const firstDelivery = deliveryFor(crypto.randomUUID())
				expect((await firstDelivery(previous)).status).toBe(401)
				await consumers.setInboundSigningSecret(surface, binding.id, previous)
				const first = await firstDelivery(previous)
				expect(first.status, await first.clone().text()).toBe(200)
				const earlier = (await first.json()) as { readonly session_id: string }
				await api.waitForSession(
					earlier.session_id,
					(session) => session.status === "idle" && session.turn === 1,
				)
				await consumers.setInboundSigningSecret(surface, binding.id, next)

				const issue = crypto.randomUUID()
				const deliver = deliveryFor(issue)
				const requests = provider.requests.length
				const runs = (await listRuns()).body.data.length
				expect((await deliver(previous)).status).toBe(401)
				const [current, replay] = await Promise.all([deliver(next), deliver(next)])
				expect(current.status, await current.clone().text()).toBe(200)
				expect(replay.status).toBe(200)
				const receipt = (await current.json()) as { readonly session_id: string }
				expect(receipt.session_id).not.toBe(earlier.session_id)
				expect(await replay.json()).toEqual(receipt)
				await api.waitForSession(
					receipt.session_id,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const history = JSON.stringify(await api.listAllEvents(receipt.session_id))
				expect(history).toContain(issue)
				expect(history).not.toContain(privateIssueText)
				expect(provider.requests).toHaveLength(requests + 1)
				expect((await listRuns()).body.data).toHaveLength(runs + 1)
				const publicBindings = await api.apiJson<InboundBindingPage>(bindings)
				expect(publicBindings.status).toBe(200)
				expect(publicBindings.body.data.some(({ id }) => id === binding.id)).toBe(true)
				expect(JSON.stringify(publicBindings.body)).not.toContain(next)
			}
			await expect.poll(mcpAddress, { timeout: 30_000 }).toMatch(/^http:/u)
			const address = mcpAddress()
			if (address === undefined) {
				throw new Error("MCP Worker did not announce its address")
			}
			const mcp = await codingMcpClient(address + "/mcp", baseUrl, agent.id, env.id)
			try {
				const expected = await api.apiJson(bindings)
				expect(expected.status).toBe(200)
				expect(await mcp.inboundBindings()).toEqual(expected.body)
			} finally {
				await mcp.close()
			}

			// Read the issue that the emulator delivered earlier, using a saved connection in a channel-triggered run.
			const connectorToken = randomBytes(32).toString("base64url")
			const connector = (issueConnector = await startFakeMcpServer([connectorToken], {
				modern: true,
				readIssue: async (id) => (await emulatedGitHub.readIssue(Number(id))).title,
			}))
			const vault = await api.createResource("/v1/vaults", { display_name: "Issue access" })
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				display_name: "Issue reader token",
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [connector.url] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: connectorToken,
				},
			})
			const reader = await api.createResource("/v1/agents", {
				name: "Issue reader",
				model: "gpt-4o-mini",
				mcp_servers: [{ type: "url", name: "issues", url: connector.url }],
				tools: [
					{
						type: "mcp_toolset",
						mcp_server_name: "issues",
						default_config: { permission_policy: { type: "always_allow" } },
					},
				],
			})
			const connectedAutomation = await createAutomation("connected-channel-automation", {
				name: "Read an issue from the channel",
				agent: reader.id,
				environment_id: env.id,
				mcp_server_credentials: [{ mcp_server_name: "issues", credential_id: credential.id }],
				vault_ids: [vault.id],
				initial_events: [
					{
						type: "user.message",
						content: [{ type: "text", text: `Read issue ${openedIssue.number}.` }],
					},
				],
			})
			const connectedChannel = await api.createResource<{
				readonly id: string
				readonly path: string
			}>(bindings, {
				type: "discord",
				automation_id: connectedAutomation.id,
				application_id: command.application_id,
				guild_id: command.guild_id,
				channel_id: command.channel_id,
				public_key: publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex"),
			})
			const connectedCommand = { ...command, id: "988", token: "issue_interaction_token" }
			const outcomes = await Promise.all([
				interaction(connectedCommand, connectedChannel.path),
				interaction(connectedCommand, connectedChannel.path),
			])
			for (const response of outcomes) {
				expect(await response.json()).toEqual({ type: 5, data: { flags: 64 } })
			}
			const replyPath = "/api/v10/webhooks/123/issue_interaction_token/messages/@original"
			const connectedReplies = () => discord.replies.filter(({ path }) => path === replyPath)
			await expect.poll(() => connectedReplies().length, { timeout: 45_000 }).toBe(1)
			const [reply] = connectedReplies()
			expect(reply).toMatchObject({ method: "PATCH", body: { allowed_mentions: { parse: [] } } })
			if (typeof reply?.body !== "object" || reply.body === null || !("content" in reply.body)) {
				throw new Error("The reply did not contain a message.")
			}
			expect(reply.body.content).toContain(issueTitle)
			expect(connector.calls).toMatchObject([
				{ tool: "get_issue", arguments: { id: String(openedIssue.number) }, token: connectorToken },
			])
			const channelRuns = await api.apiJson<{
				readonly data: ReadonlyArray<{ readonly session_id: string }>
			}>(`/v1/automation_runs?automation_id=${connectedAutomation.id}`)
			expect(channelRuns.body.data).toHaveLength(1)
			const [connectedRun] = channelRuns.body.data
			if (connectedRun === undefined) {
				throw new Error("The channel did not start a run.")
			}
			expect(JSON.stringify(await api.listAllEvents(connectedRun.session_id))).not.toContain(
				connectorToken,
			)
		} finally {
			githubReply.resolve()
			await installed?.close()
			await githubEmulator?.close()
			await worker?.stop()
			await issueConnector?.close()
			await provider.close()
			await discord.close()
		}
	},
)
