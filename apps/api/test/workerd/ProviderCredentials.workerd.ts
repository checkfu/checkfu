import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { ModelRequestUsage } from "@checkfu/sdk/ModelUsageLedger"
import { ProviderCredentialId, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import type { AgentHarness, ProviderCredentialProvider } from "@checkfu/sdk/Schemas"
import { once } from "node:events"
import { createServer } from "node:http"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { pipeline } from "node:stream/promises"
import { FIREWORKS_MODELS } from "@earendil-works/pi-ai/providers/fireworks.models"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import { storedDatabases } from "./StoredDatabases.ts"
import type { Json } from "./StoredDatabases.ts"
import {
	TEST_CUSTOM_API_KEY,
	stageAlchemyDirectory,
	startAlchemyDev,
	stripAnsi,
	userMessage,
} from "./WorkerdStack.ts"
import { OTHER_TEST_MODEL, TEST_MODEL } from "./TestModel.ts"

const startProviderWorker = (
	baseUrl: string,
	signal?: AbortSignal,
	harnesses?: {
		readonly custodyUrl: string
		readonly fallbackMessagesUrl: string
	},
	stage?: string,
) =>
	startAlchemyDev(baseUrl, baseUrl, stage, {
		canonicalOpenAI: true,
		oauthProviderUrl: harnesses?.custodyUrl ?? baseUrl + "/responses",
		...(harnesses === undefined
			? {}
			: {
					anthropicBaseUrl: harnesses.fallbackMessagesUrl,
					openRouterBaseUrl: harnesses.fallbackMessagesUrl,
					compatibleGatewayBaseUrl: harnesses.fallbackMessagesUrl,
				}),
		...(signal === undefined ? {} : { signal }),
		fixture: {
			config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
			stack: "ProviderCredentialsFixture",
			worker: "ApiWorker",
			harness: true,
		},
	})

// The fixture starts McpWorker after ApiWorker reports ready, so wait for its address.
const mcpAddress = async (logs: ReadonlyArray<string>) => {
	const find = () =>
		stripAnsi(logs.join("")).match(/\[McpWorker\] ready at (http:\/\/[^\s]+)/u)?.[1]
	await expect.poll(find, { timeout: 60_000 }).toBeDefined()
	return find()
}

const openAIEndpoint = "https://api.openai.com/v1/responses"
const anthropicEndpoint = "https://api.anthropic.com/v1/messages"
const openRouterResponsesEndpoint = "https://openrouter.ai/api/v1/responses"
const openRouterMessagesEndpoint = "https://openrouter.ai/api/v1/messages"
const openRouterChatEndpoint = "https://openrouter.ai/api/v1/chat/completions"
const catalogEndpoint = "https://api.x.ai/v1/responses"
const catalogModel = "grok-4.3"
const describedBaseUrl = "https://llm.described-fixture.example/v1"
const describedEndpoint = `${describedBaseUrl}/responses`
const describedModel = "any-model-the-vendor-names"
const rejectedCredentialPrefix = "rejected-model-credential-"
// An indexed provider: saved by ID with a key, run at the address the index names.
const savedProvider = "fireworks-ai"
const savedChatEndpoint = "https://api.fireworks.ai/inference/v1/chat/completions"
const savedModel = Object.values(FIREWORKS_MODELS).find(
	({ api, cost }) => api === "openai-completions" && cost.input > 0 && cost.output > 0,
)
// A model step names its model `provider/model`, so it runs on a provider whose names fit that.
const workflowChatEndpoint = "https://api.groq.com/openai/v1/chat/completions"
const workflowModel = "a-chat-model-the-provider-names"
const workflowReply = "The saved provider answered the step."
const streamOf = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ stream: Schema.Literal(true) })),
)
const isStreamed = (body: string) => Option.isSome(streamOf(body))

const startCustodyProxy = async (openAIUrl: string, messagesUrl: string) => {
	const targets = new Map([
		[openAIEndpoint, `${openAIUrl}/responses`],
		[openRouterResponsesEndpoint, `${openAIUrl}/responses`],
		[anthropicEndpoint, `${messagesUrl}/v1/messages`],
		[`${anthropicEndpoint}?beta=true`, `${messagesUrl}/v1/messages`],
		[openRouterMessagesEndpoint, `${messagesUrl}/api/v1/messages`],
		[`${openRouterMessagesEndpoint}?beta=true`, `${messagesUrl}/api/v1/messages`],
		[openRouterChatEndpoint, `${messagesUrl}/api/v1/chat/completions`],
		[describedEndpoint, `${openAIUrl}/responses`],
		[catalogEndpoint, `${openAIUrl}/responses`],
		[savedChatEndpoint, `${messagesUrl}/api/v1/chat/completions`],
	])
	const calls: Array<{
		readonly url: string | undefined
		readonly authorization: string | undefined
		readonly apiKey: string | ReadonlyArray<string> | undefined
		readonly body: string
	}> = []
	// Saving a key reads the provider's model list once to check it (#2228); kept apart from turns.
	const keyChecks: Array<{
		readonly url: string | undefined
		readonly authorization: string | undefined
		readonly apiKey: string | ReadonlyArray<string> | undefined
	}> = []
	const server = createServer((request, response) => {
		void (async () => {
			const endpoint = request.headers["x-fixture-provider-url"]
			const url = typeof endpoint === "string" ? endpoint : undefined
			const target = url === undefined ? undefined : targets.get(url)
			const authorization = request.headers.authorization
			const apiKey = request.headers["x-api-key"]
			const body = await text(request)
			if (request.method === "GET" && url?.split("?")[0]?.endsWith("/models") === true) {
				keyChecks.push({ url, authorization, apiKey })
				if (url === `${describedBaseUrl}/models`) {
					response
						.writeHead(200, { "content-type": "application/json" })
						.end(JSON.stringify({ data: [{ id: describedModel }] }))
					return
				}
				response.writeHead(404).end()
				return
			}
			calls.push({ url, authorization, apiKey, body })
			// A workflow model step reads one whole reply; a turn streams its reply.
			if (url === workflowChatEndpoint && !isStreamed(body)) {
				response.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						choices: [{ finish_reason: "stop", message: { content: workflowReply } }],
						usage: { prompt_tokens: 8, completion_tokens: 3 },
					}),
				)
				return
			}
			if (request.method !== "POST" || target === undefined) {
				response.writeHead(404).end()
				return
			}
			if (authorization?.startsWith(`Bearer ${rejectedCredentialPrefix}`)) {
				response
					.writeHead(401, { "content-type": "application/json" })
					.end(JSON.stringify({ error: { message: `Private diagnostic for ${authorization}` } }))
				return
			}
			const upstream = await fetch(target, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(authorization === undefined ? {} : { authorization }),
					...(typeof apiKey === "string" ? { "x-api-key": apiKey } : {}),
				},
				body,
			})
			response.writeHead(upstream.status, {
				"content-type": upstream.headers.get("content-type") ?? "application/json",
			})
			if (upstream.body === null) {
				response.end()
			} else {
				await pipeline(upstream.body, response)
			}
		})().catch(() => {
			if (!response.headersSent) {
				response.writeHead(502)
			}
			response.end()
		})
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Credential fixture did not bind an HTTP port")
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		calls,
		keyChecks,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
				server.closeAllConnections()
			}),
	}
}

const openRouterModel = "openrouter/openai/gpt-4o-mini"
const anthropicWireModel = "claude-sonnet-4-6"
const anthropicModel = `anthropic/${anthropicWireModel}`
const credentialHarnesses = {
	pi: { provider: "openai", model: TEST_MODEL, endpoint: openAIEndpoint },
} satisfies Record<
	AgentHarness,
	{
		readonly provider: ProviderCredentialProvider
		readonly model: string
		readonly endpoint: string
	}
>

const saveProviderCredential = async (
	api: ReturnType<typeof piSessionHelpers>,
	body: {
		readonly provider: ProviderCredentialProvider
		readonly display_name: string
		readonly key: string
	},
) => {
	const saved = await api.apiFetch("/v1/provider_credentials", { method: "POST", body })
	const text = await saved.text()
	expect(saved.status, text).toBe(201)
	expect(text).not.toContain(body.key)
	const { id } = JSON.parse(text) as { readonly id: string }
	return { id: ProviderCredentialId.make(id), path: `/v1/provider_credentials/${id}` }
}

const credentialReply = "The saved credential was used."
const budgetWritePrompt = (harness: AgentHarness) => `Write the budget report for ${harness}.`
const budgetContinuePrompt = (harness: AgentHarness) =>
	`Continue after raising the budget for ${harness}.`
