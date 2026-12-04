import { once } from "node:events"
import { createServer } from "node:http"
import { text } from "node:stream/consumers"
import type { AutomationRunResource } from "@checkfu/sdk/Api"
import { expect, it } from "vitest"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

it(
	"routes a saved workflow decision through the Worker that holds its provider credential",
	{ tags: ["acceptance", "workflow-judgment-custody"], timeout: 120_000 },
	async ({ signal }) => {
		const calls: Array<{
			readonly endpoint: string | Array<string> | undefined
			readonly authorization: string | undefined
			readonly body: string
		}> = []
		const provider = createServer((request, response) => {
			void text(request).then(
				(body) => {
					calls.push({
						endpoint: request.headers["x-fixture-provider-url"],
						authorization: request.headers.authorization,
						body,
					})
					response.writeHead(200, { "content-type": "application/json" }).end(
						JSON.stringify({
							answers: { answer: { type: "noul", noul: 0.96 } },
							usage: { input_tokens: 7 },
						}),
					)
				},
				() => response.writeHead(400).end(),
			)
		})
		provider.listen(0, "127.0.0.1")
		await once(provider, "listening")
		const address = provider.address()
		if (address === null || typeof address === "string") {
			throw new Error("The decision provider fixture did not open a port.")
		}
		const providerUrl = `http://127.0.0.1:${address.port}`
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(providerUrl, providerUrl, undefined, {
				oauthProviderUrl: providerUrl,
				oauthProviderOrigin: "https://api.typesafe.ai",
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const { apiJson, apiFetch, createResource, pollResourceReady } = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const key = "stored-decision-fixture"
			const id = "pcrd_00000000000000000000000000000003"
			const credential = `/v1/provider_credentials/${id}`
			const stored = await apiFetch(credential, {
				method: "PUT",
				body: { provider: "typesafe", display_name: "Workflow fixture", key },
			})
			expect(stored.status).toBe(200)
			expect(await stored.text()).not.toContain(key)

			const agent = await createResource("/v1/agents", { name: "Review", model: "gpt-4o-mini" })
			const environment = await createResource("/v1/environments", { name: "Review" })
			const created = await apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": "workflow-judgment-custody" },
				body: {
					name: "Triage a sample",
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [userMessage("Review.")],
					start: "triage",
					nodes: {
						triage: {
							type: "decide",
							provider_credential_id: id,
							input: "{{trigger.body.summary}}",
							question: { type: "yes_no", ask: "Is this an incident?" },
							then: { yes: "page", no: null, unsure: null, error: "unavailable" },
						},
						page: { type: "end", result: "Page the team" },
						unavailable: { type: "end", result: "Decision unavailable" },
					},
				},
			})
			expect([201, 202], JSON.stringify(created.body)).toContain(created.status)
			const automation = await pollResourceReady<{ readonly id: string }>(
				`/v1/automations/${created.body.id}`,
			)
			const run = async () => {
				const queued = await apiJson<{ readonly id: string }>(
					`/v1/automations/${automation.id}/run_with_input`,
					{
						method: "POST",
						body: { input: { summary: "The service is down.", private: "Never send" } },
					},
				)
				expect(queued.status).toBe(201)
				const read = () =>
					apiJson<typeof AutomationRunResource.Encoded>(`/v1/automation_runs/${queued.body.id}`)
				await expect.poll(read, { timeout: 30_000 }).toMatchObject({
					status: 200,
					body: { status: "succeeded" },
				})
				return (await read()).body
			}
			const accepted = await run()
			expect(accepted).toMatchObject({
				session_id: null,
				result: "Page the team",
				steps: [{ node: "triage", exit: "yes", probability: 0.96 }, { node: "page" }],
			})
			expect(calls).toHaveLength(1)
			expect(calls[0]).toMatchObject({
				endpoint: "https://api.typesafe.ai/v1/systemone",
				authorization: `Bearer ${key}`,
			})
			expect(JSON.parse(calls[0]?.body ?? "")).toMatchObject({ state: "The service is down." })
			expect(calls[0]?.body).not.toContain("Never send")
			expect(JSON.stringify(accepted)).not.toContain(key)

			expect((await apiFetch(credential, { method: "DELETE" })).status).toBe(204)
			const refused = await run()
			expect(refused).toMatchObject({
				session_id: null,
				result: "Decision unavailable",
				steps: [
					{ node: "triage", exit: "error", error: { type: "judgment_credential_rejected" } },
					{ node: "unavailable" },
				],
			})
			expect(calls).toHaveLength(1)
		} finally {
			await worker?.stop()
			await new Promise<void>((resolve, reject) => {
				provider.close((error) => (error ? reject(error) : resolve()))
				provider.closeAllConnections()
			})
		}
	},
)
