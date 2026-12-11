import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { Redacted } from "effect"
import { expect, it } from "vitest"
import { startFakeMcpServer } from "../../api/test/workerd/FakeMcpServer.ts"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const endpoint = "https://tools.example.com/mcp"
const token = "ci-dashboard-fixture-key"
const repo = "release/api"
const ci = {
	id: 82,
	name: "API CI",
	html_url: "https://ci.example.com/runs/82",
}
const prompt = `CI is failing on main (${ci.name}). Investigate ${ci.html_url}.`
const reply = "I will compare the failed run with the previous successful build."
const settled = (status: string) => !["queued", "running", "waiting"].includes(status)

it.skipIf(!required && !chrome)(
	"publishes Check CI in the Dashboard and opens one Session across consecutive five-minute alarms",
	{ tags: ["acceptance"], timeout: 900_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		let conclusion = "success"
		const mcp = await startFakeMcpServer([token], {
			listWorkflowRuns: () => [{ ...ci, conclusion }],
		})
		try {
			const model = await startFakeOpenAIResponsesServer(({ lastUserText }) =>
				lastUserText === prompt
					? { kind: "reply", text: reply, inputTokens: 12 }
					: { kind: "http_error", status: 400, message: "Unexpected CI task." },
			)
			try {
				const worker = await startAlchemyDev(model.baseUrl, mcp.url, undefined, {
					oauthProviderUrl: mcp.url,
					signal,
					waitForApply: true,
					fixture: {
						config: "apps/api/test/workerd/WorkflowToolFixture.stack.ts",
						stack: "WorkflowToolFixture",
						worker: "ApiWorker",
						harness: true,
					},
				})
				const sdk = new Checkfu({
					dangerouslyAllowBrowser: true,
					baseURL: worker.baseUrl,
					apiKey: TEST_API_KEY,
				})
				try {
					const [agent, environment, vault] = await Promise.all([
						sdk.agents.create({ name: "CI investigator", harness: "pi", model: "gpt-4o-mini" }),
						sdk.environments.create({ name: "Release workspace" }),
						sdk.vaults.create({ display_name: "CI connections" }),
					])
					const credential = await sdk.vaults.credentials.create(vault.id, {
						display_name: "Read CI status",
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: [endpoint] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: Redacted.make(token),
						},
					})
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
								const name = "Check CI and wake an Agent"
								await browser.send("Page.navigate", {
									url: origin + "/automations/new?mode=recipes",
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Choose Check CI and wake an Agent")
								await click("Choose Agent")
								await click("CI investigator v1")
								await click("Choose Environment")
								await click("Release workspace")
								await fill("#workflow-recipe-input-5", repo)
								await fill("#workflow-recipe-input-4", endpoint)
								await click("Choose Vault credential")
								await choose("workflow-recipe-vault", vault.id)
								await choose("workflow-recipe-credential", credential.id)
								await click("Use recipe")
								await click("Create automation")
								const automation = await until(
									async () =>
										(await sdk.automations.list()).data.find((entry) => entry.name === name),
									"the published CI workflow",
								)
								expect(await sdk.automations.retrieve(automation.id)).toMatchObject({
									schedule: { type: "cron", expression: "*/5 * * * *", timezone: "UTC" },
									agent: { id: agent.id },
									environment_id: environment.id,
									nodes: {
										check: {
											tools: {
												runs: {
													vault_id: vault.id,
													credential_id: credential.id,
													target: { url: endpoint, name: "list_workflow_runs" },
												},
											},
										},
									},
								})
								const list = () => sdk.automations.runs.list(automation.id).then(({ data }) => data)
								const completedRun = async (trigger: "schedule" | "manual", previous?: string) => {
									const findRun = async () =>
										(await list()).find(
											({ id, status, trigger: firing }) =>
												id !== previous && firing.type === trigger && settled(status),
										)
									await expect
										.poll(findRun, {
											interval: 750,
											timeout: trigger === "schedule" ? 325_000 : 90_000,
										})
										.toBeDefined()
									const receipt = await findRun()
									assert.ok(receipt, "the completed " + trigger + " CI check")
									return sdk.automationRuns.retrieve(receipt.id)
								}
								const expectGreen = (run: Awaited<ReturnType<typeof completedRun>>) => {
									expect(run).toMatchObject({
										status: "skipped",
										session_id: null,
										steps: [
											{ node: "check", exit: "out", output: { broken: false } },
											{ node: "broken", exit: "else" },
										],
									})
									expect(
										run.steps?.every(
											({ input_tokens, output_tokens }) =>
												input_tokens === undefined && output_tokens === undefined,
										),
									).toBe(true)
								}
								const green = await completedRun("schedule")
								expectGreen(green)
								expect(model.requests).toEqual([])
								expect((await sdk.sessions.list()).data).toEqual([])

								conclusion = "failure"
								const red = await completedRun("schedule", green.id)
								assert.ok(green.trigger.type === "schedule" && red.trigger.type === "schedule")
								expect(
									Date.parse(String(red.trigger.scheduled_at)) -
										Date.parse(String(green.trigger.scheduled_at)),
								).toBe(300_000)
								expect(red).toMatchObject({
									status: "started",
									steps: [
										{
											node: "check",
											exit: "out",
											output: { broken: true, name: ci.name, url: ci.html_url },
										},
										{ node: "broken", exit: "case_1" },
										{ node: "fix", type: "agent" },
									],
								})
								const session = red.session_id
								assert.ok(session, "the red scheduled run opened a Session")
								await expect
									.poll(() => sdk.sessions.retrieve(session), { timeout: 90_000, interval: 500 })
									.toMatchObject({ status: "idle", turn: 1 })
								await browser.send("Page.navigate", { url: origin + "/sessions/" + session })
								await text(reply)
								await browser.send("Page.navigate", {
									url: origin + "/automations/" + automation.id,
								})

								await click("Run now")
								const repeated = await completedRun("manual")
								expectGreen(repeated)
								expect(model.requests.map(({ lastUserText }) => lastUserText)).toEqual([prompt])
								expect((await sdk.sessions.list()).data.map(({ id }) => id)).toEqual([session])
								expect(
									mcp.calls.map(({ tool, arguments: args, token }) => ({ tool, args, token })),
								).toEqual(
									Array.from({ length: 3 }, () => ({
										tool: "list_workflow_runs",
										args: { repo, branch: "main" },
										token,
									})),
								)
								await browser.send("Page.navigate", {
									url: origin + "/automations/" + automation.id + "/runs/" + repeated.run,
								})
								await text("Skipped")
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
			await mcp.close()
		}
	},
)