const unpricedPrompt = "Review the titles without reporting token counts."
const resumeAfterUnpricedPrompt = "Review the remaining titles with no spend limit."
const budgetFile = "budget-report.txt"
const budgetWrite = {
	id: "toolu_budget_write",
	tool: "write",
	input: { path: `/mnt/session/outputs/${budgetFile}`, content: "Reading list complete.\nCafé." },
}
const includesBudgetWrite = (contains: (prompt: string) => boolean) =>
	AGENT_HARNESSES.some(
		(harness) => contains(budgetWritePrompt(harness)) && !contains(budgetContinuePrompt(harness)),
	)
const carried = {
	file: "/mnt/session/outputs/berth.txt",
	code: "GUAVA-3",
	save: "Save the berth code.",
	read: "What is in the berth file?",
}
const delegatePrompt = "Ask the reader to check the note on the saved provider."
const delegatedTask = "Check the note and report what it says."
const delegate = {
	name: "saved-provider-reader",
	callId: "call_delegate_saved_provider",
	waitCallId: "call_wait_saved_provider",
}
const startedSubagent = (output: string) =>
	/Started subagent ([A-Za-z0-9_]+)/u.exec(output)?.[1] ?? ""
const configuredGatewayPrompt = (harness: AgentHarness) =>
	`Confirm the configured gateway route for ${harness}.`

it(
	"uses each agent's chosen key and refuses a revoked key before another request",
	{
		tags: ["acceptance"],
		timeout: 300_000,
	},
	async ({ signal }) => {
		const provider = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: `Echo: ${request.lastUserText}`,
			inputTokens: 17,
			outputTokens: 9,
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startProviderWorker(provider.baseUrl, signal)
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const path = "/v1/provider_credentials"
			expect((await fetch(`${worker.baseUrl}${path}`)).status).toBe(401)
			const environment = await api.createResource<{ readonly id: string }>("/v1/environments", {
				name: "Provider key test",
			})
			const tokenOne = "provider-fixture-one"
			const tokenTwo = "provider-fixture-two"
			const { id: one } = await saveProviderCredential(api, {
				provider: "openai",
				display_name: "Letters",
				key: tokenOne,
			})
			const { id: two } = await saveProviderCredential(api, {
				provider: "openai",
				display_name: "Letters",
				key: tokenTwo,
			})
			let lastSession = ""
			let lastAgent = ""
			for (const id of [one, two]) {
				const agent = await api.createResource<{ readonly id: string }>("/v1/agents", {
					name: id,
					model: { id: TEST_MODEL, provider_credential_id: id },
				})
				const session = await api.createResource<{ readonly id: string }>("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				lastSession = session.id
				lastAgent = agent.id
				const selectRuntime = (model: string) =>
					api.apiFetch(`/v1/sessions/${session.id}/runtime`, {
						method: "POST",
						body: { model },
					})
				const unsupported = await selectRuntime("claude-sonnet-5-5")
				expect(unsupported.status).toBe(400)
				expect(await unsupported.text()).toContain("active provider credential")
				const supported = await selectRuntime(OTHER_TEST_MODEL)
				expect(supported.status, await supported.clone().text()).toBe(200)
				expect(await supported.json()).toMatchObject({
					runtime: { model: { id: OTHER_TEST_MODEL } },
				})
				const reply = await api.replyAfterTurn(session.id, id, 1)
				expect(
					reply,
					JSON.stringify({
						requests: provider.requests.length,
						events: await api.listAllEvents(session.id),
					}),
				).toBe(`Echo: ${id}`)
			}
			expect(provider.requests.map((request) => request.model)).toEqual([
				OTHER_TEST_MODEL,
				OTHER_TEST_MODEL,
			])
			expect(provider.requests.map((request) => request.authorization)).toEqual([
				`Bearer ${tokenOne}`,
				`Bearer ${tokenTwo}`,
			])
			const latest = await api.apiFetch(`/v1/agents/${lastAgent}`, {
				method: "POST",
				body: { model: { id: TEST_MODEL, provider_credential_id: one } },
			})
			expect([200, 202]).toContain(latest.status)
			await expect
				.poll(async () => (await api.apiJson(`/v1/agents/${lastAgent}`)).body)
				.toMatchObject({
					version: 2,
					model: { provider_credential_id: one },
				})
			const versionPath = `/v1/agents/${lastAgent}/versions?limit=1`
			const versions = await api.apiJson<{ readonly next_page: string }>(versionPath)
			expect(versions).toMatchObject({
				status: 200,
				body: {
					data: [{ version: 2, model: { provider_credential_id: one } }],
				},
			})
			expect(typeof versions.body.next_page).toBe("string")
			expect(
				await api.apiJson(`${versionPath}&page=${encodeURIComponent(versions.body.next_page)}`),
			).toMatchObject({
				status: 200,
				body: { data: [{ version: 1, model: { provider_credential_id: two } }], next_page: null },
			})
			expect(await api.apiJson(`/v1/sessions/${lastSession}`)).toMatchObject({
				status: 200,
				body: { agent: { id: lastAgent, version: 1, model: { provider_credential_id: two } } },
			})
			const usagePath = `/v1/sessions/${lastSession}/usage`
			const beforeRevocation = await api.apiJson(usagePath)
			expect(beforeRevocation).toMatchObject({
				status: 200,
				body: { requests_started: 1, requests_settled: 1, unpriced_requests: 0 },
			})
			const receiptsPath = `${usagePath}/requests`
			const receiptsBefore = await api.apiJson(receiptsPath)
			expect(receiptsBefore).toMatchObject({
				status: 200,
				body: { data: [{ turn: 1, status: "settled" }], next_page: null },
			})
			expect(await api.apiJson(`${path}/${two}`, { method: "DELETE" })).toEqual({
				status: 200,
				body: { id: two, type: "provider_credential_deleted" },
			})
			expect((await api.apiFetch(`${path}/${two}`)).status).toBe(404)
			const listed = await api.apiFetch(path)
			expect(await listed.text()).not.toContain(tokenTwo)
			const rejected = await api.apiFetch("/v1/agents", {
				method: "POST",
				body: { name: "Revoked", model: { id: TEST_MODEL, provider_credential_id: two } },
			})
			expect(rejected.status).toBe(400)
			await api.replyAfterTurn(lastSession, "This turn uses a revoked key", 2)
			const events = await api.listAllEvents(lastSession)
			expect(events.filter(({ type }) => type === "session.error")).toMatchObject([
				{
					error: {
						type: "model_credential_unavailable",
						message: `Model credential ${two} is no longer available. Choose an active one for the agent, or for the workspace's default model if the agent uses it, then start a new session or move this one to the new agent version (agent_version in POST /v1/sessions/{session_id}). A session or profile that names an older version still gets the old credential.`,
					},
				},
			])
			expect(await api.apiJson(usagePath)).toEqual(beforeRevocation)
			expect(await api.apiJson(receiptsPath)).toEqual(receiptsBefore)
			expect(provider.requests).toHaveLength(2)
		} finally {
			await worker?.stop()
			await provider.close()
		}
	},
)

