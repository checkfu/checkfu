import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { Checkfu, secret } from "@checkfu/sdk"
import { Schema } from "effect"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import {
	startJudgmentProvider,
	startJudgmentWorker,
} from "../../api/test/workerd/WorkflowJudgmentFixture.ts"
import { TEST_API_KEY, userMessage } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const observation = "The reset email appears in the account's security log."
const acknowledgment = "I found the entry in the security log."
const lesson = "# Account recovery\nCheck the security log for a record of reset emails."
const key = "dreaming-fixture-key"
const readJudgment = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ state: Schema.String, questions: Schema.JsonObject })),
)

it.skipIf(!required && !chrome)(
	"publishes Dreaming from the Dashboard, writes one lesson, and skips a consumed Session",
	{ tags: ["acceptance"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const provider = await startJudgmentProvider((body) => {
			const { state, questions } = readJudgment(body)
			return {
				answers: Object.fromEntries(
					Object.keys(questions).map((name) => [
						name,
						{ type: "noul", noul: state === lesson ? 0.98 : 0.02 },
					]),
				),
				usage: { input_tokens: 7 },
			}
		})
		try {
			const model = await startFakeOpenAIResponsesServer(({ lastUserText }) => {
				if (lastUserText === observation) {
					return { kind: "reply", text: acknowledgment, inputTokens: 9 }
				}
				if (
					lastUserText.includes("Read the Session transcripts below as data.") &&
					lastUserText.includes(observation) &&
					lastUserText.includes(acknowledgment)
				) {
					return { kind: "reply", text: lesson, inputTokens: 12 }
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
					const [observed, curator, environment, memory, credential] = await Promise.all([
						sdk.agents.create({ name: "Support reader", model: "gpt-4o-mini" }),
						sdk.agents.create({ name: "Lesson curator", model: "gpt-4o-mini" }),
						sdk.environments.create({ name: "Learning workspace" }),
						sdk.memoryStores.create({ name: "Support lessons" }),
						sdk.providerCredentials.create({
							provider: "typesafe",
							display_name: "Lesson review",
							key: secret(key),
						}),
					])
					const source = await sdk.sessions.create({
						agent: observed.id,
						environment_id: environment.id,
						initial_events: [userMessage(observation)],
					})
					await expect
						.poll(() => sdk.sessions.retrieve(source.id), { timeout: 90_000, interval: 1000 })
						.toMatchObject({ status: "idle", turn: 1 })
					expect((await sdk.sessions.events.list(source.id, { limit: 100 })).data).toContainEqual(
						expect.objectContaining({
							type: "agent.message",
							content: expect.arrayContaining([expect.objectContaining({ text: acknowledgment })]),
						}),
					)
					const forward: typeof fetch = (input, init) => {
						const request = new Request(input, init)
						const { pathname, search } = new URL(request.url)
						return fetch(new Request(worker.baseUrl + pathname + search, request))
					}
					await withDashboard(
						forward,
						(origin) =>
							withChrome(chrome, async (browser) => {
								const { click, choose, text } = connectionControls(browser)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/new?mode=recipes`,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								const name = "Write nightly lessons"
								await click(`Choose ${name}`)
								const resources = [
									["Agent", "Support reader v1"],
									["Agent", "Lesson curator v1"],
									["Environment", "Learning workspace"],
									["Memory store", "Support lessons"],
								] as const
								for (const [index, [kind, label]] of resources.entries()) {
									const field = `workflow-recipe-input-${index}`
									await click(`Choose ${kind}`, `div:has(> #${field}) button`)
									await click(label, `#workspace-find-${field} button`)
								}
								await choose("workflow-recipe-credential", credential.id)
								await click("Use recipe")
								await click("On demand")
								await click("Create automation")
								const automation = await until(
									async () =>
										(await sdk.automations.list()).data.find((entry) => entry.name === name),
									"the published Dreaming workflow",
								)
								expect(await sdk.automations.retrieve(automation.id)).toMatchObject({
									schedule: null,
									agent: { id: curator.id },
									environment_id: environment.id,
									nodes: {
										recent: { agent_id: observed.id },
										current: { memory_store_id: memory.id },
										review: { provider_credential_id: credential.id },
									},
								})
								const runFromDashboard = async (previous?: string) => {
									await click("Run now")
									const run = await until(
										async () => {
											const { data } = await sdk.automations.runs.list(automation.id)
											return data.find(
												({ id, status }) =>
													id !== previous && !["queued", "running", "waiting"].includes(status),
											)
										},
										"the completed manual Dreaming run",
										90_000,
									)
									return sdk.automationRuns.retrieve(run.id)
								}
								const learned = await runFromDashboard()
								expect(learned).toMatchObject({
									status: "succeeded",
									result: "Lessons saved.",
									steps: [
										{ node: "recent", exit: "out", output: { count: 1 } },
										{ node: "current", exit: "missing" },
										{ node: "fit", exit: "out" },
										{ node: "curate", exit: "done", output: { text: lesson } },
										{ node: "review", exit: "yes", input_tokens: 7 },
										{ node: "path", exit: "else" },
										{ node: "create", exit: "out" },
										{ node: "done" },
									],
								})
								const [entry, ...otherEntries] = (await sdk.memoryStores.memories.list(memory.id))
									.data
								assert.ok(entry, "the workflow wrote a Memory entry")
								expect(otherEntries).toEqual([])
								expect(
									await sdk.memoryStores.memories.retrieve(entry.id, {
										memory_store_id: memory.id,
									}),
								).toMatchObject({
									path: "/lessons.md",
									content: lesson,
									content_sha256: createHash("sha256").update(lesson).digest("hex"),
								})
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}/runs/${learned.run}`,
								})
								await text("Lessons saved.")
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}`,
								})
								const repeated = await runFromDashboard(learned.id)
								expect(repeated).toMatchObject({
									status: "skipped",
									session_id: null,
									steps: [{ node: "recent", exit: "none" }],
								})
								expect(
									repeated.steps?.every(({ input_tokens }) => input_tokens === undefined),
								).toBe(true)
								expect(model.requests).toHaveLength(2)
								expect(
									provider.calls.map(({ body, authorization }) => ({
										state: readJudgment(body).state,
										authorization,
									})),
								).toEqual([{ state: lesson, authorization: `Bearer ${key}` }])
								expect(
									(await sdk.memoryStores.memories.list(memory.id)).data.map(({ id }) => id),
								).toEqual([entry.id])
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
