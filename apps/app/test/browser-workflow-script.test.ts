import * as Redacted from "effect/Redacted"
import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { AutomationId } from "@checkfu/sdk/Schemas"
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"authors a Script from the Workflow map and verifies its sandbox result and error route",
	{ timeout: 420_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "http_error",
			status: 400,
			message: "This workflow only runs a script",
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
				signal,
				oauthProviderUrl: model.baseUrl,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const { baseUrl } = worker
			const client = new Checkfu({
				dangerouslyAllowBrowser: true,
				baseURL: baseUrl,
				apiKey: TEST_API_KEY,
			})
			const proxy: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(baseUrl + pathname + search, request))
			}
			try {
				const agent = await client.agents.create({ name: "Order assistant", model: "gpt-4o-mini" })
				const environment = await client.environments.create({ name: "Order desk" })
				const graph = {
					start: "route",
					nodes: {
						route: {
							type: "if",
							cases: [
								{
									when: { all: [{ value: "{{trigger.body.skip}}", op: "equals", to: true }] },
									then: "invalid",
								},
							],
							else: "done",
						},
						done: { type: "end", result: "Items counted" },
						invalid: { type: "end", result: "Check the line items" },
					},
				} as const satisfies AutomationGraph
				const automation = await client.automations.create({
					...graph,
					agent: agent.id,
					environment_id: environment.id,
					name: "Count order items",
					initial_events: [userMessage("Count the line items.")],
				})
				const source = [
					"const items = trigger.body?.items ?? [2, 5, 8];",
					'if (!Array.isArray(items)) throw new Error("Expected a list of line items");',
					"return { total: items.reduce((sum, quantity) => sum + quantity, 0) };",
				].join("\n")
				const result = "Total {{nodes.code_1.output.total}}"
				const endpoint = "https://tools.example.com/mcp"
				const vault = await client.vaults.create({ display_name: "Script connections" })
				const credential = await client.vaults.credentials.create(vault.id, {
					display_name: "Status tool credential",
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [endpoint] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: Redacted.make("fixture-script-token"),
					},
				})
				const script = {
					type: "code",
					script: source,
					timeout: 2,
					tools: {
						lookup: {
							target: { type: "mcp", url: endpoint, name: "get_status" },
							vault_id: vault.id,
							credential_id: credential.id,
							idempotent: true,
						},
					},
					then: { out: "done", error: "invalid" },
				} as const
				const waitForResult = (id: string) =>
					until(
						async () => {
							const run = await client.automationRuns.retrieve(id)
							return run.status === "succeeded" ? run : undefined
						},
						"the saved Workflow result",
						35_000,
					)
				const runs = { automation_id: AutomationId.make(automation.id) }
				await withDashboard(
					proxy,
					(origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							const { click, choose, fill, text } = connectionControls(browser)
							const selectStep = (id: string) =>
								click(id, `[aria-label="Workflow map"] button[title="${id}"] strong`)
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: true,
							})
							await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await click("Edit workflow")
							await click("Add step", "summary")
							await until(
								() =>
									evaluate<boolean>(
										"[...document.getElementById('workflow-step-kind').options].some(option => option.value === 'code')",
									),
								"Script in the Add step menu",
								3000,
							)
							await choose("workflow-step-kind", "code")
							await choose("workflow-step-position", "route:route:else")
							await click("Insert step")
							await fill("#workflow-code_1-script", "  ")
							await text("Enter a script")
							await selectStep("done")
							await text("Fix the script before saving or testing.")
							await click("Open code_1 script")
							expect(await evaluate("document.activeElement?.id")).toBe("workflow-code_1-script")
							expect(await evaluate("document.activeElement?.value")).toBe("  ")
							await fill("#workflow-code_1-script", source)
							await fill("#workflow-code_1-timeout", "31")
							await text("Enter a whole number between 1 and 30 seconds.")
							expect(
								await evaluate<boolean>(
									"[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Save workflow' && button.disabled)",
								),
							).toBe(true)
							await fill("#workflow-code_1-timeout", "2")
							await click("Add MCP tool")
							await fill("#workflow-code_1-script-tool-alias", "lookup")
							await click("Choose Vault credential")
							await choose("workflow-code_1-script-tool-vault", vault.id)
							await choose("workflow-code_1-script-tool-credential", credential.id)
							await fill("#workflow-code_1-script-tool-name", "get_status")
							await choose("workflow-code_1-script-tool-repeatable", "yes")
							await click("Save script tool")
							await text("tools.lookup")
							await choose("workflow-code_1-error", "invalid")
							await selectStep("done")
							await fill("#workflow-done-result", result)
							await click("Test workflow")
							await text("Would run script")
							expect((await client.automationRuns.list(runs)).data).toEqual([])
							await click("Save workflow")
							const saved = await until(async () => {
								const draft = await client.automations.retrieve(automation.id)
								return draft.revision === automation.revision + 1 ? draft : undefined
							}, "the saved Script graph")
							expect(saved.nodes).toEqual({
								...graph.nodes,
								route: { ...graph.nodes.route, else: "code_1" },
								done: { type: "end", result },
								code_1: script,
							})
							await until(
								() =>
									evaluate<boolean>(
										"[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Edit workflow')",
									),
								"the saved Workflow map",
							)
							await selectStep("code_1")
							await text("Script timeout")
							await click("Script source", "summary")
							await text(source)
							await click("Run now")
							const requested = await until(
								async () => (await client.automationRuns.list(runs)).data[0],
								"the run created by Chrome",
							)
							const completed = await waitForResult(requested.id)
							expect(completed).toMatchObject({
								result: "Total 15",
								session_id: null,
								steps: [
									{ node: "route", exit: "else" },
									{ node: "code_1", exit: "out", output: { total: 15 } },
									{ node: "done", type: "end" },
								],
							})
							await text("Total 15")
							const input = await client.automations.runWithInput(automation.id, {
								input: { items: [7, 4] },
							})
							expect((await waitForResult(input.id)).result).toBe("Total 11")
							const rejected = await client.automations.runWithInput(automation.id, {
								input: { items: "unavailable" },
							})
							const recovered = await waitForResult(rejected.id)
							expect(recovered).toMatchObject({
								result: "Check the line items",
								session_id: null,
								steps: [
									{ node: "route", exit: "else" },
									{ node: "code_1", exit: "error", error: { type: "code_failed" } },
									{ node: "invalid", type: "end" },
								],
							})
							await send("Page.navigate", {
								url: `${origin}/automations/${automation.id}/runs/${recovered.run}`,
							})
							await text("Check the line items")
							expect(model.requests).toEqual([])
						}),
					TEST_API_KEY,
				)
			} finally {
				await client.close()
			}
		} finally {
			try {
				await worker?.stop()
			} finally {
				await model.close()
			}
		}
	},
)
