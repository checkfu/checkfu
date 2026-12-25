import type { EvalRunResource } from "@checkfu/sdk/Api"
import { expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { startJudgmentProvider, startJudgmentWorker } from "./WorkflowJudgmentFixture.ts"

const POLITE = "Does the reply ask politely?"
const SHORT = "Is the reply short?"
const DECISION_MODEL = "jev"

it(
	"keeps an eval grader's answer when the Worker is killed at the next one, and finishes by itself",
	{ tags: ["acceptance"], timeout: 480_000 },
	async ({ signal }) => {
		const asked: Array<string> = []
		const cutOff = Promise.withResolvers<object>()
		let restarted = false
		const provider = await startJudgmentProvider((body) => {
			const rubric = [POLITE, SHORT].find((one) => body.includes(one))
			if (rubric === undefined) {
				return {}
			}
			asked.push(rubric)
			return rubric === SHORT && !restarted
				? cutOff.promise
				: {
						answers: { answer: { type: "noul", noul: 0.9 } },
						usage: { input_tokens: rubric === POLITE ? 100 : 1000 },
					}
		})
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Please send the invoice.",
		}))
		let worker: Awaited<ReturnType<typeof startJudgmentWorker>> | undefined
		const stages = new Set<string>()
		try {
			worker = await startJudgmentWorker(provider.url, model.baseUrl, signal)
			stages.add(worker.stage)
			const { apiJson, createResource, pollResourceReady } = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const credential = await createResource("/v1/provider_credentials", {
				provider: "typesafe",
				display_name: "Eval fixture",
				key: "eval-fixture",
			})
			const [agent, environment] = await Promise.all([
				createResource("/v1/agents", { name: "Ask for an invoice", model: TEST_MODEL }),
				createResource("/v1/environments", { name: "Eval" }),
			])
			const set = await createResource("/v1/eval_sets", {
				name: "Manners",
				cases: [{ id: "invoice", input: "Ask for the invoice." }],
				graders: [POLITE, SHORT].map((rubric) => ({
					type: "rubric",
					rubric,
					model: DECISION_MODEL,
					provider_credential_id: credential.id,
				})),
			})
			const run = await createResource("/v1/eval_runs", {
				eval_set_id: set.id,
				agent_id: agent.id,
				environment_id: environment.id,
			})

			await expect.poll(() => asked, { timeout: 90_000 }).toEqual([POLITE, SHORT])
			await worker.crash()
			restarted = true
			worker = await startJudgmentWorker(provider.url, model.baseUrl, signal, worker.stage)

			// No request reads the run here: the session's alarm asks again once the lost pass's claim ends.
			await expect.poll(() => asked.length, { timeout: 240_000 }).toBeGreaterThan(2)
			const finished = await pollResourceReady<typeof EvalRunResource.Encoded>(
				`/v1/eval_runs/${run.id}`,
				({ status }) => status === "completed",
				30_000,
				signal,
			)
			expect(finished).toMatchObject({
				summary: { cases: 1, passed: 1, failed: 0 },
				results: [
					{
						case_id: "invoice",
						text: "Please send the invoice.",
						grades: [
							{ type: "rubric", passed: true },
							{ type: "rubric", passed: true },
						],
					},
				],
			})
			expect(finished.results[0]?.grades).toHaveLength(2)
			expect(asked).toEqual([POLITE, SHORT, SHORT])
			expect(model.requests).toHaveLength(1)
			// The question the kill cut off has no answer, so it is not counted.
			const usage = await apiJson<{ readonly groups?: ReadonlyArray<object> }>(
				"/v1/usage?group_by=model",
			)
			expect(usage.body.groups).toContainEqual(
				expect.objectContaining({ key: DECISION_MODEL, requests: 2, input_tokens: 1100 }),
			)
		} finally {
			try {
				await worker?.stop()
			} finally {
				await Promise.all([provider.close(), model.close(), removeCrashedRuntimes(stages)])
			}
		}
	},
)
