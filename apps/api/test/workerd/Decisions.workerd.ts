import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, expect, it } from "vitest"
import { apiAt, startAlchemyDev } from "./WorkerdStack.ts"
import { startJudgmentProvider } from "./WorkflowJudgmentFixture.ts"

const KEY = "stored-decision-fixture"
const INCIDENT = { type: "yes_no", ask: "Is this an incident?" }
let provider: Awaited<ReturnType<typeof startJudgmentProvider>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
const { apiJson } = apiAt(() => worker?.baseUrl ?? "")

const created = async (path: string, body: unknown, headers = {}) => {
	const made = await apiJson<{ readonly id: string }>(path, { method: "POST", body, headers })
	expect(made.status, `${path}: ${JSON.stringify(made.body)}`).toBe(201)
	return made.body.id
}
// Saving a key also reads the provider's model list, so count decisions only.
const asked = () =>
	provider.calls.filter(({ endpoint }) => endpoint === "https://api.typesafe.ai/v1/systemone")

beforeAll(async () => {
	provider = await startJudgmentProvider((body) =>
		body.includes("Which team")
			? {
					answers: { answer: { type: "choice", probabilities: { billing: 0.1, web: 0.9 } } },
					usage: { input_tokens: 40 },
				}
			: { answers: { answer: { type: "noul", noul: 0.96 } }, usage: { input_tokens: 30 } },
	)
	worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
		oauthProviderUrl: provider.url,
		waitForApply: true,
		fixture: {
			config: "apps/api/test/workerd/WorkflowStandaloneModelFixture.stack.ts",
			stack: "WorkflowStandaloneModelFixture",
			worker: "ApiWorker",
		},
	})
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await provider?.close()
	}
}, 60_000)

it(
	"answers direct decisions and a workflow preview with a stored key, counts each question, and asks nothing once the budget is spent",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		const headers = { [WORKSPACE_HEADER]: await created("/v1/workspaces", { name: "Triage" }) }
		const post = (path: string, body: unknown) => apiJson(path, { method: "POST", body, headers })
		const provider_credential_id = await created(
			"/v1/provider_credentials",
			{ provider: "typesafe", display_name: "Decisions", key: KEY },
			headers,
		)
		await created(
			"/v1/budgets",
			{
				name: "Token cap",
				scope_kind: "workspace",
				metric: "total_tokens",
				window_kind: "lifetime",
				soft_limit: 0,
				hard_limit: 100,
				action: "block",
			},
			headers,
		)
		const counted = (requests: number, total_tokens: number) =>
			expect
				.poll(async () => (await apiJson("/v1/usage", { headers })).body, { timeout: 20_000 })
				.toMatchObject({ totals: { requests, total_tokens } })
		const decisions = {
			provider_credential_id,
			decisions: [
				{ input: "The service is down.", question: INCIDENT },
				{
					input: "The login page is blank.",
					question: {
						type: "choose",
						ask: "Which team owns this?",
						options: { billing: "Payments.", web: "The website." },
					},
				},
			],
		}
		const preview = {
			start: "triage",
			nodes: {
				triage: {
					type: "decide",
					provider_credential_id,
					input: "{{trigger.body.summary}}",
					question: INCIDENT,
					then: { yes: "page", no: null, unsure: null, error: null },
				},
				page: { type: "end", result: "Page the team" },
			},
			trigger: { body: { summary: "Checkout fails." } },
		}

		expect(await post("/v1/decisions", decisions)).toMatchObject({
			status: 200,
			body: {
				type: "decision_list",
				decisions: [
					{ answer: "yes", probability: 0.96, input_tokens: 30 },
					{ answer: "web", probability: 0.9, input_tokens: 40 },
				],
			},
		})
		expect(asked()).toHaveLength(2)
		expect(asked().map(({ authorization }) => authorization)).toEqual([
			`Bearer ${KEY}`,
			`Bearer ${KEY}`,
		])
		await counted(2, 70)

		const previewed = await post("/v1/automations/test", preview)
		expect(previewed.status, JSON.stringify(previewed.body)).toBe(200)
		expect(previewed.body).toMatchObject({
			error: null,
			steps: [
				{ node: "triage", exit: "yes" },
				{ node: "page", type: "end" },
			],
		})
		expect(asked()).toHaveLength(3)
		expect(asked()[2]?.body).toContain("Checkout fails.")
		await counted(3, 100)

		expect(await post("/v1/decisions", decisions)).toMatchObject({ status: 429 })
		expect(await post("/v1/automations/test", preview)).toMatchObject({
			status: 200,
			body: { steps: [{ node: "triage", exit: "error", error: { type: "budget_reached" } }] },
		})
		expect(asked()).toHaveLength(3)
		await counted(3, 100)
	},
)
