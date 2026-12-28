import { createHmac, randomBytes } from "node:crypto"
import type { AutomationRunResource, InboundBindingPage } from "@checkfu/sdk/Api"
import { MAX_AUTOMATION_STORED_OUTPUT_BYTES } from "@checkfu/sdk/Schemas"
import type { JsonObject } from "effect/Schema"
import { expect, it } from "vitest"
import { signedWebhookHeaders } from "./AutomationTriggerFixtures.ts"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { startGitHubEmulator } from "./GitHubEmulator.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, stripAnsi } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const startInbound = (providerUrl: string, signal: AbortSignal, stage?: string) =>
	startAlchemyDev(providerUrl, providerUrl, stage, {
		oauthProviderUrl: providerUrl,
		signal,
		fixture: {
			config: "apps/api/test/workerd/InboundFixture.stack.ts",
			stack: "InboundFixture",
			worker: "ApiWorker",
			harness: true,
		},
	})

const automationCreator =
	(api: ReturnType<typeof piSessionHelpers>) => async (key: string, body: JsonObject) => {
		const created = await api.apiJson<{ readonly id: string }>("/v1/automations", {
			method: "POST",
			headers: { "idempotency-key": key },
			body,
		})
		expect([201, 202], JSON.stringify(created.body)).toContain(created.status)
		return api.pollResourceReady<{ readonly id: string }>(`/v1/automations/${created.body.id}`)
	}

const fixtureSigningSecret = (source: string) =>
	(source === "paddle" ? "pdl_ntfset_" : "whsec_") + randomBytes(32).toString("base64")

