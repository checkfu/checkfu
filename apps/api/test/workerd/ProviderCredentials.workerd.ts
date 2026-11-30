import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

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
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				canonicalOpenAI: true,
				oauthProviderUrl: `${provider.baseUrl}/responses`,
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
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
			for (const [id, key] of [
				[one, tokenOne],
				[two, tokenTwo],
			] as const) {
				const result = await api.apiFetch(`${path}/${id}`, {
					method: "PUT",
					body: { provider: "openai", display_name: id, key },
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
