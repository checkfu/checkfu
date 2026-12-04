import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { ModelRequestUsage } from "@checkfu/sdk/ModelUsageLedger"
import { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import type { AgentHarness, ProviderCredentialProvider } from "@checkfu/sdk/Schemas"
import { once } from "node:events"
import { createServer } from "node:http"
import { text } from "node:stream/consumers"
import { pipeline } from "node:stream/promises"
import { setTimeout as delay } from "node:timers/promises"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { aliasOf, modelToolName, readVendorRequest } from "./HarnessProductMessages.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import { TEST_CUSTOM_API_KEY, startAlchemyDev, stripAnsi, userMessage } from "./WorkerdStack.ts"

const startProviderWorker = (
	baseUrl: string,
	signal?: AbortSignal,
	harnesses?: {
		readonly custodyUrl: string
		readonly fallbackMessagesUrl: string
		readonly customHarness: Awaited<
			ReturnType<typeof startScriptedCustomHarnessServer>
		>["registration"]
	},
) =>
	startAlchemyDev(baseUrl, baseUrl, undefined, {
		canonicalOpenAI: true,
		oauthProviderUrl: harnesses?.custodyUrl ?? baseUrl + "/responses",
		...(harnesses === undefined
			? {}
			: {
					anthropicBaseUrl: harnesses.fallbackMessagesUrl,
					openRouterBaseUrl: harnesses.fallbackMessagesUrl,
					compatibleGatewayBaseUrl: harnesses.fallbackMessagesUrl,
					customHarness: harnesses.customHarness,
				}),
		...(signal === undefined ? {} : { signal }),
		fixture: {
			config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
			stack: "ProviderCredentialsFixture",
			worker: "ApiWorker",
			harness: true,
		},
	})

const openAIEndpoint = "https://api.openai.com/v1/responses"
const anthropicEndpoint = "https://api.anthropic.com/v1/messages"
const openRouterResponsesEndpoint = "https://openrouter.ai/api/v1/responses"
const deepSeekEndpoint = "https://api.deepseek.com/anthropic/v1/messages"
const openRouterMessagesEndpoint = "https://openrouter.ai/api/v1/messages"
const openRouterChatEndpoint = "https://openrouter.ai/api/v1/chat/completions"
const rejectedCredentialPrefix = "rejected-model-credential-"

const startCustodyProxy = async (openAIUrl: string, messagesUrl: string) => {
	const targets = new Map([
		[openAIEndpoint, `${openAIUrl}/responses`],
		[openRouterResponsesEndpoint, `${openAIUrl}/responses`],
		[anthropicEndpoint, `${messagesUrl}/v1/messages`],
		[deepSeekEndpoint, `${messagesUrl}/v1/messages`],
		[`${anthropicEndpoint}?beta=true`, `${messagesUrl}/v1/messages`],
		[openRouterMessagesEndpoint, `${messagesUrl}/api/v1/messages`],
		[`${openRouterMessagesEndpoint}?beta=true`, `${messagesUrl}/api/v1/messages`],
		[openRouterChatEndpoint, `${messagesUrl}/api/v1/chat/completions`],
	])
	const calls: Array<{
		readonly url: string | undefined
		readonly authorization: string | undefined
		readonly apiKey: string | ReadonlyArray<string> | undefined
		readonly body: string
	}> = []
	const server = createServer((request, response) => {
		void (async () => {
			const endpoint = request.headers["x-fixture-provider-url"]
			const url = typeof endpoint === "string" ? endpoint : undefined
			const target = url === undefined ? undefined : targets.get(url)
			const authorization = request.headers.authorization
			const apiKey = request.headers["x-api-key"]
			const body = await text(request)
			calls.push({ url, authorization, apiKey, body })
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
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
				server.closeAllConnections()
			}),
	}
}

const deepSeekWireModel = "deepseek/deepseek-v4.1-flash"
const openRouterModel = `openrouter/${deepSeekWireModel}`
const reportedDeepSeekCost = 15
const credentialHarnesses = {
	pi: { provider: "openai", model: "gpt-4o-mini", endpoint: openAIEndpoint },
	codex: { provider: "openai", model: "gpt-5.4", endpoint: openAIEndpoint },
	custom: { provider: "openai", model: "checkfu/openai/gpt-4o-mini", endpoint: openAIEndpoint },
	opencode: {
		provider: "anthropic",
		model: "anthropic/claude-sonnet-5-5",
		endpoint: anthropicEndpoint,
	},
	"claude-code": {
		provider: "anthropic",
		model: "anthropic/claude-sonnet-4-6",
		endpoint: anthropicEndpoint,
	},
	deepseek: {
		provider: "openrouter",
		model: openRouterModel,
		endpoint: openRouterMessagesEndpoint,
	},
	antigravity: { provider: "openrouter", model: openRouterModel, endpoint: openRouterChatEndpoint },
	"grok-build": {
		provider: "openrouter",
		model: openRouterModel,
		endpoint: openRouterChatEndpoint,
	},
} satisfies Record<
	AgentHarness,
	{
		readonly provider: ProviderCredentialProvider
		readonly model: string
		readonly endpoint: string
	}
>

const credentialReply = "The saved credential was used."
const customModelTool = "checkfu_generate_text"
const customModelCall = "saved-key"
const budgetFollowUpModelCall = "budget-follow-up-model"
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
		(harness) =>
			harness !== "custom" &&
			contains(budgetWritePrompt(harness)) &&
			!contains(budgetContinuePrompt(harness)),
	)
const configuredGatewayPrompt = (harness: AgentHarness) =>
	`Confirm the configured gateway route for ${harness}.`

it(
	"uses each agent's chosen key and refuses a revoked key before another request",
	{
		tags: ["acceptance", "provider-credential-custody"],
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
			const one = "pcrd_00000000000000000000000000000001"
			const two = "pcrd_00000000000000000000000000000002"
			const tokenOne = "provider-fixture-one"
			const tokenTwo = "provider-fixture-two"
			let lastSession = ""
			let lastAgent = ""
			for (const [id, key] of [
				[one, tokenOne],
				[two, tokenTwo],
			] as const) {
				const result = await api.apiFetch(`${path}/${id}`, {
					method: "PUT",
					body: { provider: "openai", display_name: "Letters", key },
				})
				expect(result.status, await result.clone().text()).toBe(200)
				expect(await result.text()).not.toContain(key)
				const agent = await api.createResource<{ readonly id: string }>("/v1/agents", {
					name: id,
					model: { id: "gpt-4o-mini", provider_credential_id: id },
				})
				const session = await api.createResource<{ readonly id: string }>("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				lastSession = session.id
				lastAgent = agent.id
				const selectRuntime = (harness: string, model: string) =>
					api.apiFetch(`/v1/sessions/${session.id}/runtime`, {
						method: "POST",
						body: { harness, model },
					})
				for (const unsupported of [
					await selectRuntime("deepseek", "deepseek-flash"),
					await selectRuntime("pi", "claude-sonnet-5-5"),
				]) {
					expect(unsupported.status).toBe(400)
					expect(await unsupported.text()).toContain("active provider credential")
				}
				const supported = await selectRuntime("pi", "gpt-4o")
				expect(supported.status, await supported.clone().text()).toBe(200)
				expect(await supported.json()).toMatchObject({
					runtime: { harness: "pi", model: { id: "gpt-4o" } },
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
			expect(provider.requests.map((request) => request.model)).toEqual(["gpt-4o", "gpt-4o"])
			expect(provider.requests.map((request) => request.authorization)).toEqual([
				`Bearer ${tokenOne}`,
				`Bearer ${tokenTwo}`,
			])
			const latest = await api.apiFetch(`/v1/agents/${lastAgent}`, {
				method: "POST",
				body: { model: { id: "gpt-4o-mini", provider_credential_id: one } },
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
			expect((await api.apiFetch(`${path}/${two}`, { method: "DELETE" })).status).toBe(204)
			const listed = await api.apiFetch(path)
			expect(await listed.text()).not.toContain(tokenTwo)
			const rejected = await api.apiFetch("/v1/agents", {
				method: "POST",
				body: { name: "Revoked", model: { id: "gpt-4o-mini", provider_credential_id: two } },
			})
			expect(rejected.status).toBe(400)
			await api.replyAfterTurn(lastSession, "This turn uses a revoked key", 2)
			const events = await api.listAllEvents(lastSession)
			expect(events.filter(({ type }) => type === "session.error")).toMatchObject([
				{
					error: {
						type: "model_credential_unavailable",
						message:
							"This session’s model credential is no longer available. Choose an active model credential on the agent and start a new session.",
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

describe("Agent model credentials through public clients", () => {
	let installed: Awaited<ReturnType<typeof installCodingClients>> | undefined
	let provider: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>> | undefined
	let messages: Awaited<ReturnType<typeof startScriptedMessagesServer>> | undefined
	let custody: Awaited<ReturnType<typeof startCustodyProxy>> | undefined
	let custom: Awaited<ReturnType<typeof startScriptedCustomHarnessServer>> | undefined
	let worker: Awaited<ReturnType<typeof startProviderWorker>> | undefined
	let environmentId: string | undefined

	beforeAll(async () => {
		installed = await installCodingClients()
		provider = await startFakeOpenAIResponsesServer((request) => {
			if (
				includesBudgetWrite((prompt) => request.userTexts.includes(prompt)) &&
				!JSON.stringify(request.body.input).includes(budgetWrite.id)
			) {
				const name = request.toolNames.find(
					(offered) => (aliasOf(offered) ?? offered) === budgetWrite.tool,
				)
				if (name === undefined) {
					throw new Error("The model was not offered the workspace write tool.")
				}
				return {
					kind: "tool_call",
					name,
					callId: budgetWrite.id,
					arguments: budgetWrite.input,
				}
			}
			return { kind: "reply", text: `Echo: ${request.lastUserText}` }
		})
		messages = await startScriptedMessagesServer(({ model, path, body }) => {
			if (
				model === deepSeekWireModel &&
				path === "/api/v1/messages" &&
				body.includes(unpricedPrompt) &&
				!body.includes(resumeAfterUnpricedPrompt)
			) {
				return { text: credentialReply, usageFrames: { start: {}, delta: {} } }
			}
			const usage =
				model === deepSeekWireModel && path?.endsWith("/messages") === true
					? {
							usageFrames: {
								start: {
									input_tokens: 19,
									output_tokens: 0,
									cache_read_input_tokens: 0,
									cache_creation_input_tokens: 0,
								},
								delta: {
									input_tokens: 19,
									output_tokens: 7,
									cost: reportedDeepSeekCost / 1_000_000,
								},
							},
						}
					: {}
			if (path?.endsWith("/chat/completions")) {
				const request = readVendorRequest(body)
				if (
					request !== undefined &&
					includesBudgetWrite((prompt) => request.prompt.task === prompt) &&
					request.prompt.completed_tool_calls.length === 0
				) {
					return request.grok
						? {
								tool: "CallMcpTool",
								id: budgetWrite.id,
								input: {
									server: "checkfu",
									toolName: budgetWrite.tool,
									arguments: budgetWrite.input,
								},
							}
						: { ...budgetWrite, tool: `mcp_checkfu_${budgetWrite.tool}` }
				}
			} else if (
				includesBudgetWrite((prompt) => body.includes(prompt)) &&
				!body.includes(budgetWrite.id)
			) {
				const native = model === credentialHarnesses["claude-code"].model.slice("anthropic/".length)
				const name = modelToolName(body, budgetWrite.tool, native)
				if (name === undefined) {
					throw new Error("The model was not offered the workspace write tool.")
				}
				return { ...budgetWrite, ...usage, tool: name }
			}
			return {
				text: credentialReply,
				...usage,
				...(body.includes(configuredGatewayPrompt("antigravity"))
					? { waitForChatUsage: delay(3000) }
					: {}),
			}
		})
		custody = await startCustodyProxy(provider.baseUrl, messages.baseUrl)
		custom = await startScriptedCustomHarnessServer((request) => {
			if (!request.tools.some(({ name }) => name === customModelTool)) {
				return { version: 1, type: "error" }
			}
			const result = request.tool_results.find(({ id }) => id === customModelCall)
			if (
				request.input === budgetWritePrompt("custom") &&
				result !== undefined &&
				!result.is_error
			) {
				const written = request.tool_results.find(({ id }) => id === budgetWrite.id)
				if (written === undefined) {
					return {
						version: 1,
						type: "tool_call",
						id: budgetWrite.id,
						name: budgetWrite.tool,
						arguments: budgetWrite.input,
					}
				}
				if (written.is_error) {
					return { version: 1, type: "error" }
				}
				if (request.tool_results.some(({ id }) => id === budgetFollowUpModelCall)) {
					return {
						version: 1,
						type: "reply",
						text: "The custom harness received the final tool result.",
					}
				}
				return {
					version: 1,
					type: "tool_call",
					id: budgetFollowUpModelCall,
					name: customModelTool,
					arguments: { prompt: "Confirm the file was saved." },
				}
			}
			return result === undefined
				? {
						version: 1,
						type: "tool_call",
						id: customModelCall,
						name: customModelTool,
						arguments: { prompt: request.input },
					}
				: result.is_error
					? { version: 1, type: "error" }
					: { version: 1, type: "reply", text: result.text }
		})
		worker = await startProviderWorker(provider.baseUrl, undefined, {
			custodyUrl: custody.url,
			fallbackMessagesUrl: messages.baseUrl,
			customHarness: custom.registration,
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
				custom?.close(),
				provider?.close(),
				messages?.close(),
				installed?.close(),
			])
		}
	}, 30_000)

	it.for([
		{ harness: "codex", model: "openrouter/openai/gpt-5.4", endpoint: openRouterResponsesEndpoint },
		{
			harness: "claude-code",
			model: "openrouter/anthropic/claude-sonnet-4.6",
			endpoint: openRouterMessagesEndpoint,
		},
		{ harness: "antigravity", model: openRouterModel, endpoint: openRouterChatEndpoint },
		{ harness: "grok-build", model: openRouterModel, endpoint: openRouterChatEndpoint },
	] as const)(
		"reports one rejected provider credential without retrying the $harness request",
		{ timeout: 150_000, tags: ["acceptance", "native-provider-credential-rejection"] },
		async ({ harness, model, endpoint }, { task, signal, onTestFinished }) => {
			if (!worker || !environmentId || !custody || !installed) {
				throw new Error("The native provider credential fixture did not start.")
			}
			Object.assign(task.meta, {
				contractClause: harness,
				candidateIntegrity: installed.candidateIntegrity,
			})
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const id = ProviderCredentialId.make("pcrd_" + crypto.randomUUID().replaceAll("-", ""))
			const key = rejectedCredentialPrefix + id
			const credentialPath = `/v1/provider_credentials/${id}`
			expect(
				(
					await api.apiFetch(credentialPath, {
						method: "PUT",
						body: { provider: "openrouter", key, display_name: "Rejected gateway credential" },
					})
				).status,
			).toBe(200)
			onTestFinished(async () => {
				expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(204)
			})
			const agent = await api.createResource("/v1/agents", {
				name: harness,
				harness,
				model: { id: model, provider_credential_id: id },
			})
			const clients = await installed.connect(baseUrl, agent.id, environmentId, signal)
			const session = await clients.sdk.create([])
			const prompt = `Try the rejected credential for ${harness}.`
			const writer = harness === "codex" || harness === "grok-build" ? clients.yaml : clients.cli
			await writer.send(session.id, prompt)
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
						type: "model_credential_rejected",
						message:
							"The model provider rejected the credential. Choose an active credential on the Agent and start a new Session, or update the deployment’s provider key.",
						retry_status: { type: "exhausted" },
					},
				},
			])
			const saved = await errors()
			const mcpUrl = stripAnsi(worker.logs.join("")).match(
				/\[McpWorker\] ready at (http:\/\/[^\s]+)/u,
			)?.[1]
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
					body: { data: [{ provider: "openrouter", status: "settled", turn: 1, usage: null }] },
				})
		},
	)

	for (const surface of ["sdk", "cli", "yaml", "mcp"] as const) {
		it(
			`creates, pauses spending, and clears the limit through ${surface} without starting a turn`,
			{ timeout: 90_000, tags: ["acceptance", `session-spend-limit-${surface}`] },
			async ({ task, signal }) => {
				if (!installed || !provider || !worker || !environmentId) {
					throw new Error("The model spend limit fixture did not start.")
				}
				Object.assign(task.meta, { candidateIntegrity: installed.candidateIntegrity })
				const baseUrl = worker.baseUrl
				const api = piSessionHelpers({
					baseUrl: () => baseUrl,
					agentId: () => "",
					environmentId: () => "",
				})
				const agent = await api.createResource("/v1/agents", {
					name: "Reading list helper",
					model: "gpt-4o-mini",
				})
				const mcpUrl = stripAnsi(worker.logs.join("")).match(
					/\[McpWorker\] ready at (http:\/\/[^\s]+)/u,
				)?.[1]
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
						expect(await spendLimit.set(session.id, limit)).toMatchObject({
							session_id: session.id,
							limit_micro_usd: limit,
						})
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
		{ timeout: 180_000, tags: ["acceptance", "harness-session-spend-limit"] },
		async ({ harness, model, provider: providerId, endpoint }, { task, onTestFinished }) => {
			Object.assign(task.meta, { contractClause: harness })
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
			const credentialId = ProviderCredentialId.make(
				`pcrd_${crypto.randomUUID().replaceAll("-", "")}`,
			)
			const key = `session-spend-fixture-${harness}`
			const credentialPath = `/v1/provider_credentials/${credentialId}`
			const credential = await api.apiJson(credentialPath, {
				method: "PUT",
				body: { provider: providerId, display_name: "Reading list fixture", key },
			})
			expect(credential.status).toBe(200)
			onTestFinished(async () => {
				expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(204)
			})
			const requests = () =>
				calls.filter(
					({ authorization, apiKey }) => authorization === `Bearer ${key}` || apiKey === key,
				)
			const agent = await api.createResource("/v1/agents", {
				name: "Reading list helper",
				harness,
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
				const saved = await api.apiJson(`${usagePath}/limit`, {
					method: "POST",
					body: { limit_micro_usd: amount },
				})
				expect(saved).toMatchObject({ status: 200, body: { limit_micro_usd: amount } })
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
			await expect.poll(async () => (await spent()) ?? 0).toBeGreaterThan(0)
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
								...(harness === "deepseek"
									? { cost: { type: "provider_reported", micro_usd: reportedDeepSeekCost } }
									: {}),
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
			await expect.poll(spent).toBeGreaterThanOrEqual(cap)
			expectDispatch(1, writePrompt)
			if (harness === "custom") {
				const completed = custom?.calls
					.filter(({ input }) => input === writePrompt)
					.map(({ tool_results }) => tool_results.map(({ id, is_error }) => [id, is_error]))
				const managed = [[customModelCall, false]]
				const written = [...managed, [budgetWrite.id, false]]
				expect(completed).toEqual([
					[],
					managed,
					written,
					[...written, [budgetFollowUpModelCall, true]],
				])
			}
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
			const writes = events.filter(
				({ type, name }) => type === "agent.tool_use" && name === budgetWrite.tool,
			)
			expect(writes).toMatchObject([{ input: budgetWrite.input }])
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
		{ timeout: 180_000, tags: ["acceptance", "session-spend-limit-unpriced"] },
		async ({ task, onTestFinished }) => {
			Object.assign(task.meta, { contractClause: "settled-unpriced-recovery" })
			if (!worker || !provider || !messages || !custody || !environmentId) {
				throw new Error("The model spend limit fixture did not start.")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const credentialId = ProviderCredentialId.make(
				`pcrd_${crypto.randomUUID().replaceAll("-", "")}`,
			)
			const credentialPath = `/v1/provider_credentials/${credentialId}`
			const { provider: providerId, model, endpoint } = credentialHarnesses.deepseek
			expect(
				(
					await api.apiJson(credentialPath, {
						method: "PUT",
						body: {
							provider: providerId,
							display_name: "Unpriced request fixture",
							key: "unpriced-fixture",
						},
					})
				).status,
			).toBe(200)
			onTestFinished(async () => {
				expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(204)
			})
			const agent = await api.createResource("/v1/agents", {
				name: "Reading list cost check",
				harness: "deepseek",
				model: { id: model, provider_credential_id: credentialId },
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
					prompts.map(() => endpoint),
				)
				expect(messageRequests.map(({ model }) => model)).toEqual(
					prompts.map(() => deepSeekWireModel),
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

			const limitPath = `${path}/usage/limit`
			expect(await api.apiJson(path)).toMatchObject({
				status: 200,
				body: { model_spend_limit_micro_usd: limit, status: "idle", turn: 2 },
			})
			expect(
				await api.apiJson(limitPath, {
					method: "POST",
					body: { limit_micro_usd: null },
				}),
			).toMatchObject({ status: 200, body: { session_id: session.id, limit_micro_usd: null } })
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
							cost: { type: "provider_reported", micro_usd: reportedDeepSeekCost },
						},
					],
				},
			})
			expect(resumed.body.data.filter(({ turn }) => turn === 1)).toEqual(settled.body.data)
		},
	)

	const responses = { model: "custom-local/openai/gpt-5.4", path: "/v1/responses" }
	const messagesRoute = {
		model: "fixture-messages/anthropic/claude-sonnet-4.6",
		path: "/v1/messages",
	}
	const chat = { model: "fixture-completions/openai/gpt-4o-mini", path: "/api/v1/chat/completions" }
	const configuredGatewayHarnesses = {
		pi: responses,
		codex: responses,
		"claude-code": messagesRoute,
		opencode: messagesRoute,
		antigravity: chat,
		"grok-build": chat,
		deepseek: { ...messagesRoute, model: "fixture-messages/deepseek/deepseek-v4.1-flash" },
		custom: { ...chat, model: `checkfu/${chat.model}` },
	} satisfies Record<AgentHarness, { model: string; path: string }>

	it.for(AGENT_HARNESSES.map((harness) => ({ harness, ...configuredGatewayHarnesses[harness] })))(
		"uses deployment-configured model gateways over the provider protocol for $harness",
		{ timeout: 150_000, tags: ["acceptance", "harness-configured-gateway-protocols"] },
		async ({ harness, model, path }, { task, expect }) => {
			Object.assign(task.meta, { contractClause: harness })
			if (!worker || !environmentId || !provider || !messages) {
				throw new Error("The configured gateway fixture did not start.")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const agent = await api.createResource("/v1/agents", { name: harness, harness, model })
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
			const receiptReadStarted = performance.now()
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
			Object.assign(task.meta, {
				gatewayReceiptReadMs: Math.round(performance.now() - receiptReadStarted),
			})
		},
	)

	it.for([
		{ harness: "pi", model: openRouterModel, endpoint: openRouterChatEndpoint },
		{ harness: "codex", model: "openrouter/openai/gpt-5.4", endpoint: openRouterResponsesEndpoint },
		{
			harness: "claude-code",
			model: "openrouter/anthropic/claude-sonnet-4.6",
			endpoint: openRouterMessagesEndpoint,
		},
		{
			harness: "opencode",
			model: "openrouter/anthropic/claude-sonnet-4.6",
			endpoint: openRouterMessagesEndpoint,
		},
		{
			harness: "custom",
			model: "checkfu/openrouter/openai/gpt-4o-mini",
			endpoint: openRouterChatEndpoint,
		},
	] as const)(
		"sends a saved OpenRouter credential over the native provider protocol for $harness",
		{ timeout: 150_000, tags: ["acceptance", "harness-openrouter-protocols"] },
		async ({ harness, model, endpoint }, { task, onTestFinished }) => {
			Object.assign(task.meta, { contractClause: harness })
			if (worker === undefined || custody === undefined || environmentId === undefined) {
				throw new Error("The OpenRouter compatibility fixture did not start.")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const id = ProviderCredentialId.make("pcrd_" + crypto.randomUUID().replaceAll("-", ""))
			const key = `gateway-protocol-fixture-${harness}`
			const path = `/v1/provider_credentials/${id}`
			expect(
				(
					await api.apiJson(path, {
						method: "PUT",
						body: { provider: "openrouter", display_name: "Gateway key", key },
					})
				).status,
			).toBe(200)
			onTestFinished(async () => {
				expect((await api.apiFetch(path, { method: "DELETE" })).status).toBe(204)
			})
			const agent = await api.createResource("/v1/agents", {
				name: harness,
				harness,
				model: { id: model, provider_credential_id: id },
			})
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const prompt = `Confirm ${harness}'s saved gateway route.`
			const prior = custody.calls.length
			expect(await api.replyAfterTurn(session.id, prompt, 1)).toBe(
				harness === "codex" ? `Echo: ${prompt}` : credentialReply,
			)
			expect(
				custody.calls.slice(prior).map(({ url, authorization, apiKey, body }) => ({
					url: url?.split("?")[0],
					verified: authorization === `Bearer ${key}` && apiKey === undefined,
					prompt: body.includes(prompt),
				})),
			).toEqual([{ url: endpoint, verified: true, prompt: true }])
			const receiptReadStarted = performance.now()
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
			Object.assign(task.meta, {
				gatewayReceiptReadMs: Math.round(performance.now() - receiptReadStarted),
			})
		},
	)

	it.for([
		...AGENT_HARNESSES.map((harness) => ({
			harness,
			clause: harness,
			configuration: credentialHarnesses[harness],
		})),
		{
			harness: "deepseek" as const,
			clause: "deepseek-direct",
			configuration: {
				provider: "deepseek" as const,
				model: "deepseek-flash",
				endpoint: deepSeekEndpoint,
			},
		},
	])(
		"uses a saved model credential and refuses its revoked key using $clause",
		{ timeout: 150_000, tags: ["acceptance", "harness-model-credential-custody"] },
		async ({ harness, clause, configuration }, { task, signal }) => {
			Object.assign(task.meta, { contractClause: clause })
			if (!worker || !environmentId || !custody || !provider || !messages || !custom) {
				throw new Error("The harness model credential fixture did not start")
			}
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const id = ProviderCredentialId.make("pcrd_" + crypto.randomUUID().replaceAll("-", ""))
			const key = `harness-vault-test-${harness}`
			const credentialPath = `/v1/provider_credentials/${id}`
			const saved = await api.apiFetch(credentialPath, {
				method: "PUT",
				body: { provider: configuration.provider, key, display_name: "Harness credential" },
			})
			expect(saved.status).toBe(200)
			expect(await saved.text()).not.toContain(key)
			const model = { id: configuration.model, provider_credential_id: id }
			const agent = await api.createResource("/v1/agents", { name: harness, harness, model })
			const session = await api.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const path = `/v1/sessions/${session.id}`
			expect(await api.apiJson(path)).toMatchObject({
				status: 200,
				body: { agent: { id: agent.id, harness, model } },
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
			const secondPrompt = "Check the same note after selecting Codex."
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
			const completed = harness === "pi" ? 2 : 1
			if (harness === "pi") {
				const select = (harness: AgentHarness, model: string) =>
					api.apiJson(`${path}/runtime`, { method: "POST", body: { harness, model } })
				expect((await select("claude-code", credentialHarnesses["claude-code"].model)).status).toBe(
					400,
				)
				expect(await select("codex", credentialHarnesses.codex.model)).toMatchObject({
					status: 200,
					body: {
						id: session.id,
						agent: { id: agent.id, harness, model },
						runtime: { harness: "codex", model: { id: credentialHarnesses.codex.model } },
					},
				})
				expect(await api.replyAfterTurn(session.id, secondPrompt, 2)).toBe(`Echo: ${secondPrompt}`)
			}
			const dispatched = calls.slice(callsBefore)
			const prompts = harness === "pi" ? [firstPrompt, secondPrompt] : [firstPrompt]
			expect(
				dispatched.map(({ url, authorization, apiKey, body }, index) => {
					const prompt = prompts[index]
					return {
						url: url?.split("?")[0],
						isSelectedKey:
							configuration.provider === "anthropic" || configuration.provider === "deepseek"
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
				.poll(async () => {
					const { status, body } = await receipts()
					return { status, requests: [...body.data].sort((a, b) => a.turn - b.turn) }
				})
				.toMatchObject({ status: 200, requests: expected })
			const beforeRevocation = await receipts()
			const published = await committed()
			const successfulCalls = calls.length
			const successfulResponses = responses.length
			const successfulMessages = messageCalls.length
			const customSteps = custom.calls.length
			if (harness === "custom") {
				const steps = custom.calls.filter(({ input }) => input === firstPrompt)
				expect(steps).toHaveLength(2)
				expect(JSON.stringify(steps)).not.toContain(key)
			}
			expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(204)
			await send("Check the note once more.", completed + 1)
			await expect
				.poll(async () =>
					(await api.listAllEvents(session.id)).filter(({ type }) => type === "session.error"),
				)
				.toMatchObject([{ error: { type: "model_credential_unavailable" } }])
			expect(await committed()).toEqual(published)
			expect(await receipts()).toEqual(beforeRevocation)
			expect(calls).toHaveLength(successfulCalls)
			expect(responses).toHaveLength(successfulResponses)
			expect(messageCalls).toHaveLength(successfulMessages)
			expect(custom.calls).toHaveLength(customSteps)
		},
	)

	for (const surface of ["sdk", "cli", "yaml", "mcp"] as const) {
		it(
			`uses the credential selected by ${surface} and refuses a further turn after revocation`,
			{ timeout: 90_000, tags: ["acceptance", `provider-model-binding-${surface}`] },
			async ({ task, signal }) => {
				if (!installed || !provider || !worker || !environmentId) {
					throw new Error("The native provider credential fixture did not start")
				}
				Object.assign(task.meta, { candidateIntegrity: installed.candidateIntegrity })
				const baseUrl = worker.baseUrl
				const api = piSessionHelpers({
					baseUrl: () => baseUrl,
					agentId: () => "",
					environmentId: () => "",
				})
				const id = ProviderCredentialId.make("pcrd_" + crypto.randomUUID().replaceAll("-", ""))
				const key = `reading-list-fixture-${surface}`
				const credentialPath = `/v1/provider_credentials/${id}`
				const saved = await api.apiFetch(credentialPath, {
					method: "PUT",
					body: { provider: "openai", key, display_name: "Reading list credential" },
				})
				expect(saved.status).toBe(200)
				expect(await saved.text()).not.toContain(key)

				const input = {
					name: "Reading list helper",
					model: { id: "gpt-4o-mini", provider_credential_id: id },
				}
				const entry = await installed.connect(baseUrl, "", environmentId, signal)
				const mcpUrl = stripAnsi(worker.logs.join("")).match(
					/\[McpWorker\] ready at (http:\/\/[^\s]+)/u,
				)?.[1]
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

					expect((await api.apiFetch(credentialPath, { method: "DELETE" })).status).toBe(204)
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