const endpointWebhookDefinitions = [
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

const nativeWebhookSender = (
	url: string,
	definition: (typeof endpointWebhookDefinitions)[number],
	signal: AbortSignal,
) => {
	const { source, event } = definition
	return (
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
		return fetch(url, { method: "POST", body, headers, signal })
	}
}

it(
	"fires a single-Agent Automation once from each native webhook",
	{ timeout: 480_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const provider = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: "Echo: " + request.lastUserText,
			inputTokens: 12,
			outputTokens: 8,
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startInbound(provider.baseUrl, signal)
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const agent = await api.createResource("/v1/agents", {
				name: "Webhook fixture agent",
				model: TEST_MODEL,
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

			const install = (id: string, secret: string) =>
				api.apiFetch(`${bindings}/${id}/signing_secret`, {
					method: "PUT",
					body: { signing_secret: secret },
					signal,
				})
			const sessions = new Set<string>()
			for (const definition of endpointWebhookDefinitions) {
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
				const deliver = nativeWebhookSender(baseUrl + binding.path, definition, signal)
				expect((await deliver(firstSecret)).status).toBe(401)
				expect((await install(binding.id, "invalid_secret_value")).status).toBe(400)
				expect((await install(binding.id, firstSecret)).status).toBe(200)
				expect(await (await deliver(firstSecret, ignored)).json()).toEqual({ status: "ignored" })
				expect((await install(binding.id, replacement)).status).toBe(200)
				expect((await deliver(firstSecret)).status).toBe(401)
				const id = "evt_" + randomBytes(12).toString("hex")
				const original = await deliver(replacement, event, id)
				const replay = await deliver(replacement, event, id)
				expect([original.status, replay.status]).toEqual([200, 200])
				const receipt = (await original.json()) as { readonly run_id: string }
				expect(await replay.json()).toEqual(receipt)
				const session = await api.runSession(receipt.run_id)
				sessions.add(session)
				await api.waitForSession(
					session,
					(session) => session.status === "idle" && session.turn === 1,
				)
			}

			const history = () =>
				api.apiJson<{
					readonly data: ReadonlyArray<{
						session_id: string
					}>
				}>(`/v1/automation_runs?automation_id=${automation.id}`, { signal })
			expect(sessions.size).toBe(endpointWebhookDefinitions.length)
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
			expect(provider.requests).toHaveLength(endpointWebhookDefinitions.length)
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
				endpointWebhookDefinitions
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
	"fires catalog webhooks only for the signed account and within the configured freshness window",
	{ timeout: 480_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const provider = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Received the form",
			inputTokens: 12,
			outputTokens: 8,
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				oauthProviderUrl: provider.baseUrl,
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/CatalogPollingFixture.stack.ts",
					stack: "CatalogPollingFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const { baseUrl } = worker
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const agent = await api.createResource("/v1/agents", {
				name: "Catalog webhook fixture",
				model: TEST_MODEL,
			})
			const environment = await api.createResource("/v1/environments", {
				name: "Catalog webhook environment",
			})
			const automation = await automationCreator(api)(crypto.randomUUID(), {
				name: "Typeform Automation",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Review the form" }] },
				],
			})
			const { status, body: binding } = await api.apiJson<{
				readonly id: string
				readonly path: string
			}>("/v1/inbound_bindings", {
				method: "POST",
				body: {
					type: "webhook",
					catalog_source: "typeform",
					event: "form_response",
					source_account: "fixture-form",
					automation_id: automation.id,
				},
				signal,
			})
			expect(status, JSON.stringify(binding)).toBe(201)
			const secret = randomBytes(32).toString("base64")
			const endpoint = `/v1/inbound_bindings/${binding.id}`
			expect(
				(
					await api.apiFetch(endpoint + "/signing_secret", {
						method: "PUT",
						body: { signing_secret: secret },
						signal,
					})
				).status,
			).toBe(200)
			const deliver = (form_id: string) => {
				const body = JSON.stringify({
					event_id: "typeform-event-fixture",
					event_type: "form_response",
					form_response: { form_id },
				})
				const signature = createHmac("sha256", secret).update(body).digest("base64")
				return fetch(baseUrl + binding.path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"typeform-signature": `sha256=${signature}`,
					},
					body,
					signal,
				})
			}
			expect(await (await deliver("another-form")).json()).toEqual({ status: "ignored" })
			const accepted = await deliver("fixture-form")
			expect(accepted.status).toBe(200)
			const receipt = (await accepted.json()) as { readonly run_id: string }
			expect(await (await deliver("fixture-form")).json()).toEqual(receipt)
			await api.waitForSession(
				await api.runSession(receipt.run_id),
				(session) => session.status === "idle" && session.turn === 1,
			)
			expect(provider.requests).toHaveLength(1)
			expect((await api.apiFetch(endpoint, { method: "DELETE", signal })).status).toBe(200)
			expect((await deliver("fixture-form")).status).toBe(404)

			const owner = "9223372036854775807"
			const neighboringOwner = "9223372036854775806"
			const timedInput = {
				type: "webhook",
				catalog_source: "goto-webinar",
				event: "registrant.joined",
				automation_id: automation.id,
			}
			const timedPath = "/v1/inbound_bindings"
			expect(
				(await api.apiFetch(timedPath, { method: "POST", body: timedInput, signal })).status,
			).toBe(400)
			const timedBinding = await api.createResource<{ id: string; path: string }>(timedPath, {
				...timedInput,
				source_account: owner,
			})
			expect(
				(
					await api.apiFetch(`${timedPath}/${timedBinding.id}/signing_secret`, {
						method: "PUT",
						body: { signing_secret: secret },
						signal,
					})
				).status,
			).toBe(200)
			const deliverTimed = (organizer: string, offset = 0) => {
				const timestamp = String(Date.now() + offset)
				const signed = `{"eventName":"registrant.joined","eventKey":"timed-event","webinarCreatorKey":${organizer}}`
				const signature = createHmac("sha256", secret)
					.update(timestamp + ":" + signed)
					.digest("base64")
				return fetch(baseUrl + timedBinding.path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-webhook-signature-timestamp": timestamp,
						"x-webhook-signature": signature,
					},
					body: signed,
					signal,
				})
			}
			expect((await deliverTimed(owner, -301_000)).status).toBe(401)
			expect((await deliverTimed(owner, 310_000)).status).toBe(401)
			expect(await (await deliverTimed(neighboringOwner)).json()).toEqual({ status: "ignored" })
			expect(provider.requests).toHaveLength(1)
			const timely = await deliverTimed(owner)
			expect(timely.status).toBe(200)
			const timedReceipt = (await timely.json()) as { readonly run_id: string }
			expect(await (await deliverTimed(owner)).json()).toEqual(timedReceipt)
			await api.waitForSession(
				await api.runSession(timedReceipt.run_id),
				(session) => session.status === "idle" && session.turn === 1,
			)
			expect(provider.requests).toHaveLength(2)
		} finally {
			await worker?.stop()
			await provider.close()
		}
	},
)