it(
	"runs turns on a described provider at its saved address, before and after a restart",
	{
		tags: ["acceptance"],
		timeout: 600_000,
	},
	async ({ signal }) => {
		const provider = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: `Echo: ${request.lastUserText}`,
		}))
		const custody = await startCustodyProxy(provider.baseUrl, provider.baseUrl)
		const harnesses = { custodyUrl: custody.url, fallbackMessagesUrl: provider.baseUrl }
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startProviderWorker(provider.baseUrl, signal, harnesses)
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const environment = await api.createResource<{ readonly id: string }>("/v1/environments", {
				name: "Described provider test",
			})
			const key = "described-provider-fixture-key"
			const definition = {
				name: "Described fixture",
				base_url: describedBaseUrl,
				format: "openai-responses",
				auth: { type: "header", name: "x-api-key" },
			}
			const save = (provider: string, base_url: string) =>
				api.apiFetch("/v1/provider_credentials", {
					method: "POST",
					body: {
						provider,
						display_name: "Described",
						key,
						definition: { ...definition, base_url },
					},
				})
			// The fake listens on loopback, which the public route refuses whatever the scheme.
			for (const address of [provider.baseUrl, provider.baseUrl.replace("http:", "https:")]) {
				expect((await save("described-loopback", address)).status).toBe(400)
			}
			const saved = await save("described-fixture", describedBaseUrl)
			const text = await saved.text()
			expect(saved.status, text).toBe(201)
			expect(text).not.toContain(key)
			const credential = JSON.parse(text) as { readonly id: string }
			expect(credential).toMatchObject({
				provider: "described-fixture",
				source: "custom",
				base_url: describedBaseUrl,
				format: "openai-responses",
			})
			const listed = await api.apiFetch("/v1/models?search=described-fixture")
			expect(await listed.json()).toEqual({
				data: [
					{
						type: "model",
						id: `described-fixture/${describedModel}`,
						provider: "described-fixture",
						display_name: null,
						usable: true,
						unusable_reason: null,
						context_window: null,
						max_output_tokens: null,
						pricing: { type: "unknown", reason: "custom_provider" },
					},
				],
				next_page: null,
			})
			const model = `described-fixture/${describedModel}`
			const agent = await api.createResource("/v1/agents", {
				name: "Described provider agent",
				model: { id: model, provider_credential_id: credential.id },
			})
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			const routed = () =>
				custody.calls.map(({ url, apiKey, authorization }) => ({ url, apiKey, authorization }))
			const sent = { url: describedEndpoint, apiKey: key, authorization: undefined }

			const first = "Read the first title aloud."
			expect(await api.replyAfterTurn(session.id, first, 1)).toBe(`Echo: ${first}`)
			expect(routed()).toEqual([sent])
			expect(custody.calls[0]?.body).toContain(first)
			expect(provider.requests.map(({ body }) => body.model)).toEqual([describedModel])

			// A new runtime has only what the session object stored.
			const { stage } = worker
			await worker.crash()
			worker = await startProviderWorker(provider.baseUrl, signal, harnesses, stage)
			const second = "Read the second title aloud."
			expect(await api.replyAfterTurn(session.id, second, 2)).toBe(`Echo: ${second}`)
			expect(routed()).toEqual([sent, sent])
			expect(custody.calls[1]?.body).toContain(second)
			const failures = (await api.listAllEvents(session.id)).filter(
				({ type }) => type === "session.error",
			)
			expect(failures).toEqual([])

			// Two workspaces save the same; deleting one leaves no row of it in the objects they share.
			const populate = async (name: string) => {
				const { id: workspace } = await api.createResource("/v1/workspaces", { name })
				const make = async (path: string, body: Json) => {
					const made = await api.apiFetch(path, {
						method: "POST",
						headers: { [WORKSPACE_HEADER]: workspace },
						body,
					})
					const answer = await made.text()
					expect(made.status, answer).toBe(201)
					return (JSON.parse(answer) as { readonly id: string }).id
				}
				const automation = await make("/v1/automations", {
					name: "Listen",
					start: "end",
					nodes: { end: { type: "end", result: "done" } },
				})
				return {
					workspace,
					ids: [
						await make("/v1/provider_credentials", {
							provider: "described-fixture",
							display_name: name,
							key,
							definition: { ...definition, base_url: describedBaseUrl },
						}),
						await make("/v1/oauth_clients", {
							service: "github",
							client_id: name,
							client_secret: "described-client-fixture-secret",
						}),
						await make("/v1/inbound_bindings", { type: "webhook", automation_id: automation }),
					],
				}
			}
			const gone = await populate("Gone")
			const kept = await populate("Kept")
			const at = `/v1/workspaces/${gone.workspace}`
			expect((await api.apiFetch(at, { method: "DELETE" })).status).toBe(200)
			await expect.poll(async () => (await api.apiFetch(at)).status, { timeout: 60_000 }).toBe(404)

			// Read the files only after workerd, their only writer, has stopped.
			await worker.halt()
			const rows = storedDatabases(join(stageAlchemyDirectory(stage), "local"))
				.flatMap(({ tables }) => [
					...(tables["provider_credentials"]?.rows ?? []),
					...(tables["oauth_clients_v1"]?.rows ?? []),
					...(tables["_cf_KV"]?.rows ?? []).filter(({ key: name }) =>
						String(name).startsWith("binding:"),
					),
				])
				.map((row) => JSON.stringify(row))
			const stored = (ids: ReadonlyArray<string>) =>
				ids.map((id) => rows.filter((row) => row.includes(id)).length)
			expect(stored(kept.ids)).toEqual([1, 1, 1])
			expect(stored(gone.ids)).toEqual([0, 0, 0])
		} finally {
			try {
				await worker?.stop()
			} finally {
				await Promise.all([custody.close(), provider.close()])
			}
		}
	},
)

it(
	"runs priced requests one after another under a spend limit on a saved catalog provider key",
	{
		tags: ["acceptance"],
		timeout: 300_000,
	},
	async ({ signal }) => {
		const provider = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: `Echo: ${request.lastUserText}`,
			inputTokens: 17,
			outputTokens: 9,
		}))
		const custody = await startCustodyProxy(provider.baseUrl, provider.baseUrl)
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startProviderWorker(provider.baseUrl, signal, {
				custodyUrl: custody.url,
				fallbackMessagesUrl: provider.baseUrl,
			})
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const environment = await api.createResource<{ readonly id: string }>("/v1/environments", {
				name: "Catalog provider test",
			})
			const key = "catalog-provider-fixture-key"
			const { id } = await saveProviderCredential(api, {
				provider: "xai",
				display_name: "Catalog provider",
				key,
			})
			const agent = await api.createResource("/v1/agents", {
				name: "Catalog provider agent",
				model: { id: `xai/${catalogModel}`, provider_credential_id: id },
			})
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
				model_spend_limit_micro_usd: 1_000_000,
			})
			const prompts = ["Read the first title aloud.", "Read the second title aloud."]
			for (const [index, prompt] of prompts.entries()) {
				expect(await api.replyAfterTurn(session.id, prompt, index + 1)).toBe(`Echo: ${prompt}`)
			}
			expect(custody.calls.map(({ url, authorization }) => ({ url, authorization }))).toEqual(
				prompts.map(() => ({ url: catalogEndpoint, authorization: `Bearer ${key}` })),
			)
			expect(provider.requests.map(({ body }) => body.model)).toEqual(
				prompts.map(() => catalogModel),
			)
			const usagePath = `/v1/sessions/${session.id}/usage`
			expect(await api.apiJson(usagePath)).toMatchObject({
				status: 200,
				body: { requests_started: 2, requests_settled: 2, unpriced_requests: 0 },
			})
			const receipts = await api.apiJson<{
				readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
			}>(`${usagePath}/requests`)
			expect(receipts.body.data.map(({ turn, status }) => ({ turn, status }))).toEqual([
				{ turn: 1, status: "settled" },
				{ turn: 2, status: "settled" },
			])
			for (const { cost } of receipts.body.data) {
				expect(cost?.type).not.toBe("unknown")
				expect(cost?.micro_usd).toBeGreaterThan(0)
			}
			const stops = (await api.listAllEvents(session.id)).filter(
				({ type }) => type === "session.status_idle",
			)
			expect(JSON.stringify(stops)).not.toContain("budget_unavailable")
		} finally {
			try {
				await worker?.stop()
			} finally {
				await Promise.all([custody.close(), provider.close()])
			}
		}
	},
)

