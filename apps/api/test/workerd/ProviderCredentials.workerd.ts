import { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, stripAnsi } from "./WorkerdStack.ts"

const startProviderWorker = (baseUrl: string, signal?: AbortSignal) =>
	startAlchemyDev(baseUrl, baseUrl, undefined, {
		canonicalOpenAI: true,
		oauthProviderUrl: baseUrl + "/responses",
		...(signal === undefined ? {} : { signal }),
		fixture: {
			config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
			stack: "ProviderCredentialsFixture",
			worker: "ApiWorker",
			harness: true,
		},
	})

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
	let worker: Awaited<ReturnType<typeof startProviderWorker>> | undefined
	let environmentId: string | undefined

	beforeAll(async () => {
		installed = await installCodingClients()
		provider = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: `Echo: ${request.lastUserText}`,
		}))
		worker = await startProviderWorker(provider.baseUrl)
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
			try {
				await provider?.close()
			} finally {
				await installed?.close()
			}
		}
	}, 30_000)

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
