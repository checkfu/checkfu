import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import {
	startJudgmentProvider,
	startJudgmentWorker,
} from "../../api/test/workerd/WorkflowJudgmentFixture.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const original = "I will take a look."
const revised = "Open Account Settings and select Reset Password."
const key = "outcomes-fixture-key"
const readJudgment = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ state: Schema.String, questions: Schema.JsonObject })),
)

it.skipIf(!required && !chrome)(
	"publishes Outcomes from the Dashboard and revises a draft in one native Session",
	{ tags: ["acceptance"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const provider = await startJudgmentProvider((body) => {
			const { state, questions } = readJudgment(body)
			return {
				answers: Object.fromEntries(
					Object.keys(questions).map((name) => [
						name,
						{ type: "noul", noul: state === revised ? 0.98 : 0.02 },
					]),
				),
				usage: { input_tokens: 7 },
			}
		})
		try {
			const model = await startFakeOpenAIResponsesServer(({ lastUserText }) => {
				if (lastUserText.includes("Revise your previous reply")) {
					return { kind: "reply", text: revised, inputTokens: 12 }
				}
				if (lastUserText.includes("Draft a short customer reply")) {
					return { kind: "reply", text: original, inputTokens: 10 }
				}
				return { kind: "http_error", status: 400, message: "Unexpected Agent task." }
			})
			try {
				const worker = await startJudgmentWorker(provider.url, model.baseUrl, signal)
				const sdk = new Checkfu({
					dangerouslyAllowBrowser: true,
					baseURL: worker.baseUrl,
					apiKey: TEST_API_KEY,
				})
				try {
					const [agent, environment, credential] = await Promise.all([
						sdk.agents.create({ name: "Drafting", harness: "pi", model: "gpt-4o-mini" }),
						sdk.environments.create({ name: "Customer replies" }),
						sdk.providerCredentials.create({
							provider: "typesafe",
							display_name: "Review credential",
							key: Redacted.make(key),
						}),
					])
					const forward: typeof fetch = (input, init) => {
						const request = new Request(input, init)
						const { pathname, search } = new URL(request.url)
						return fetch(new Request(worker.baseUrl + pathname + search, request))
					}
					await withDashboard(
						forward,
						(origin) =>
							withChrome(chrome, async (browser) => {
								const { click, choose, fill, text } = connectionControls(browser)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/new?mode=recipes`,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Choose Draft until it passes")
								await fill("#workflow-recipe-input-0", agent.id)
								await fill("#workflow-recipe-input-1", environment.id)
								await choose("workflow-recipe-credential", credential.id)
								await click("Use recipe")
								await click("Create automation")
								const automation = await until(
									async () =>
										(await sdk.automations.list()).data.find(
											({ name }) => name === "Draft until it passes",
										),
									"the published Outcomes workflow",
								)
								expect(await sdk.automations.retrieve(automation.id)).toMatchObject({
									nodes: { draft: { criteria: { provider_credential_id: credential.id } } },
								})
								await click("Run with input")
								await fill(
									"#automation-run-json",
									'{"summary":"The customer needs a password reset."}',
								)
								await click("Start run")
								const settled = await until(
									async () => {
										const { data } = await sdk.automations.runs.list(automation.id)
										return data.find(({ status }) => status === "succeeded" || status === "failed")
									},
									"the completed Outcomes workflow",
									120_000,
								)
								expect(settled).toMatchObject({
									status: "succeeded",
									result: revised,
									session_id: null,
								})
								const run = await sdk.automationRuns.retrieve(settled.id)
								expect(run.steps).toMatchObject([
									{
										node: "draft",
										exit: "done",
										output: { text: revised },
										criteria: [
											{
												attempt: 1,
												input_tokens: 7,
												checks: { next_action: { answer: "no" }, no_promises: { answer: "no" } },
											},
											{
												attempt: 2,
												input_tokens: 7,
												checks: { next_action: { answer: "yes" }, no_promises: { answer: "yes" } },
											},
										],
									},
									{ node: "complete", type: "end" },
								])
								const sessionId = run.steps?.[0]?.session_id
								assert.ok(sessionId)
								const { data: events } = await sdk.sessions.events.list(sessionId, { limit: 100 })
								expect(events.filter(({ type }) => type === "user.message")).toHaveLength(2)
								expect(model.requests.map(({ lastUserText }) => lastUserText)).toEqual([
									expect.stringContaining("The customer needs a password reset."),
									expect.stringContaining("Revise your previous reply"),
								])
								expect(
									provider.calls.map(({ body, authorization }) => ({
										draft: readJudgment(body).state,
										authorization,
									})),
								).toEqual([
									{ draft: original, authorization: `Bearer ${key}` },
									{ draft: revised, authorization: `Bearer ${key}` },
								])
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}/runs/${settled.run}`,
								})
								await text(revised)
							}),
						TEST_API_KEY,
						worker.baseUrl,
					)
				} finally {
					await sdk.close()
					await worker.stop()
				}
			} finally {
				await model.close()
			}
		} finally {
			await provider.close()
		}
	},
)