it(
	"runs a priced subagent and an automation model step on a saved provider's model",
	{
		tags: ["acceptance"],
		timeout: 300_000,
	},
	async ({ signal }) => {
		if (savedModel === undefined) {
			throw new Error("The saved provider's table lists no priced model.")
		}
		const provider = await startFakeOpenAIResponsesServer((request) => {
			const input = JSON.stringify(request.body.input)
			if (!request.userTexts.includes(delegatePrompt)) {
				return { kind: "reply", text: `Echo: ${request.lastUserText}` }
			}
			if (!input.includes(delegate.callId)) {
				return {
					kind: "tool_call",
					name: "subagent_start",
					callId: delegate.callId,
					arguments: { task: delegatedTask, agent: delegate.name },
				}
			}
			if (!input.includes(delegate.waitCallId)) {
				return {
					kind: "tool_call",
					name: "subagent_wait",
					callId: delegate.waitCallId,
					arguments: { subagent_ids: [startedSubagent(input)] },
				}
			}
			return { kind: "reply", text: `Echo: ${delegatePrompt}` }
		})
		const messages = await startScriptedMessagesServer(() => ({ text: credentialReply }))
		const custody = await startCustodyProxy(provider.baseUrl, messages.baseUrl)
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startProviderWorker(provider.baseUrl, signal, {
				custodyUrl: custody.url,
				fallbackMessagesUrl: messages.baseUrl,
			})
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const environment = await api.createResource<{ readonly id: string }>("/v1/environments", {
				name: "Saved provider test",
			})
			const key = "saved-provider-fixture-key"
			const { id } = await saveProviderCredential(api, {
				provider: savedProvider,
				key,
				display_name: "Saved provider",
			})
			const { id: coordinatorKey } = await saveProviderCredential(api, {
				provider: "openai",
				key: "saved-provider-coordinator-key",
				display_name: "Coordinator",
			})
			const model = `${savedProvider}/${savedModel.id}`
			const reader = await api.createResource("/v1/agents", {
				name: delegate.name,
				model: { id: model, provider_credential_id: id },
			})
			const coordinator = await api.createResource("/v1/agents", {
				name: "Saved provider coordinator",
				model: { id: TEST_MODEL, provider_credential_id: coordinatorKey },
				subagents: { max_concurrent: 1, agents: [{ agent_id: reader.id }] },
			})
			const session = await api.createResource("/v1/sessions", {
				agent: coordinator.id,
				environment_id: environment.id,
			})
			const sentToSavedProvider = () => custody.calls.filter(({ url }) => url === savedChatEndpoint)
			const before = sentToSavedProvider().length
			expect(await api.replyAfterTurn(session.id, delegatePrompt, 1)).toBe(
				`Echo: ${delegatePrompt}`,
			)
			const delegated = sentToSavedProvider().slice(before)
			expect(
				delegated.map(({ authorization, body }) => ({
					authorization,
					model: (JSON.parse(body) as { readonly model?: string }).model,
					hasTask: body.includes(delegatedTask),
				})),
			).toEqual([{ authorization: `Bearer ${key}`, model: savedModel.id, hasTask: true }])
			const child = startedSubagent(
				(await api.listAllEvents(session.id))
					.filter(({ type }) => type === "agent.tool_result")
					.map((event) => JSON.stringify(event))
					.join("\n"),
			)
			expect(child).not.toBe("")
			const usagePath = `/v1/sessions/${child}/usage`
			await expect
				.poll(
					async () => {
						const { body } = await api.apiJson<{
							readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
						}>(`${usagePath}/requests`)
						return body.data
							.filter(({ provider }) => provider === savedProvider)
							.map(({ status, usage, cost }) => ({
								status,
								usage,
								priced: cost?.type !== "unknown" && (cost?.micro_usd ?? 0) > 0,
							}))
					},
					{ timeout: 30_000 },
				)
				.toMatchObject([
					{ status: "settled", usage: { input_tokens: 19, output_tokens: 7 }, priced: true },
				])
			expect(await api.apiJson(usagePath)).toMatchObject({
				status: 200,
				body: { unpriced_requests: 0 },
			})
			for (const id of [session.id, child]) {
				const failures = (await api.listAllEvents(id)).filter(
					({ type }) => type === "session.error",
				)
				expect(failures).toEqual([])
			}

			// A workflow model step runs on a saved key too, its model named as the workspace lists it.
			const workflowKey = "saved-provider-workflow-key"
			const { id: workflowCredential } = await saveProviderCredential(api, {
				provider: "groq",
				key: workflowKey,
				display_name: "Workflow provider",
			})
			const automation = await api.createResource("/v1/automations", {
				name: "Read the note on the saved provider",
				start: "read",
				nodes: {
					read: {
						type: "model",
						model: `groq/${workflowModel}`,
						provider_credential_id: workflowCredential,
						prompt: "Read the note.",
						then: { out: "done", error: null },
					},
					done: { type: "end", result: "{{nodes.read.output}}" },
				},
			})
			const sentToWorkflowProvider = () =>
				custody.calls.filter(({ url }) => url === workflowChatEndpoint)
			const runPath = `/v1/automations/${automation.id}/run`
			const refused = await api.apiJson(runPath, {
				method: "POST",
				body: { input: { note: "Read the note." } },
				signal,
			})
			expect(refused).toMatchObject({
				status: 400,
				body: { error: { message: "run takes no body. Send input to run_with_input." } },
			})
			const queued = await api.apiJson<{ readonly id: string }>(runPath, { method: "POST", signal })
			expect(queued.status).toBe(201)
			const run = () =>
				api.apiJson<{ readonly status: string }>(`/v1/automation_runs/${queued.body.id}`)
			await expect
				.poll(async () => (await run()).body.status, { timeout: 60_000, interval: 500 })
				.toMatch(/^(succeeded|failed|cancelled)$/u)
			expect((await run()).body).toMatchObject({
				status: "succeeded",
				result: workflowReply,
				steps: [
					{ node: "read", exit: "out", output: workflowReply, input_tokens: 8, output_tokens: 3 },
					{ node: "done" },
				],
			})
			expect(
				sentToWorkflowProvider().map(({ authorization, body }) => ({
					authorization,
					body: JSON.parse(body) as unknown,
				})),
			).toEqual([
				{
					authorization: `Bearer ${workflowKey}`,
					body: {
						model: workflowModel,
						messages: [{ role: "user", content: "Read the note." }],
						max_completion_tokens: 2048,
					},
				},
			])
		} finally {
			try {
				await worker?.stop()
			} finally {
				await Promise.all([custody.close(), provider.close(), messages.close()])
			}
		}
	},
)

