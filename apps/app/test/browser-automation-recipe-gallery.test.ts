import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { parseProjectDocument } from "@checkfu/authoring/document"
import { Checkfu } from "@checkfu/sdk"
import { CreateAutomationBody } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import {
	JudgmentNetworkInTest,
	makeTestServer,
	TEST_API_KEY,
} from "../../mcp/test/helpers/McpHarness.ts"
import { creationRecipeIds, creationRecipes } from "../src/pages/AutomationWorkflowRecipes.ts"
import type { RecipeInputKey } from "../src/pages/AutomationWorkflowRecipes.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"creates an idle Session workflow from the recipe gallery",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const sdk = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate } = browser
									const { click, text } = connectionControls(browser)
									await send("Page.navigate", { url: `${origin}/automations/new` })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Start with a recipe", "a")
									await text("Workflow recipes")
									await text("No model calls")
									await click("Choose Follow up on an idle Session")
									await click("Use recipe")
									await click("Create automation")
									await click("Edit workflow")
									await text("No model calls")
									const path = await evaluate<string>("location.pathname")
									const id = path.split("/").at(-1) ?? ""
									expect(await sdk.automations.retrieve(id)).toMatchObject({
										name: "Follow up on an idle Session",
										agent: null,
										environment_id: null,
										platform_triggers: [
											{ event: "session.status_idled", dedupe: "{{trigger.body.resource.id}}" },
										],
										nodes: {
											read: { type: "code" },
											follow_up: { type: "message", session_id: "{{nodes.read.output.session}}" },
										},
									})
								}),
							)
						} finally {
							await sdk.close()
						}
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"publishes all eight Dashboard recipes with the same workflow definitions as the YAML guide",
	{ timeout: 150_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const guide = await readFile(
			new URL("../../docs/guides/automation-workflow-recipes.mdx", import.meta.url),
			"utf8",
		)
		const snippets = [...guide.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)].map(
			([, yaml]) => yaml ?? "",
		)
		expect(snippets).toHaveLength(8)
		const decode = Schema.decodeUnknownSync(CreateAutomationBody)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
						Effect.provideService(JudgmentNetworkInTest, async () => Response.error()),
					)
					yield* Effect.promise(async () => {
						const sdk = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const [agent, reader, environment, memory, vault] = await Promise.all([
								sdk.agents.create({ name: "Curator", model: "fixture" }),
								sdk.agents.create({ name: "Session source", model: "fixture" }),
								sdk.environments.create({ name: "Recipe environment" }),
								sdk.memoryStores.create({ name: "Lessons" }),
								sdk.vaults.create({ display_name: "Recipe accounts" }),
							])
							const toolUrl = "https://recipe-tools.example.com/mcp"
							const credential = await sdk.vaults.credentials.create(vault.id, {
								display_name: "Issue tracker",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [toolUrl] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: Redacted.make("recipe-gallery-fixture"),
								},
							})
							const inputs: Record<RecipeInputKey, string> = {
								agent_recipe: agent.id,
								agent_sessions_recipe: reader.id,
								env_recipe: environment.id,
								mst_recipe: memory.id,
								vlt_recipe: vault.id,
								vcrd_recipe: credential.id,
								"https://tools.example.com/mcp": toolUrl,
								"https://changes.example.com/items": "https://release.example.com/changelog",
								"recipe-owner/repo": "example-owner/workflow-repository",
							}
							const expected = snippets.map((yaml) =>
								decode(
									parseProjectDocument(
										Object.entries(inputs).reduce(
											(document, [placeholder, input]) => document.replaceAll(placeholder, input),
											yaml,
										),
										"mapping",
									).body,
								),
							)
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { click, fill, text } = connectionControls(browser)
									const gallery = `${origin}/automations/new?mode=recipes`
									await browser.send("Page.navigate", { url: gallery })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await text("Workflow recipes")
									await text("No model calls")
									for (const [index, id] of creationRecipeIds.entries()) {
										const recipe = creationRecipes[id]
										const name = recipe.document.name
										const document = expected.find((candidate) => candidate.name === name)
										assert.ok(document, name)
										await click(`Choose ${name}`)
										for (const [index, field] of ("fields" in recipe
											? recipe.fields
											: []
										).entries()) {
											await fill(`#workflow-recipe-input-${index}`, inputs[field])
										}
										await click("Use recipe")
										await click("Create automation")
										const saved = await until(
											async () =>
												(await sdk.automations.list()).data.find(
													(candidate) => candidate.name === name,
												),
											`the saved ${name} recipe`,
										)
										const automation = await sdk.automations.retrieve(saved.id)
										expect(automation.start, name).toEqual(document.start)
										expect(automation.nodes, name).toEqual(document.nodes)
										expect(automation.schedule, name).toEqual(document.schedule ?? null)
										expect(automation.polling, name).toEqual(document.polling)
										expect(automation.platform_triggers ?? [], name).toEqual(
											document.platform_triggers ?? [],
										)
										expect(automation.agent?.id ?? null, name).toEqual(document.agent ?? null)
										expect(automation.environment_id, name).toEqual(document.environment_id ?? null)
										expect(automation.initial_events, name).toEqual(document.initial_events ?? null)
										const detail = `/automations/${automation.id}`
										await until(
											() =>
												browser.evaluate<boolean>(
													`location.pathname === ${JSON.stringify(detail)}`,
												),
											`the published ${name} detail`,
										)
										if (index + 1 < creationRecipeIds.length) {
											await click("Automations", 'main nav[aria-label="Breadcrumb"] a')
											await click("New automation", "a")
											await click("Start with a recipe", "a")
										}
										await sdk.automations.archive(automation.id)
									}
								}),
							)
						} finally {
							await sdk.close()
						}
					})
				}),
			),
		)
	},
)