it(
	"fires each added native webhook once with its own imported secret",
	{ timeout: 480_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const worker = await startInbound("http://127.0.0.1:1", signal)
		try {
			const api = piSessionHelpers({
				baseUrl: () => worker.baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const agent = await api.createResource("/v1/agents", {
				name: "Webhook workflow agent",
				model: TEST_MODEL,
			})
			const environment = await api.createResource("/v1/environments", {
				name: "Webhook workflow environment",
			})
			const automation = await automationCreator(api)(crypto.randomUUID(), {
				name: "Native webhook workflows",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Review event" }] },
				],
				start: "done",
				nodes: { done: { type: "end", result: "{{trigger.event}} {{trigger.body.data.marker}}" } },
			})
			const bindings = "/v1/inbound_bindings"
			const define = (type: string, event: string) =>
				api.apiJson<{ readonly id: string; readonly path: string }>(bindings, {
					method: "POST",
					body: { type, event, automation_id: automation.id },
					signal,
				})

			const install = (id: string, secret: string) =>
				api.apiFetch(`${bindings}/${id}/signing_secret`, {
					method: "PUT",
					body: { signing_secret: secret },
					signal,
				})
			for (const definition of endpointWebhookDefinitions) {
				const { source, event, ignored } = definition
				expect((await define(source, "invalid.event")).status).toBe(400)
				const { status, body: binding } = await define(source, event)
				expect(status, JSON.stringify(binding)).toBe(201)
				expect(binding).not.toHaveProperty("signing_secret")
				const firstSecret = fixtureSigningSecret(source)
				const replacement = fixtureSigningSecret(source)
				const deliver = nativeWebhookSender(worker.baseUrl + binding.path, definition, signal)
				expect((await deliver(firstSecret)).status).toBe(401)
				expect((await install(binding.id, "invalid_secret_value")).status).toBe(400)
				expect((await install(binding.id, firstSecret)).status).toBe(200)
				expect(await (await deliver(firstSecret, ignored)).json()).toEqual({ status: "ignored" })
				expect((await install(binding.id, replacement)).status).toBe(200)
				expect((await deliver(firstSecret)).status).toBe(401)
				const id = "evt_" + randomBytes(12).toString("hex")
				const original = await deliver(replacement, event, id)
				const replay = await deliver(replacement, event, id)
				expect([original.status, replay.status]).toEqual([200, 200])
				expect(await replay.json()).toEqual(await original.json())
			}

			const history = () =>
				api.apiJson<{
					readonly data: ReadonlyArray<{
						status: string
						result: string
						session_id: string | null
					}>
				}>(`/v1/automations/${automation.id}/runs`, { signal })
			await expect.poll(history, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: {
					data: endpointWebhookDefinitions.toReversed().map(({ source, event }, index) => ({
						run: endpointWebhookDefinitions.length - index,
						status: "succeeded",
						result: `${event} ${source}`,
						session_id: null,
						incoming: { source, event },
					})),
				},
			})
			const endpoints = await api.apiJson<typeof InboundBindingPage.Encoded>(bindings, { signal })
			expect(
				endpoints.body.data
					.map(({ type, event, needs_signing_secret }) => ({
						type,
						event,
						needs_signing_secret,
					}))
					.toSorted((left, right) => left.type.localeCompare(right.type)),
			).toEqual(
				endpointWebhookDefinitions
					.map(({ source, event }) => ({ type: source, event, needs_signing_secret: false }))
					.toSorted((left, right) => left.type.localeCompare(right.type)),
			)
		} finally {
			await worker.stop()
		}
	},
)