describe("Agent model credentials through public clients", () => {
	let installed: Awaited<ReturnType<typeof installCodingClients>> | undefined
	let provider: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>> | undefined
	let messages: Awaited<ReturnType<typeof startScriptedMessagesServer>> | undefined
	let custody: Awaited<ReturnType<typeof startCustodyProxy>> | undefined
	let worker: Awaited<ReturnType<typeof startProviderWorker>> | undefined
	let environmentId: string | undefined

	beforeAll(async () => {
		installed = await installCodingClients()
		provider = await startFakeOpenAIResponsesServer((request) => {
			if (
				includesBudgetWrite((prompt) => request.userTexts.includes(prompt)) &&
				!JSON.stringify(request.body.input).includes(budgetWrite.id)
			) {
				if (!request.toolNames.includes(budgetWrite.tool)) {
					throw new Error("The model was not offered the workspace write tool.")
				}
				return {
					kind: "tool_call",
					name: budgetWrite.tool,
					callId: budgetWrite.id,
					arguments: budgetWrite.input,
				}
			}
			const [toolOutput] = request.toolOutputs
			if (request.lastUserText === carried.save) {
				return toolOutput === undefined
					? {
							kind: "tool_call",
							name: "write",
							arguments: { path: carried.file, content: carried.code },
						}
					: { kind: "reply", text: "Saved." }
			}
			if (request.lastUserText === carried.read) {
				return toolOutput === undefined
					? { kind: "tool_call", name: "read", arguments: { path: carried.file } }
					: { kind: "reply", text: `The file says: ${toolOutput}` }
			}
			return { kind: "reply", text: `Echo: ${request.lastUserText}` }
		})
		messages = await startScriptedMessagesServer(({ model, path, body }) => {
			if (
				model === anthropicWireModel &&
				path === "/v1/messages" &&
				body.includes(unpricedPrompt) &&
				!body.includes(resumeAfterUnpricedPrompt)
			) {
				return { text: credentialReply, usageFrames: { start: {}, delta: {} } }
			}
			if (
				path?.endsWith("/messages") === true &&
				includesBudgetWrite((prompt) => body.includes(prompt)) &&
				!body.includes(budgetWrite.id)
			) {
				return { ...budgetWrite }
			}
			return { text: credentialReply }
		})
		custody = await startCustodyProxy(provider.baseUrl, messages.baseUrl)
		worker = await startProviderWorker(provider.baseUrl, undefined, {
			custodyUrl: custody.url,
			fallbackMessagesUrl: messages.baseUrl,
		})
		const baseUrl = worker.baseUrl
		const api = piSessionHelpers({
			baseUrl: () => baseUrl,
			agentId: () => "",
			environmentId: () => "",
		})
		environmentId = (
			await api.createResource("/v1/environments", { name: "Reading list workspace" })
		).id
	}, 300_000)

	afterAll(async () => {
		try {
			await worker?.stop()
		} finally {
			await Promise.all([
				custody?.close(),
				provider?.close(),
				messages?.close(),
				installed?.close(),
			])
		}
	}, 30_000)

	it.for([{ harness: "pi", model: openRouterModel, endpoint: openRouterChatEndpoint }] as const)(
		"reports one rejected provider credential without retrying the $harness request",
		{ timeout: 150_000, tags: ["acceptance"] },
		async ({ harness, model, endpoint }, { signal, onTestFinished }) => {
			if (!worker || !environmentId || !custody || !installed) {
				throw new Error("The provider credential fixture did not start.")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const key = rejectedCredentialPrefix + crypto.randomUUID()
			const { id, path: credentialPath } = await saveProviderCredential(api, {
				provider: "openrouter",
				key,
				display_name: "Rejected gateway credential",
			})
			onTestFinished(async () => {
				expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(200)
			})
			const agent = await api.createResource("/v1/agents", {
				name: harness,
				model: { id: model, provider_credential_id: id },
			})
			const clients = await installed.connect(baseUrl, agent.id, environmentId, signal)
			const session = await clients.sdk.create([])
			const prompt = `Try the rejected credential for ${harness}.`
			await clients.cli.send(session.id, prompt)
			await api.waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === 1,
				75_000,
				signal,
			)
			expect(
				custody.calls
					.filter(({ authorization }) => authorization === `Bearer ${key}`)
					.map(({ url, body }) => ({ url: url?.split("?")[0], usedPrompt: body.includes(prompt) })),
			).toEqual([{ url: endpoint, usedPrompt: true }])

			const errors = async () =>
				(await api.listAllEvents(session.id)).filter(({ type }) => type === "session.error")
			await expect.poll(errors, { timeout: 30_000 }).toMatchObject([
				{
					error: {
						type: "model_authentication_error",
						message: `OpenRouter returned 401: Private diagnostic for [redacted]. The request used the saved provider credential ${id}; replace its key on the Models page of the Dashboard, with "checkfu provider-credentials update" or with POST /v1/provider_credentials/${id}.`,
						retry_status: { type: "exhausted" },
					},
				},
			])
			const saved = await errors()
			const mcpUrl = await mcpAddress(worker.logs)
			if (mcpUrl === undefined) {
				throw new Error("MCP Worker did not start.")
			}
			const mcp = await codingMcpClient(`${mcpUrl}/mcp`, baseUrl, agent.id, environmentId)
			try {
				const eventTools = await mcp.eventTools()
				const pages = await Promise.all([
					clients.sessionEvents(session.id, "sdk"),
					clients.sessionEvents(session.id),
					eventTools.sessionEvents(session.id),
				])
				for (const { data } of pages) {
					expect(data.filter(({ type }) => type === "session.error")).toEqual(saved)
					expect(data.some(({ type }) => type === "agent.message")).toBe(false)
					expect(JSON.stringify(data)).not.toContain(key)
				}
			} finally {
				await mcp.close()
			}
			await expect
				.poll(() => api.apiJson(`/v1/sessions/${session.id}/usage/requests`), { timeout: 30_000 })
				.toMatchObject({
					status: 200,
					body: {
						data: [
							{
								provider: "openrouter",
								status: "settled",
								turn: 1,
								usage: {
									input_tokens: 0,
									output_tokens: 0,
									cache_read_input_tokens: 0,
									cache_creation_input_tokens: 0,
									cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
								},
							},
						],
					},
				})
		},
	)

	for (const surface of ["sdk", "cli", "yaml", "mcp"] as const) {
		it(
			`creates, pauses spending, and clears the limit through ${surface} without starting a turn`,
			{ timeout: 90_000, tags: ["acceptance"] },
			async ({ task, signal }) => {
				if (!installed || !provider || !worker || !environmentId) {
					throw new Error("The model spend limit fixture did not start.")
				}
				const baseUrl = worker.baseUrl
				const api = piSessionHelpers({
					baseUrl: () => baseUrl,
					agentId: () => "",
					environmentId: () => "",
				})
				const agent = await api.createResource("/v1/agents", {
					name: "Reading list helper",
					model: TEST_MODEL,
				})
				const mcpUrl = surface === "mcp" ? await mcpAddress(worker.logs) : undefined
				if (surface === "mcp" && mcpUrl === undefined) {
					throw new Error("MCP Worker did not start")
				}
				let mcp: Awaited<ReturnType<typeof codingMcpClient>> | undefined
				try {
					const spendLimit =
						surface === "mcp"
							? (mcp = await codingMcpClient(`${mcpUrl}/mcp`, baseUrl, agent.id, environmentId))
									.spendLimit
							: (await installed.connect(baseUrl, agent.id, environmentId, signal)).spendLimit(
									surface,
								)
					const before = provider.requests.length
					const initialLimit = 12_345
					const session = await spendLimit.create(initialLimit)
					const path = `/v1/sessions/${session.id}`
					const checkSavedLimit = async (limit: number | undefined) => {
						const saved = await api.apiJson(path)
						expect(saved).toMatchObject({ status: 200, body: { status: "idle", turn: 0 } })
						if (limit === undefined) {
							expect(saved.body).not.toHaveProperty("model_spend_limit_micro_usd")
						} else {
							expect(saved.body).toHaveProperty("model_spend_limit_micro_usd", limit)
						}
					}
					await api.waitForSession(session.id, (state) => state.status === "idle")
					await checkSavedLimit(initialLimit)
					for (const limit of [0, null]) {
						const updated = await spendLimit.set(session.id, limit)
						expect(updated).toMatchObject({ id: session.id, type: "session" })
						if (limit === null) {
							expect(updated).not.toHaveProperty("model_spend_limit_micro_usd")
						} else {
							expect(updated).toHaveProperty("model_spend_limit_micro_usd", limit)
						}
						await checkSavedLimit(limit ?? undefined)
					}
					expect(await api.apiJson(`${path}/usage/requests`)).toMatchObject({
						status: 200,
						body: { data: [] },
					})
					expect(provider.requests).toHaveLength(before)
				} finally {
					await mcp?.close()
				}
			},
		)
	}

	it.for(AGENT_HARNESSES.map((harness) => ({ harness, ...credentialHarnesses[harness] })))(
		"enforces a saved model spend limit against real upstream dispatch for $harness",
		{ timeout: 180_000, tags: ["acceptance"] },
		async ({ harness, model, provider: providerId, endpoint }, { task, onTestFinished }) => {
			if (!worker || !custody || !provider || !messages || !environmentId) {
				throw new Error("The model spend limit fixture did not start.")
			}
			const baseUrl = worker.baseUrl
			const calls = custody.calls
			const responses = provider.requests
			const messageRequests = messages.calls
			const upstreamCount = () => responses.length + messageRequests.length
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const key = `session-spend-fixture-${harness}`
			const { id: credentialId, path: credentialPath } = await saveProviderCredential(api, {
				provider: providerId,
				display_name: "Reading list fixture",
				key,
			})
			onTestFinished(async () => {
				expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(200)
			})
			const usesKey = ({
				authorization,
				apiKey,
			}: {
				readonly authorization: string | undefined
				readonly apiKey: string | ReadonlyArray<string> | undefined
			}) => authorization === `Bearer ${key}` || apiKey === key
			expect(custody.keyChecks.filter(usesKey)).toHaveLength(1)
			const requests = () => calls.filter(usesKey)
			const agent = await api.createResource("/v1/agents", {
				name: "Reading list helper",
				model: { id: model, provider_credential_id: credentialId },
			})
			const before = upstreamCount()
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
				model_spend_limit_micro_usd: 0,
				initial_events: [userMessage("Read the supplied titles.")],
			})
			const path = `/v1/sessions/${session.id}`
			const usagePath = `${path}/usage`
			const receipts = () =>
				api.apiJson<{
					readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
					readonly next_page: string | null
				}>(`${usagePath}/requests`)
			const setLimit = async (amount: number) => {
				const saved = await api.apiJson(path, {
					method: "POST",
					body: { model_spend_limit_micro_usd: amount },
				})
				expect(saved).toMatchObject({
					status: 200,
					body: { id: session.id, model_spend_limit_micro_usd: amount },
				})
				expect(await api.apiJson(path)).toMatchObject({
					status: 200,
					body: { model_spend_limit_micro_usd: amount },
				})
			}
			const idleAt = async (turn: number) => {
				await api.waitForSession(
					session.id,
					(state) => state.status === "idle" && state.turn === turn,
					45_000,
				)
				const readIdle = async () =>
					(await api.listAllEvents(session.id)).findLast(
						(event) =>
							event.type === "session.status_idle" &&
							event.turn === turn &&
							event.stop_reason?.type !== "requires_action",
					)
				await expect.poll(readIdle, { timeout: 20_000 }).toBeDefined()
				const idle = await readIdle()
				if (idle === undefined) {
					throw new Error(`Missing public idle event for turn ${turn}.`)
				}
				return idle
			}

			expect(await idleAt(1)).toMatchObject({ stop_reason: { type: "budget_reached" } })
			expect(upstreamCount()).toBe(before)
			expect(requests()).toEqual([])
			expect(await receipts()).toMatchObject({ status: 200, body: { data: [] } })
			await setLimit(1_000_000)
			expect(upstreamCount()).toBe(before)
			expect(requests()).toEqual([])
			const expectDispatch = (index: number, prompt: string) => {
				expect(upstreamCount()).toBe(before + index + 1)
				expect(
					requests()
						.slice(index)
						.map(({ url, body }) => [url?.split("?")[0], body.includes(prompt)]),
				).toEqual([[endpoint, true]])
			}
			const replyTo = (text: string) =>
				endpoint === openAIEndpoint ? `Echo: ${text}` : credentialReply
			const send = async (text: string) => {
				const accepted = await api.apiJson(`${path}/events`, {
					method: "POST",
					body: { events: [userMessage(text)] },
				})
				expect(accepted.status).toBe(200)
			}
			const prompt = `Review the titles with ${harness}.`
			const reply = replyTo(prompt)
			await send(prompt)
			const publishedReplies = async () =>
				(await api.listAllEvents(session.id))
					.filter(({ type }) => type === "agent.message")
					.map(({ content }) => content?.[0]?.text)
			await expect.poll(publishedReplies, { timeout: 45_000 }).toEqual([reply])
			expectDispatch(0, prompt)
			const spent = async () => {
				const result = await api.apiJson<{ readonly known_cost_micro_usd: number | null }>(
					usagePath,
				)
				expect(result.status).toBe(200)
				return result.body.known_cost_micro_usd
			}
			await expect.poll(async () => (await spent()) ?? 0, { timeout: 30_000 }).toBeGreaterThan(0)
			const total = await spent()
			if (typeof total !== "number" || total <= 0) {
				throw new Error("The successful provider reply did not settle a positive cost.")
			}
			const expectSettlement = (turn: number, count: number) =>
				expect
					.poll(
						async () => {
							const { status, body } = await receipts()
							return {
								status,
								count: body.data.length,
								nextPage: body.next_page,
								recorded: body.data.filter((receipt) => receipt.turn === turn),
							}
						},
						{ timeout: 20_000 },
					)
					.toMatchObject({
						status: 200,
						count,
						nextPage: null,
						recorded: [
							{
								provider: providerId,
								status: "settled",
								turn,
							},
						],
					})
			await expectSettlement(2, 1)
			const settled = await receipts()
			await setLimit(total)
			await send("Review another title.")
			const previousStop = await idleAt(3)
			expect(previousStop).toMatchObject({ stop_reason: { type: "budget_reached" } })
			expect(upstreamCount()).toBe(before + 1)
			expect(await receipts()).toEqual(settled)
			expect(await publishedReplies()).toEqual([reply])

			// Admit the write's model request with one micro-dollar remaining.
			const cap = total + 1
			await setLimit(cap)
			const writePrompt = budgetWritePrompt(harness)
			await send(writePrompt)
			const stopped = await idleAt(4)
			await expectSettlement(4, 2)
			expect((await receipts()).body.data.filter(({ turn }) => turn === 2)).toEqual(
				settled.body.data,
			)
			await expect.poll(spent, { timeout: 30_000 }).toBeGreaterThanOrEqual(cap)
			expectDispatch(1, writePrompt)
			const output = await api.outputsAt(session.id, 4)
			expect(output.turn).toBe(4)
			expect(output.files.map(({ origin }) => origin.path)).toEqual([budgetFile])
			const [file] = output.files
			if (file === undefined) {
				throw new Error("The stopped turn did not publish its written file.")
			}
			const bytes = Buffer.from(budgetWrite.input.content)
			expect(await api.fileBytes(file.id)).toEqual(bytes)
			const events = (await api.listAllEvents(session.id)).filter(
				({ seq }) => previousStop.seq < seq && seq < stopped.seq,
			)
			const writes = events.filter(({ type, name, input }) => {
				if (type !== "agent.tool_use" || typeof name !== "string") {
					return false
				}
				const serialized = JSON.stringify(input ?? {})
				return serialized.includes(budgetWrite.input.path)
			})
			expect(writes.length).toBeGreaterThanOrEqual(1)
			expect(
				events.filter(
					(event) =>
						event.type === "agent.tool_result" && event.tool_use_id === writes[0]?.tool_use_id,
				),
			).toMatchObject([{ is_error: false }])
			expect(stopped).toMatchObject({ stop_reason: { type: "budget_reached" } })
			expect(await publishedReplies()).toEqual([reply])

			await setLimit(1_000_000)
			const nextPrompt = budgetContinuePrompt(harness)
			expect(await api.replyAfterTurn(session.id, nextPrompt, 5)).toBe(replyTo(nextPrompt))
			await expectSettlement(5, 3)
			expectDispatch(2, nextPrompt)
			expect(await api.fileBytes(file.id)).toEqual(bytes)
			expect(await publishedReplies()).toEqual([reply, replyTo(nextPrompt)])
		},
	)

	it(
		"stops after a settled unpriced request until the caller clears the limit and sends a new message",
		{ timeout: 180_000, tags: ["acceptance"] },
		async ({ task, onTestFinished }) => {
			if (!worker || !provider || !messages || !custody || !environmentId) {
				throw new Error("The model spend limit fixture did not start.")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const { id: credentialId, path: credentialPath } = await saveProviderCredential(api, {
				provider: "anthropic",
				display_name: "Unpriced request fixture",
				key: "unpriced-fixture",
			})
			onTestFinished(async () => {
				expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(200)
			})
			const agent = await api.createResource("/v1/agents", {
				name: "Reading list cost check",
				model: { id: anthropicModel, provider_credential_id: credentialId },
			})
			const limit = 1_000_000
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
				model_spend_limit_micro_usd: limit,
			})
			const path = `/v1/sessions/${session.id}`
			const receipts = () =>
				api.apiJson<{
					readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
					readonly next_page: string | null
				}>(`${path}/usage/requests`)
			const upstream = messages.calls
			const responses = provider.requests
			const routed = custody.calls
			const before = {
				messages: upstream.length,
				responses: responses.length,
				routed: routed.length,
			}
			const expectDispatches = (prompts: ReadonlyArray<string>) => {
				const routedRequests = routed.slice(before.routed)
				const messageRequests = upstream.slice(before.messages)
				expect(routedRequests.map(({ url }) => url?.split("?")[0])).toEqual(
					prompts.map(() => anthropicEndpoint),
				)
				expect(messageRequests.map(({ model }) => model)).toEqual(
					prompts.map(() => anthropicWireModel),
				)
				for (const [index, prompt] of prompts.entries()) {
					expect(routedRequests[index]?.body).toContain(prompt)
					expect(messageRequests[index]?.body).toContain(prompt)
				}
				expect(responses).toHaveLength(before.responses)
			}
			expect(await api.replyAfterTurn(session.id, unpricedPrompt, 1)).toBe(credentialReply)
			const settled = await receipts()
			expect(settled).toMatchObject({
				status: 200,
				body: {
					next_page: null,
					data: [
						{
							turn: 1,
							status: "settled",
							usage: null,
							cost: { type: "unknown", micro_usd: null },
						},
					],
				},
			})
			expect(settled.body.data[0]?.settled_at).toBeTypeOf("string")
			expectDispatches([unpricedPrompt])

			expect(await api.replyAfterTurn(session.id, "Review another title.", 2)).toBe("")
			const stopped = await api.listAllEvents(session.id)
			expect(stopped.findLast(({ type }) => type === "session.status_idle")).toMatchObject({
				turn: 2,
				stop_reason: { type: "budget_unavailable" },
			})
			expectDispatches([unpricedPrompt])
			expect(await receipts()).toEqual(settled)

			expect(await api.apiJson(path)).toMatchObject({
				status: 200,
				body: { model_spend_limit_micro_usd: limit, status: "idle", turn: 2 },
			})
			expect(
				await api.apiJson(path, {
					method: "POST",
					body: { model_spend_limit_micro_usd: null },
				}),
			).toMatchObject({ status: 200, body: { id: session.id, status: "idle", turn: 2 } })
			const cleared = await api.apiJson(path)
			expect(cleared).toMatchObject({ status: 200, body: { status: "idle", turn: 2 } })
			expect(cleared.body).not.toHaveProperty("model_spend_limit_micro_usd")
			expect(await api.listAllEvents(session.id)).toEqual(stopped)
			expect(await receipts()).toEqual(settled)
			expectDispatches([unpricedPrompt])

			expect(await api.replyAfterTurn(session.id, resumeAfterUnpricedPrompt, 3)).toBe(
				credentialReply,
			)
			expectDispatches([unpricedPrompt, resumeAfterUnpricedPrompt])
			const resumed = await receipts()
			expect(resumed).toMatchObject({
				status: 200,
				body: {
					next_page: null,
					data: [
						{ turn: 1, status: "settled" },
						{
							turn: 3,
							status: "settled",
						},
					],
				},
			})
			expect(resumed.body.data.filter(({ turn }) => turn === 1)).toEqual(settled.body.data)
		},
	)

	it(
		"holds the spend guards for a session that only a workspace budget limits, and lets it run again once the budget allows",
		{ timeout: 240_000, tags: ["acceptance"] },
		async ({ onTestFinished }) => {
			if (!worker || !environmentId) {
				throw new Error("The workspace budget fixture did not start.")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const { id: credentialId, path: credentialPath } = await saveProviderCredential(api, {
				provider: "anthropic",
				display_name: "Workspace budget fixture",
				key: "workspace-budget-fixture",
			})
			onTestFinished(async () => {
				expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(200)
			})
			const agent = await api.createResource("/v1/agents", {
				name: "Workspace budget check",
				model: { id: anthropicModel, provider_credential_id: credentialId },
			})
			const budgetFor = async (sessionId: string, metric: string, hardLimit: number) =>
				(
					await api.createResource("/v1/budgets", {
						name: `Only limit on ${sessionId}`,
						scope_kind: "session",
						scope_resource_id: sessionId,
						metric,
						window_kind: "lifetime",
						soft_limit: 0,
						hard_limit: hardLimit,
						action: "block",
					})
				).id
			const lastIdle = async (sessionId: string) =>
				(await api.listAllEvents(sessionId)).findLast(({ type }) => type === "session.status_idle")

			// Guard 2: an unpriced request stops further calls under a workspace budget alone.
			const unpriced = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const unpricedBudget = await budgetFor(unpriced.id, "total_spend_micro_usd", 1_000_000)
			expect(await api.replyAfterTurn(unpriced.id, unpricedPrompt, 1)).toBe(credentialReply)
			expect(await api.replyAfterTurn(unpriced.id, "Review another title.", 2)).toBe("")
			expect(await lastIdle(unpriced.id)).toMatchObject({
				turn: 2,
				stop_reason: { type: "budget_unavailable" },
			})
			expect(
				(await api.apiFetch(`/v1/budgets/${unpricedBudget}/pause`, { method: "POST" })).status,
			).toBe(200)
			expect(await api.replyAfterTurn(unpriced.id, resumeAfterUnpricedPrompt, 3)).toBe(
				credentialReply,
			)

			// A spent budget stops the session; raising it lets the next turn run instead of
			// leaving the session refused for good.
			const spent = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const tokenBudget = await budgetFor(spent.id, "total_tokens", 1)
			await api.replyAfterTurn(spent.id, "Summarize the first title.", 1)
			expect(await api.replyAfterTurn(spent.id, "Summarize the second title.", 2)).toBe("")
			expect(await lastIdle(spent.id)).toMatchObject({
				turn: 2,
				stop_reason: { type: "budget_reached" },
			})
			expect(
				await api.apiJson(`/v1/budgets/${tokenBudget}`, {
					method: "POST",
					body: { hard_limit: 1_000_000 },
				}),
			).toMatchObject({ status: 200, body: { hard_limit: 1_000_000 } })
			expect(await api.replyAfterTurn(spent.id, "Summarize the third title.", 3)).toBe(
				credentialReply,
			)
			expect(await lastIdle(spent.id)).toMatchObject({ turn: 3, stop_reason: { type: "end_turn" } })
		},
	)

	const responses = { model: "custom-local/openai/gpt-5.4", path: "/v1/responses" }
	const configuredGatewayHarnesses = {
		pi: responses,
	} satisfies Record<AgentHarness, { model: string; path: string }>

	it.for(AGENT_HARNESSES.map((harness) => ({ harness, ...configuredGatewayHarnesses[harness] })))(
		"uses deployment-configured model gateways over the provider protocol for $harness",
		{ timeout: 150_000, tags: ["acceptance"] },
		async ({ harness, model, path }, { task, expect }) => {
			if (!worker || !environmentId || !provider || !messages) {
				throw new Error("The configured gateway fixture did not start.")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const agent = await api.createResource("/v1/agents", { name: harness, model })
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const priorResponses = provider.requests.length
			const priorMessages = messages.calls.length
			const prompt = configuredGatewayPrompt(harness)
			const usesResponses = path === "/v1/responses"
			const route = model.replace(/^checkfu\//u, "")
			const separator = route.indexOf("/")
			const expectedModel = route.slice(separator + 1)
			const expectedProvider = route.slice(0, separator)
			const sent = await api.apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(prompt)] },
			})
			expect(sent.status).toBe(200)
			await expect
				.poll(
					async () =>
						(await api.listAllEvents(session.id))
							.filter(({ type }) => type === "agent.message")
							.map(({ content }) => content?.[0]?.text),
					{ timeout: 75_000, message: `Wait for the configured ${harness} gateway reply` },
				)
				.toEqual([usesResponses ? `Echo: ${prompt}` : credentialReply])
			if (usesResponses) {
				expect(provider.requests.slice(priorResponses)).toMatchObject([
					{
						model: expectedModel,
						authorization: `Bearer ${TEST_CUSTOM_API_KEY}`,
						lastUserText: prompt,
					},
				])
			} else {
				expect(messages.calls.slice(priorMessages)).toMatchObject([
					{
						path,
						model: expectedModel,
						authorization: `Bearer ${TEST_CUSTOM_API_KEY}`,
					},
				])
			}
			await expect
				.poll(() => api.apiJson(`/v1/sessions/${session.id}/usage/requests`), {
					timeout: 30_000,
					message: `Wait for the settled ${harness} gateway receipt in Session ${session.id}`,
				})
				.toMatchObject({
					status: 200,
					body: {
						data: [
							{
								provider: expectedProvider,
								model: expectedModel,
								status: "settled",
								turn: 1,
								usage: {
									input_tokens: usesResponses ? 12 : 19,
									output_tokens: usesResponses ? 6 : 7,
								},
							},
						],
						next_page: null,
					},
				})
		},
	)

	it.for([{ harness: "pi", model: openRouterModel, endpoint: openRouterChatEndpoint }] as const)(
		"sends a saved OpenRouter credential over the native provider protocol for $harness",
		{ timeout: 150_000, tags: ["acceptance"] },
		async ({ harness, model, endpoint }, { onTestFinished }) => {
			if (worker === undefined || custody === undefined || environmentId === undefined) {
				throw new Error("The OpenRouter compatibility fixture did not start.")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const key = `gateway-protocol-fixture-${harness}`
			const { id, path } = await saveProviderCredential(api, {
				provider: "openrouter",
				display_name: "Gateway key",
				key,
			})
			onTestFinished(async () => {
				expect((await api.apiFetch(path, { method: "DELETE" })).status).toBe(200)
			})
			const agent = await api.createResource("/v1/agents", {
				name: harness,
				model: { id: model, provider_credential_id: id },
			})
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const prompt = `Confirm ${harness}'s saved gateway route.`
			const prior = custody.calls.length
			expect(await api.replyAfterTurn(session.id, prompt, 1)).toBe(credentialReply)
			expect(
				custody.calls.slice(prior).map(({ url, authorization, apiKey, body }) => ({
					url: url?.split("?")[0],
					verified: authorization === `Bearer ${key}` && apiKey === undefined,
					prompt: body.includes(prompt),
				})),
			).toEqual([{ url: endpoint, verified: true, prompt: true }])
			await expect
				.poll(() => api.apiJson(`/v1/sessions/${session.id}/usage/requests`), {
					timeout: 30_000,
					message: `Wait for the saved OpenRouter credential's ${harness} receipt in Session ${session.id}`,
				})
				.toMatchObject({
					status: 200,
					body: {
						data: [{ provider: "openrouter", status: "settled", turn: 1 }],
						next_page: null,
					},
				})
		},
	)

	it.for([
		...AGENT_HARNESSES.map((harness) => ({
			clause: harness,
			configuration: credentialHarnesses[harness],
		})),
		{
			clause: "pi-anthropic",
			configuration: {
				provider: "anthropic" as const,
				model: anthropicModel,
				endpoint: anthropicEndpoint,
			},
		},
	])(
		"uses a saved model credential and refuses its revoked key using $clause",
		{ timeout: 150_000, tags: ["acceptance"] },
		async ({ clause, configuration }, { signal }) => {
			if (!worker || !environmentId || !custody || !provider || !messages) {
				throw new Error("The harness model credential fixture did not start")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const key = `harness-vault-test-${clause}`
			const { id, path: credentialPath } = await saveProviderCredential(api, {
				provider: configuration.provider,
				key,
				display_name: "Harness credential",
			})
			const model = { id: configuration.model, provider_credential_id: id }
			const agent = await api.createResource("/v1/agents", { name: clause, model })
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const path = `/v1/sessions/${session.id}`
			expect(await api.apiJson(path)).toMatchObject({
				status: 200,
				body: { agent: { id: agent.id, model } },
			})
			const responses = provider.requests
			const messageCalls = messages.calls
			const calls = custody.calls
			const [responsesBefore, messagesBefore, callsBefore] = [
				responses.length,
				messageCalls.length,
				calls.length,
			]
			const firstPrompt = `Read the selected credential's note for ${clause}.`
			const secondPrompt = "Check the same note after switching model."
			const send = async (prompt: string, turn: number) => {
				const posted = await api.apiJson(`${path}/events`, {
					method: "POST",
					body: { events: [userMessage(prompt)] },
					signal,
				})
				expect(posted).toMatchObject({
					status: 200,
					body: { data: [{ type: "user.message", turn }] },
				})
				await api.waitForSession(
					session.id,
					(state) => state.status === "idle" && state.turn === turn,
					75_000,
					signal,
				)
			}
			const committed = async () =>
				(await api.listAllEvents(session.id)).filter(({ type }) => type === "agent.message")
			expect(await api.replyAfterTurn(session.id, firstPrompt, 1)).toBe(
				configuration.provider === "openai" ? `Echo: ${firstPrompt}` : credentialReply,
			)
			const switchesModel = configuration.provider === "openai"
			const completed = switchesModel ? 2 : 1
			if (switchesModel) {
				const select = (selectedModel: string) =>
					api.apiJson(`${path}/runtime`, {
						method: "POST",
						body: { model: selectedModel },
					})
				expect((await select(anthropicModel)).status).toBe(400)
				expect(await select(OTHER_TEST_MODEL)).toMatchObject({
					status: 200,
					body: {
						id: session.id,
						agent: { id: agent.id, model },
						runtime: { model: { id: OTHER_TEST_MODEL } },
					},
				})
				expect(await api.replyAfterTurn(session.id, secondPrompt, 2)).toBe(`Echo: ${secondPrompt}`)
			}
			const dispatched = calls.slice(callsBefore)
			const prompts = switchesModel ? [firstPrompt, secondPrompt] : [firstPrompt]
			expect(
				dispatched.map(({ url, authorization, apiKey, body }, index) => {
					const prompt = prompts[index]
					return {
						url: url?.split("?")[0],
						isSelectedKey:
							configuration.provider === "anthropic"
								? apiKey === key && authorization === undefined
								: authorization === `Bearer ${key}` && apiKey === undefined,
						hasPrompt: prompt !== undefined && body.includes(prompt),
					}
				}),
			).toEqual(
				prompts.map(() => ({ url: configuration.endpoint, isSelectedKey: true, hasPrompt: true })),
			)
			const usesResponses = configuration.provider === "openai"
			expect(responses).toHaveLength(responsesBefore + (usesResponses ? completed : 0))
			expect(messageCalls).toHaveLength(messagesBefore + (usesResponses ? 0 : completed))
			const receipts = () =>
				api.apiJson<{
					readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
				}>(`${path}/usage/requests`)
			const expected = Array.from({ length: completed }, (_, index) => ({
				turn: index + 1,
				provider: configuration.provider,
				status: "settled",
				usage: usesResponses
					? { input_tokens: 12, output_tokens: 6 }
					: { input_tokens: 19, output_tokens: 7 },
			}))
			await expect
				.poll(
					async () => {
						const { status, body } = await receipts()
						return { status, requests: [...body.data].sort((a, b) => a.turn - b.turn) }
					},
					{ timeout: 30_000 },
				)
				.toMatchObject({ status: 200, requests: expected })
			const beforeRevocation = await receipts()
			const published = await committed()
			const successfulCalls = calls.length
			const successfulResponses = responses.length
			const successfulMessages = messageCalls.length
			expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(200)
			await send("Check the note once more.", completed + 1)
			await expect
				.poll(
					async () =>
						(await api.listAllEvents(session.id)).filter(({ type }) => type === "session.error"),
					{ timeout: 30_000 },
				)
				.toMatchObject([{ error: { type: "model_credential_unavailable" } }])
			expect(await committed()).toEqual(published)
			expect(await receipts()).toEqual(beforeRevocation)
			expect(calls).toHaveLength(successfulCalls)
			expect(responses).toHaveLength(successfulResponses)
			expect(messageCalls).toHaveLength(successfulMessages)
		},
	)

	it(
		"runs a first turn on the model chosen before it, and gives the next model chosen what was said and saved",
		{ timeout: 150_000, tags: ["acceptance"] },
		async ({ signal }) => {
			if (!worker || !environmentId || !provider) {
				throw new Error("The harness model credential fixture did not start")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const { id } = await saveProviderCredential(api, {
				provider: "openai",
				key: "harness-vault-test-model-change",
				display_name: "Model change credential",
			})
			const agent = await api.createResource("/v1/agents", {
				name: "model-change",
				model: { id: TEST_MODEL, provider_credential_id: id },
			})
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const path = `/v1/sessions/${session.id}`
			const select = (model: string) =>
				api.apiJson(`${path}/runtime`, {
					method: "POST",
					body: { model },
					signal,
				})
			const requestsBefore = provider.requests.length

			expect(await select(OTHER_TEST_MODEL)).toMatchObject({
				status: 200,
				body: { runtime: { model: { id: OTHER_TEST_MODEL } } },
			})
			expect(await api.replyAfterTurn(session.id, carried.save, 1)).toBe("Saved.")
			expect(await select(TEST_MODEL)).toMatchObject({
				status: 200,
				body: { runtime: { model: { id: TEST_MODEL } } },
			})
			expect(await api.replyAfterTurn(session.id, carried.read, 2)).toContain(carried.code)

			const requests = provider.requests.slice(requestsBefore)
			expect(requests.map(({ model }) => model)).toEqual([
				OTHER_TEST_MODEL,
				OTHER_TEST_MODEL,
				TEST_MODEL,
				TEST_MODEL,
			])
			expect(requests[2]?.userTexts).toEqual([carried.save, carried.read])
			expect(requests[2]?.assistantTexts).toEqual(["Saved."])
			expect(requests[3]?.toolOutputs.join("")).toContain(carried.code)
		},
	)

	for (const surface of ["sdk", "cli", "yaml", "mcp"] as const) {
		it(
			`uses the credential selected by ${surface} and refuses a further turn after revocation`,
			{ timeout: 90_000, tags: ["acceptance"] },
			async ({ task, signal }) => {
				if (!installed || !provider || !worker || !environmentId) {
					throw new Error("The native provider credential fixture did not start")
				}
				const baseUrl = worker.baseUrl
				const api = piSessionHelpers({
					baseUrl: () => baseUrl,
					agentId: () => "",
					environmentId: () => "",
				})
				const key = `reading-list-fixture-${surface}`
				const { id, path: credentialPath } = await saveProviderCredential(api, {
					provider: "openai",
					key,
					display_name: "Reading list credential",
				})

				const input = {
					name: "Reading list helper",
					model: { id: TEST_MODEL, provider_credential_id: id },
				}
				const entry = await installed.connect(baseUrl, "", environmentId, signal)
				const mcpUrl = surface === "mcp" ? await mcpAddress(worker.logs) : undefined
				if (surface === "mcp" && mcpUrl === undefined) {
					throw new Error("MCP Worker did not start")
				}
				const mcp =
					surface === "mcp"
						? await codingMcpClient(`${mcpUrl}/mcp`, baseUrl, "", environmentId)
						: undefined
				let agent: { readonly id: string } | undefined
				try {
					agent =
						surface === "mcp"
							? await mcp?.createAgent(input)
							: await entry.createAgent(surface, input)
				} finally {
					await mcp?.close()
				}
				if (agent === undefined) {
					throw new Error("The client did not return an Agent ID")
				}
				const pinned = await api.pollResourceReady<{ readonly version: number }>(
					`/v1/agents/${agent.id}`,
				)
				expect(pinned).toMatchObject({ model: input.model })
				const client = await installed.connect(baseUrl, agent.id, environmentId, signal)
				const sessionMcp =
					surface === "mcp"
						? await codingMcpClient(`${mcpUrl}/mcp`, baseUrl, agent.id, environmentId)
						: undefined
				try {
					const driver = surface === "mcp" ? sessionMcp?.driver : client[surface]
					if (driver === undefined) {
						throw new Error("The MCP client is unavailable")
					}
					const session = await driver.create([])
					const path = `/v1/sessions/${session.id}`
					const initial = await api.waitForSession(session.id, (state) => state.status === "idle")
					expect(initial).toMatchObject({
						agent: { id: agent.id, version: pinned.version, model: input.model },
					})
					const requestsBefore = provider.requests.length
					const prompt = "Sort the two titles in the reading list."
					await driver.send(session.id, prompt)
					await api.waitForSession(
						session.id,
						(state) => state.status === "idle" && state.turn === 1,
					)
					const published = (await api.listAllEvents(session.id)).filter(
						({ type }) => type === "agent.message",
					)
					expect(published).toMatchObject([{ content: [{ text: `Echo: ${prompt}` }] }])
					expect(
						provider.requests.slice(requestsBefore).map(({ authorization, lastUserText }) => ({
							usedSelectedCredential: authorization === `Bearer ${key}`,
							task: lastUserText,
						})),
					).toEqual([{ usedSelectedCredential: true, task: prompt }])
					const receipts = await api.apiJson(`${path}/usage/requests`)
					expect(receipts).toMatchObject({
						status: 200,
						body: { data: [{ turn: 1, status: "settled" }] },
					})

					expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(200)
					await driver.send(session.id, "Check the original reading list again.")
					await api.waitForSession(
						session.id,
						(state) => state.status === "idle" && state.turn === 2,
					)
					expect(provider.requests).toHaveLength(requestsBefore + 1)
					const later = await api.listAllEvents(session.id)
					expect(later.filter(({ type }) => type === "session.error")).toMatchObject([
						{ error: { type: "model_credential_unavailable" } },
					])
					expect(later.filter(({ type }) => type === "agent.message")).toEqual(published)
					expect(await api.apiJson(`${path}/usage/requests`)).toEqual(receipts)
				} finally {
					await sessionMcp?.close()
				}
			},
		)
	}
})
