import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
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
const weak = { title: "Something broke", description: "No steps available." }
const report = {
	title: "Export stalls",
	description: "Open Reports, select CSV, and export a report with 1,000 rows.",
}
const prompt = "Review Export stalls and propose the next action."
const reply = "Compare an export of 1,000 rows with an export of 10 rows."
const key = "issue-review-fixture-key"
const readJudgment = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ state: Schema.String, questions: Schema.JsonObject })),
)
const readReceipt = Schema.decodeUnknownSync(Schema.Struct({ run_id: Schema.String }))

it.skipIf(!required && !chrome)(
	"screens signed issue deliveries from a Dashboard recipe and opens only one Session across replay",
	{ tags: ["acceptance"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const provider = await startJudgmentProvider((body) => {
			const { state, questions } = readJudgment(body)
			return {
				answers: Object.fromEntries(
					Object.keys(questions).map((name) => [
						name,
						{ type: "noul", noul: state.includes(report.description) ? 0.98 : 0.02 },
					]),
				),
				usage: { input_tokens: 7 },
			}
		})
		try {
			const model = await startFakeOpenAIResponsesServer(({ lastUserText }) =>
				lastUserText === prompt
					? { kind: "reply", text: reply, inputTokens: 12 }
					: { kind: "http_error", status: 400, message: "Unexpected Agent task." },
			)
			try {
				const worker = await startJudgmentWorker(provider.url, model.baseUrl, signal)
				const sdk = new Checkfu({
					dangerouslyAllowBrowser: true,
					baseURL: worker.baseUrl,
					apiKey: TEST_API_KEY,
				})
				try {
					const [agent, environment, credential] = await Promise.all([
						sdk.agents.create({ name: "Issue reviewer", harness: "pi", model: "gpt-4o-mini" }),
						sdk.environments.create({ name: "Support workspace" }),
						sdk.providerCredentials.create({
							provider: "typesafe",
							display_name: "Issue review",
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
								const { click, choose, text } = connectionControls(browser)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/new?mode=recipes`,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								const name = "Screen incoming issues"
								await click(`Choose ${name}`)
								await click("Choose Agent")
								await click("Issue reviewer v1")
								await click("Choose Environment")
								await click("Support workspace")
								await choose("workflow-recipe-credential", credential.id)
								await click("Use recipe")
								await click("Create automation")
								const automation = await until(
									async () =>
										(await sdk.automations.list()).data.find((entry) => entry.name === name),
									"the published issue workflow",
								)
								expect(await sdk.automations.retrieve(automation.id)).toMatchObject({
									agent: { id: agent.id },
									environment_id: environment.id,
									nodes: { screen: { provider_credential_id: credential.id } },
								})
								await click("Connect endpoint", "a")
								await click("Create endpoint")
								await text("Signed webhook endpoint created")
								const endpoint = await until(
									() =>
										browser.evaluate<string>(
											'document.getElementById("created-endpoint-url")?.value',
										),
									"the signed endpoint URL",
								)
								const secret = await until(
									() =>
										browser.evaluate<string>(
											'document.getElementById("created-endpoint-secret")?.value',
										),
									"the signing secret",
								)
								assert.ok(secret.startsWith("whsec_"), "the endpoint supplied a signing secret")
								expect(new URL(endpoint).origin).toBe(new URL(worker.baseUrl).origin)
								await click("Done")

								const deliver = (id: string, issue: typeof report, valid = true) => {
									const body = JSON.stringify(issue)
									const timestamp = String(Math.floor(Date.now() / 1000))
									const signature = createHmac(
										"sha256",
										valid ? Buffer.from(secret.slice("whsec_".length), "base64") : Buffer.alloc(32),
									)
										.update(`${id}.${timestamp}.${body}`)
										.digest("base64")
									return fetch(endpoint, {
										method: "POST",
										signal,
										body,
										headers: {
											"content-type": "application/json",
											"webhook-id": id,
											"webhook-timestamp": timestamp,
											"webhook-signature": `v1,${signature}`,
										},
									})
								}
								const admitted = async (response: Response) => {
									expect(response.status, await response.clone().text()).toBe(200)
									return readReceipt(await response.json()).run_id
								}
								const settled = (id: string) =>
									until(
										async () => {
											const run = await sdk.automationRuns.retrieve(id)
											return ["queued", "running", "waiting"].includes(run.status) ? undefined : run
										},
										"the settled incoming workflow",
										90_000,
									)

								expect((await deliver("invalid-signature", report, false)).status).toBe(401)
								expect((await sdk.automations.runs.list(automation.id)).data).toEqual([])
								expect(provider.calls).toEqual([])
								const rejected = await settled(await admitted(await deliver("sparse", weak)))
								expect(rejected).toMatchObject({
									status: "skipped",
									session_id: null,
									steps: [{ node: "screen", exit: "no", input_tokens: 7 }],
								})
								expect(model.requests).toEqual([])
								const acceptedId = await admitted(await deliver("reproduced", report))
								const accepted = await settled(acceptedId)
								expect(accepted).toMatchObject({
									status: "started",
									steps: [{ node: "screen", exit: "yes", input_tokens: 7 }, { node: "reviewer" }],
								})
								assert.ok(accepted.session_id)
								const sessionId = accepted.session_id
								await expect
									.poll(() => sdk.sessions.retrieve(sessionId), { timeout: 90_000, interval: 1000 })
									.toMatchObject({ status: "idle", turn: 1 })
								expect(
									(await sdk.sessions.events.list(sessionId, { limit: 100 })).data,
								).toContainEqual(
									expect.objectContaining({
										type: "agent.message",
										content: expect.arrayContaining([expect.objectContaining({ text: reply })]),
									}),
								)
								expect(await admitted(await deliver("reproduced", report))).toBe(acceptedId)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}/runs/${accepted.run}`,
								})
								await text(reply)
								await browser.send("Page.navigate", { url: `${origin}/integrations` })
								await click("Revoke")
								await click("Revoke endpoint")
								await text("No incoming endpoints.")
								expect((await deliver("after-revoke", report)).status).toBe(404)
								expect(
									(await sdk.automations.runs.list(automation.id)).data.map(({ id }) => id),
								).toEqual([acceptedId, rejected.id])
								expect(model.requests.map(({ lastUserText }) => lastUserText)).toEqual([prompt])
								expect(
									provider.calls.map(({ body, authorization }) => ({
										state: readJudgment(body).state,
										authorization,
									})),
								).toEqual(
									[weak, report].map(({ title, description }) => ({
										state: `Title: ${title}\nDescription: ${description}`,
										authorization: `Bearer ${key}`,
									})),
								)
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