it(
	"runs configured automations from signed webhooks and rotates credentials through installed clients",
	{
		tags: ["acceptance"],
		timeout: 480_000,
	},
	async ({ signal }) => {
		const githubReply = Promise.withResolvers<void>()
		let holdNextReply = false
		const provider = await startFakeOpenAIResponsesServer(async (request) => {
			if (holdNextReply) {
				holdNextReply = false
				await githubReply.promise
			}
			const issue = request.lastUserText.match(/(?:^|\s)Read issue ([1-9][0-9]*)\.$/u)?.[1]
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
			worker = await startInbound(provider.baseUrl, signal)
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
				model: TEST_MODEL,
			})
			const env = await api.createResource<{ readonly id: string }>("/v1/environments", {
				name: "Inbound environment",
			})
			const createAutomation = automationCreator(api)
			const storedOutput = { total: 15, report: "é".repeat(1300) }
			const storedJson = JSON.stringify(storedOutput)
			const transform = await createAutomation("workflow-transform-fixture", {
				name: "Transform incoming data",
				agent: agent.id,
				environment_id: env.id,
				initial_events: [{ type: "user.message", content: [{ type: "text", text: "Transform." }] }],
				start: "transform",
				nodes: {
					transform: {
						type: "code",
						timeout: 1,
						script: `if (typeof fetch !== "undefined" || typeof require !== "undefined") throw new Error("Unexpected globals")
if (trigger.body.items === "stored") return ${storedJson}
if (trigger.body.items === "oversized") return "é".repeat(${MAX_AUTOMATION_STORED_OUTPUT_BYTES / 2})
if (trigger.body.items === "store") {
  store("large", "é".repeat(140000))
  return { total: 0 }
}
if (trigger.body.items === "timeout") while (true) {}
if (!Array.isArray(trigger.body.items)) throw new Error("An array is required")
return { total: trigger.body.items.reduce((a, b) => a + b, 0) }`,
						then: { out: "result", error: "invalid" },
					},
					result: { type: "end", result: "Total {{nodes.transform.output.total}}" },
					invalid: { type: "end", result: "Invalid input" },
				},
			})
			for (const [items, result, error] of [
				[[2, 5, 8], "Total 15", null],
				["stored", "Total 15", null],
				[null, "Invalid input", "code_failed"],
				["oversized", "Invalid input", "code_result_too_large"],
				["store", "Invalid input", "code_failed"],
				["timeout", "Invalid input", "code_timeout"],
				[[1, 2], "Total 3", null],
			] as const) {
				const queued = await api.apiJson<{ readonly id: string }>(
					`/v1/automations/${transform.id}/run_with_input`,
					{ method: "POST", body: { input: { items } } },
				)
				expect(queued.status).toBe(201)
				const read = () =>
					api.apiJson<typeof AutomationRunResource.Encoded>(`/v1/automation_runs/${queued.body.id}`)
				await expect.poll(read, { timeout: 30_000 }).toMatchObject({
					status: 200,
					body: { status: "succeeded" },
				})
				const { body } = await read()
				expect(body, JSON.stringify(body.steps)).toMatchObject({
					session_id: null,
					result,
					steps: [
						error === null
							? { node: "transform", exit: "out" }
							: { node: "transform", exit: "error", error: { type: error } },
						{ type: "end" },
					],
				})
				if (items === "stored") {
					expect(body.steps?.[0]?.stored_output).toMatchObject({
						size_bytes: Buffer.byteLength(storedJson),
					})
					expect(
						await api.apiJson(`/v1/automation_runs/${queued.body.id}/steps/1/output`),
					).toMatchObject({
						status: 200,
						body: { output: storedOutput },
					})
				}
			}
			const automation = await createAutomation("inbound-automation-fixture", {
				name: "External deliveries",
				agent: agent.id,
				environment_id: env.id,
				initial_events: [
					{
						type: "user.message",
						content: [{ type: "text", text: "@everyone fixture{{trigger.body.message}}" }],
					},
				],
				start: "filter",
				nodes: {
					filter: {
						type: "if",
						cases: [
							{
								when: { all: [{ value: "{{trigger.body.event}}", op: "equals", to: "ignored" }] },
								then: null,
							},
						],
						else: "agent",
					},
					agent: { type: "agent" },
				},
			})
			const bindings = "/v1/inbound_bindings"
			const post = (path: string, body: string, headers: HeadersInit) =>
				fetch(baseUrl + path, { method: "POST", body, headers, signal })
			const revoke = async (id: string) => {
				expect((await api.apiFetch(`${bindings}/${id}`, { method: "DELETE" })).status).toBe(200)
			}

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
				automation_status: "active",
				id: firstId,
				path: `/v1/incoming/${firstId}`,
				type: "linear",
				source_account: "32bf886a-8150-460a-b5ba-5e2873e83606",
				needs_signing_secret: true,
				automation_id: automation.id,
				event: "Issue.create",
				metadata: {},
				created_at: first.data[0]?.created_at,
				updated_at: first.data[0]?.created_at,
			})
			expect(typeof first.data[0]?.created_at).toBe("string")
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
			const input = '{ "event": "example", "message": " from webhook" }\n'
			const deliveryId = "source:delivery_42"
			const delivery = (timestamp: number, body = input, messageId = deliveryId) =>
				signedWebhookHeaders(webhook.signing_secret, messageId, timestamp, body)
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
			const result = (await accepted.json()) as { readonly run_id: string }
			expect(Object.keys(result)).toEqual(["run_id"])
			expect(await duplicate.json()).toEqual(result)
			const resultSession = await api.runSession(result.run_id)
			await api.waitForSession(
				resultSession,
				(session) => session.status === "idle" && session.turn === 1,
				60_000,
				signal,
			)
			await expect
				.poll(() => api.apiJson(`/v1/automation_runs/${result.run_id}`), { timeout: 30_000 })
				.toMatchObject({
					status: 200,
					body: { id: result.run_id, session_id: resultSession, automation_id: automation.id },
				})
			expect(provider.requests).toHaveLength(1)
			expect(provider.requests[0]?.lastUserText).toBe("@everyone fixture from webhook")
			const savedDelivery = await api.apiJson(`/v1/automation_runs/${result.run_id}/delivery`)
			expect(savedDelivery).toMatchObject({
				status: 200,
				body: {
					source: "webhook",
					event: null,
					body: { event: "example", message: " from webhook" },
				},
			})
			const ignored = '{"event":"ignored"}'
			const skip = await post(webhook.path, ignored, delivery(seconds, ignored, "ignored-delivery"))
			expect(skip.status).toBe(200)
			const skipped = JSON.parse(await skip.text()) as typeof result
			expect(Object.keys(skipped)).toEqual(["run_id"])
			await expect
				.poll(() => api.apiJson(`/v1/automation_runs/${skipped.run_id}`), { timeout: 30_000 })
				.toMatchObject({
					status: 200,
					body: {
						status: "skipped",
						session_id: null,
						steps: [{ node: "filter", exit: "case_1" }],
					},
				})
			expect(provider.requests).toHaveLength(1)
			expect((await api.apiFetch(`${bindings}/${webhook.id}`, { method: "DELETE" })).status).toBe(
				200,
			)
			const revokedWebhook = await post(webhook.path, input, signed)
			expect(revokedWebhook.status).toBe(404)
			expect(await revokedWebhook.json()).toEqual({ error: "Inbound endpoint not found." })

			const listRuns = () =>
				api.apiJson<{
					readonly data: ReadonlyArray<
						Pick<typeof AutomationRunResource.Encoded, "id" | "first_turn"> & {
							readonly session_id: string
						}
					>
				}>(`/v1/automation_runs?automation_id=${automation.id}&status=started`)
			const listed = await listRuns()
			expect(listed.body.data.map((run) => run.session_id)).toEqual([resultSession])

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
				.toBe(2)
			const runFromIssue = (runs: Awaited<ReturnType<typeof listRuns>>) =>
				runs.body.data.find((run) => listed.body.data.every((previous) => previous.id !== run.id))
			await expect
				.poll(async () => runFromIssue(await listRuns()), { timeout: 20_000 })
				.toMatchObject({ first_turn: { status: "running" } })
			const githubRun = runFromIssue(await listRuns())
			if (githubRun === undefined) {
				throw new Error("Checkfu did not start a run for the emulated issue.")
			}
			await expect.poll(() => provider.requests.length, { timeout: 20_000 }).toBe(2)
			const beforeRedelivery = (await listRuns()).body.data
			expect(await emulatedGitHub.redeliver(firstIssueDelivery.id)).toMatchObject({
				status_code: 200,
			})
			expect((await listRuns()).body.data).toEqual(beforeRedelivery)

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
			expect(provider.requests).toHaveLength(2)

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
			).toBe(200)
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
			expect((await notionPost({ verification_token: token })).status).toBe(401)
			expect((await api.apiJson(setupPath)).body).toEqual({ status: "awaiting_challenge" })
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
			).toBe(200)
			expect((await api.apiJson(setupPath)).body).toEqual({ status: "ready" })
			expect((await api.apiJson(`${bindings}/${notion.id}`)).body).toMatchObject({
				id: notion.id,
				type: "notion",
				metadata: {},
			})
			expect(
				await (await notionPost({ ...notionEvent, workspace_id: anotherAccount })).json(),
			).toEqual({ status: "ignored" })

			const listing = await api.apiJson<{
				readonly data: ReadonlyArray<{ readonly id: string; readonly type: string }>
			}>(bindings)
			expect(listing.status).toBe(200)
			expect(listing.body.data.map(({ type }) => type).sort()).toEqual([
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
				const run = (await first.json()) as { readonly run_id: string }
				expect(await again.json()).toEqual(run)
				const runSession = await api.runSession(run.run_id)
				await api.waitForSession(
					runSession,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const events = JSON.stringify(await api.listAllEvents(runSession))
				expect(events.includes(issueId)).toBe(type === "linear")
				expect(events.includes(`Notion page ID: ${notionPage}`)).toBe(type === "notion")
				expect(events).not.toContain(notionEvent.data.title)
				expect(events).not.toContain(privateIssueText)
			}
			expect(provider.requests).toHaveLength(4)
			expect((await listRuns()).body.data).toHaveLength(4)
			const rotated = randomBytes(32).toString("base64url")
			expect(
				(await api.apiFetch(linearSecretPath, { method: "PUT", body: { signing_secret: rotated } }))
					.status,
			).toBe(200)
			expect((await linearPost(Date.now())).status).toBe(401)
			expect((await linearPost(Date.now(), rotated)).status).toBe(200)
			const otherOrganization = await linearPost(
				Date.now(),
				rotated,
				issueId,
				"another-organization",
			)
			expect(await otherOrganization.json()).toEqual({ status: "ignored" })
			expect((await listRuns()).body.data).toHaveLength(4)
			const malformed = "x".repeat(36)
			const withoutContext = await linearPost(Date.now(), rotated, malformed)
			expect(withoutContext.status).toBe(200)
			const { run_id } = (await withoutContext.json()) as { readonly run_id: string }
			const session_id = await api.runSession(run_id)
			await api.waitForSession(
				session_id,
				(session) => session.status === "idle" && session.turn === 1,
			)
			const safeEvents = JSON.stringify(await api.listAllEvents(session_id))
			expect(safeEvents).not.toContain(malformed)
			expect(safeEvents).not.toContain("Linear issue ID")
			expect((await api.apiFetch(`${bindings}/${notion.id}`, { method: "DELETE" })).status).toBe(
				200,
			)
			expect((await notionPost(notionEvent)).status).toBe(404)

			installed = await installCodingClients()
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
				const earlier = await api.runSession(
					((await first.json()) as { readonly run_id: string }).run_id,
				)
				await api.waitForSession(
					earlier,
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
				const receipt = (await current.json()) as { readonly run_id: string }
				expect(await replay.json()).toEqual(receipt)
				const receiptSession = await api.runSession(receipt.run_id)
				expect(receiptSession).not.toBe(earlier)
				await api.waitForSession(
					receiptSession,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const history = JSON.stringify(await api.listAllEvents(receiptSession))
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
				model: TEST_MODEL,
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
			const connectedLinear = await consumers.createInboundBinding("sdk", {
				type: "linear",
				automation_id: connectedAutomation.id,
				organization_id: account,
				event: "Issue.create",
			})
			await consumers.setInboundSigningSecret("sdk", connectedLinear.id, token)
			const incomingIssue = crypto.randomUUID()
			const delivered = await signedPost(
				connectedLinear.path,
				{
					type: "Issue",
					action: "create",
					webhookTimestamp: Date.now(),
					organizationId: account,
					data: { id: incomingIssue, description: privateIssueText },
				},
				token,
				"linear-signature",
				"",
			)
			expect(delivered.status, await delivered.clone().text()).toBe(200)
			const contextualSession = await api.runSession(
				((await delivered.json()) as { readonly run_id: string }).run_id,
			)
			await api.waitForSession(
				contextualSession,
				(state) => state.status === "idle" && state.turn === 1,
			)
			expect((await api.apiJson(`/v1/sessions/${contextualSession}`)).body).toMatchObject({
				vault_ids: [vault.id],
				mcp_server_credentials: [{ mcp_server_name: "issues", credential_id: credential.id }],
			})
			expect(connector.calls).toMatchObject([
				{ tool: "get_issue", arguments: { id: String(openedIssue.number) }, token: connectorToken },
			])
			const expectedIssueContext = `Linear issue ID: ${incomingIssue}`
			const contextualHistory = await api.listAllEvents(contextualSession)
			expect(
				contextualHistory
					.filter((event) => event.type === "user.message")
					.map((event) => event.content?.map(({ text }) => text).join("\n")),
			).toEqual([
				expect.stringContaining(expectedIssueContext),
				`Read issue ${openedIssue.number}.`,
			])
			expect(JSON.stringify(contextualHistory)).not.toContain(privateIssueText)
			expect(JSON.stringify(contextualHistory)).not.toContain(connectorToken)
			expect(provider.requests.at(-1)?.lastUserText).toContain(expectedIssueContext)
			expect(provider.requests.at(-1)?.lastUserText).not.toContain(privateIssueText)
		} finally {
			githubReply.resolve()
			await installed?.close()
			await githubEmulator?.close()
			await worker?.stop()
			await issueConnector?.close()
			await provider.close()
		}
	},
)

it(
	"still accepts a signed webhook after its one-time schedule fires",
	{ timeout: 240_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const provider = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "unused" }))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startInbound(provider.baseUrl, signal)
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const { id } = await automationCreator(api)("scheduled-webhook", {
				name: "Scheduled webhook",
				start: "done",
				nodes: { done: { type: "end", result: "ok" } },
			})
			const path = `/v1/automations/${id}`
			const binding = await api.createResource<{
				id: string
				path: string
				signing_secret: string
			}>("/v1/inbound_bindings", { type: "webhook", automation_id: id })
			const at = new Date(Date.now() + 5000).toISOString()
			const edited = await api.apiJson(path, {
				method: "POST",
				body: { schedule: { type: "once", at } },
				signal,
			})
			expect(edited.status, JSON.stringify(edited.body)).toBe(200)
			await expect
				.poll(() => api.apiJson(`${path}/runs/1`, { signal }), { timeout: 40_000 })
				.toMatchObject({
					status: 200,
					body: { status: "succeeded", trigger: { type: "schedule", scheduled_at: at } },
				})
			const deliver = (key: string) =>
				fetch(baseUrl + binding.path, {
					method: "POST",
					body: "{}",
					headers: signedWebhookHeaders(
						binding.signing_secret,
						key,
						Math.floor(Date.now() / 1000),
						"{}",
					),
					signal,
				})
			const first = await deliver("after-schedule")
			expect(first.status, await first.clone().text()).toBe(200)
			const receipt: unknown = await first.json()
			expect(await (await deliver("after-schedule")).json()).toEqual(receipt)
			const second = await api.apiJson<{ id: string }>(`${path}/runs/2`, { signal })
			expect(second.status).toBe(200)
			expect(receipt).toEqual({ run_id: second.body.id })
			expect((await api.apiJson(path, { signal })).body).toMatchObject({
				status: "active",
				upcoming_runs_at: [],
				triggers: { incoming: [{ id: binding.id }] },
			})
			expect((await api.apiJson(`${path}/pause`, { method: "POST", signal })).status).toBe(200)
			expect((await deliver("manual-pause")).status).toBe(409)
			expect(
				(await api.apiFetch(`/v1/inbound_bindings/${binding.id}`, { method: "DELETE" })).status,
			).toBe(200)
		} finally {
			await worker?.stop()
			await provider.close()
		}
	},
)
