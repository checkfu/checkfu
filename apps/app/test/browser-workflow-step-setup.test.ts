import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"lets an added Agent step name the Agent and environment its Automation has no default for",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const created = await owner.agents.create({ name: "Greeter", model: "fixture" })
					const agent = await owner.agents.update(created.id, {
						version: created.version,
						system: "Greet by name.",
					})
					const desk = await owner.environments.create({ name: "Desk" })
					const lab = await owner.environments.create({ name: "Lab" })
					const automation = await owner.automations.create({
						name: "No defaults",
						start: "pause",
						nodes: { pause: { type: "wait", for: 60, then: { out: null } } },
					})
					await withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const { click, choose, fill, text, saveWorkflow } = connectionControls(browser)
							const shown = (id: string) =>
								evaluate<string | null>(
									`document.getElementById(${JSON.stringify(id)})?.selectedOptions[0]?.textContent ?? null`,
								)
							await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await click("Edit workflow")
							await click("Add step", "summary")
							await choose("workflow-step-kind", "agent")
							await choose("workflow-step-position", "route:pause:out")
							await click("Insert step")
							await choose("workspace-environment", desk.id)
							await choose("workspace-agent", agent.id)
							await text(`Greeter v${agent.version}`)
							await fill("#workflow-agent_1-prompt", "Say hello.")
							await saveWorkflow()
							const step = {
								type: "agent",
								agent: { type: "agent", id: agent.id, version: agent.version },
								environment_id: desk.id,
								prompt: "Say hello.",
								then: { done: null, needs_action: null, error: null },
							}
							expect((await owner.automations.retrieve(automation.id)).nodes).toMatchObject({
								agent_1: step,
							})

							await owner.agents.update(agent.id, { version: agent.version, system: "Greet." })
							await click("Edit workflow")
							await until(
								async () =>
									(await shown("workspace-agent"))?.startsWith(`Greeter v${agent.version}`),
								"the version the step names, not the newest",
							)
							expect(await shown("workspace-environment")).toBe("Desk")
							await choose("workspace-environment", lab.id)
							await saveWorkflow()
							expect((await owner.automations.retrieve(automation.id)).nodes).toMatchObject({
								agent_1: { ...step, environment_id: lab.id },
							})
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
