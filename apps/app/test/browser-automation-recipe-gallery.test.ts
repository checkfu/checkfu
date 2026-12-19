import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { parseProjectDocument } from "@checkfu/authoring/document"
import { Checkfu, secret } from "@checkfu/sdk"
import { CreateAutomationBody } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { ProviderCredentialRegistry } from "@checkfu/api/Connection/ProviderCredentialRegistry"
import { makeProviderCredentialTestStore } from "../../api/test/helpers/ProviderCredentialTestStore.ts"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import {
	JudgmentNetworkInTest,
	makeTestServer,
	TEST_API_KEY,
	WorkflowToolInTest,
} from "../../mcp/test/helpers/McpHarness.ts"
import { creationRecipeIds, creationRecipes } from "../src/pages/AutomationWorkflowRecipes.ts"
import type { RecipeInputKey } from "../src/pages/AutomationWorkflowRecipes.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

const ready = [
	{ id: 9, labels: ["ready"] },
	{ id: 4, labels: [] },
] as const
const modelFreeRuns = new Map<
	(typeof creationRecipeIds)[number],
	{
		readonly input: Schema.JsonObject
		readonly result: string
		readonly steps: ReadonlyArray<string>
	}
>([
	[
		"sync",
		{
			input: {
				items: [
					{ title: "Add filters", summary: "Filter the list." },
					{ title: "Recover uploads", summary: "Retry an upload safely." },
				],
			},
			result: "Synced changelog entries.",
			steps: ["publish", "done"],
		},
	],
	[
		"select",
		{
			input: {
				entries: [
					{ ...ready[0], ready: true, note: "Do not copy this field." },
					{ id: 5, labels: ["draft"], ready: false },
					{ ...ready[1], ready: true },
				],
			},
			result: JSON.stringify(ready),
			steps: ["select", "map", "done"],
		},
	],
	[
		"combine",
		{
			input: { stock_status: "In stock", shipping_status: "Ships today" },
			result: "In stock and Ships today",
			steps: ["checks", "report"],
		},
	],
	[
		"mcp_event",
		{
			input: { name: "first.changed", data: { record: "order-42" } },
			result: "first.changed: order-42",
			steps: ["valid", "done"],
		},
	],
])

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
									await text("Runs when any Session in this workspace goes idle.")
									expect(
										await evaluate<ReadonlyArray<string>>(
											`[...document.querySelectorAll('main [aria-pressed]')].map((button) => button.textContent)`,
										),
									).not.toContain("On demand")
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
	"publishes all eight Dashboard recipes and runs the model-free guide cases",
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
		expect(snippets).toHaveLength(creationRecipeIds.length)
		const decode = Schema.decodeUnknownSync(CreateAutomationBody)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const calls: Array<Schema.JsonObject> = []
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
						Effect.provideService(JudgmentNetworkInTest, async () => Response.error()),
						Effect.provideService(WorkflowToolInTest, {
							call: ({ request }) =>
								Effect.sync(() => {
									calls.push(request.arguments)
									return { output: null }
								}),
						}),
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
									token: secret("recipe-gallery-fixture"),
								},
							})
							const otherCredential = await sdk.vaults.credentials.create(vault.id, {
								display_name: "Other integration",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: ["https://other.example.com/mcp"] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: secret("other-recipe-gallery-fixture"),
								},
							})
							const lessonOptions: Partial<Record<RecipeInputKey, readonly [string, string]>> = {
								agent_recipe: ["Agent", "Curator v1"],
								agent_sessions_recipe: ["Agent", "Session source v1"],
								env_recipe: ["Environment", "Recipe environment"],
								mst_recipe: ["Memory store", "Lessons"],
							}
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
									const { click, fill, choose, text } = connectionControls(browser)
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
											const selector = `#workflow-recipe-input-${index}`
											const option = id === "lessons" ? lessonOptions[field] : undefined
											if (option !== undefined) {
												await click(`Choose ${option[0]}`, `div:has(> ${selector}) button`)
												await click(
													option[1],
													`#workspace-find-workflow-recipe-input-${index} button`,
												)
												continue
											}
											if (id === "sync" && (field === "vlt_recipe" || field === "vcrd_recipe")) {
												continue
											}
											await fill(selector, inputs[field])
										}
										if (id === "sync") {
											await click("Choose Vault credential")
											await choose("workflow-recipe-vault", vault.id)
											await choose("workflow-recipe-credential", credential.id)
											expect(
												await browser.evaluate<boolean>(`[...document.querySelector('select[id$="workflow-recipe-credential"]').options]
												.some(({ value }) => value === ${JSON.stringify(otherCredential.id)})`),
											).toBe(false)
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
										const example = modelFreeRuns.get(id)
										if (example !== undefined) {
											await click("Run with input")
											await fill("#automation-run-json", JSON.stringify(example.input))
											await click("Start run")
											const completed = await until(async () => {
												const { data } = await sdk.automations.runs.list(automation.id)
												return data.find(
													({ status }) => status === "succeeded" || status === "failed",
												)
											}, `the ${name} run`)
											expect(completed).toMatchObject({
												status: "succeeded",
												session_id: null,
												result: example.result,
											})
											const run = await sdk.automationRuns.retrieve(completed.id)
											expect(run.steps?.map(({ node }) => node)).toEqual(example.steps)
											expect(
												run.steps?.every(({ input_tokens }) => input_tokens === undefined),
											).toBe(true)
											await text(`Run #${completed.run} completed.`)
										}
										if (index + 1 < creationRecipeIds.length) {
											await click("Automations", 'main nav[aria-label="Breadcrumb"] a')
											await click("New automation", "a")
											await click("Start with a recipe", "a")
										}
										await sdk.automations.archive(automation.id)
									}
									expect(calls).toHaveLength(2)
									expect(calls).toEqual(
										expect.arrayContaining([
											{ title: "Add filters", body: "Filter the list." },
											{ title: "Recover uploads", body: "Retry an upload safely." },
										]),
									)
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

it.skipIf(!required && !chrome).for([
	{ name: "Draft until it passes", node: "draft", recipe: "draft" },
	{ name: "Screen incoming issues", node: "screen", recipe: "screen" },
	{ name: "Write nightly lessons", node: "review", recipe: "lessons" },
] as const)(
	"publishes $name using the workspace decision credential without a deployment key",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ name, node, recipe }) => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* Effect.acquireRelease(
						Effect.sync(makeProviderCredentialTestStore),
						(store) => Effect.sync(store.close),
					)
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(ProviderCredentialRegistry, store.registry),
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					yield* Effect.promise(async () => {
						const sdk = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const [agent, reader, environment, memory, credential, agentKey, fallback] =
								await Promise.all([
									sdk.agents.create({ name: "Drafting", model: "fixture" }),
									sdk.agents.create({ name: "Session source", model: "fixture" }),
									sdk.environments.create({ name: "Recipes" }),
									sdk.memoryStores.create({ name: "Lessons" }),
									sdk.providerCredentials.create({
										provider: "typesafe",
										display_name: "Review credential",
										key: secret("fixture-judgment-key"),
									}),
									sdk.providerCredentials.create({
										provider: "openai",
										display_name: "Unrelated Agent provider",
										key: secret("fixture-agent-key"),
									}),
									sdk.providerCredentials.create({
										provider: "typesafe",
										display_name: "Alternate reviewer",
										key: secret("fixture-judgment-alternate-key"),
									}),
								])
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { click, choose, fill, text } = connectionControls(browser)
									await browser.send("Page.navigate", {
										url: `${origin}/automations/new?mode=recipes`,
									})
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click(`Choose ${name}`)
									const inputs =
										recipe === "lessons"
											? [reader.id, agent.id, environment.id, memory.id]
											: [agent.id, environment.id]
									for (const [index, id] of inputs.entries()) {
										await fill(`#workflow-recipe-input-${index}`, id)
									}
									expect(
										await browser.evaluate<boolean>(
											'Boolean(document.querySelector("#workflow-recipe-credential"))',
										),
									).toBe(true)
									await choose("workflow-recipe-credential", credential.id)
									expect(
										await browser.evaluate<boolean>(
											`Array.from(document.querySelector('#workflow-recipe-credential').options).some(option => option.value === ${JSON.stringify(agentKey.id)})`,
										),
									).toBe(false)
									await click("Use recipe")
									await click("Create automation")
									const saved = await until(
										async () =>
											(await sdk.automations.list()).data.find((entry) => entry.name === name),
										`the published ${name} recipe`,
									)
									expect(await sdk.automations.retrieve(saved.id)).toMatchObject({
										nodes: {
											[node]:
												recipe === "draft"
													? { criteria: { provider_credential_id: credential.id } }
													: { provider_credential_id: credential.id },
										},
									})
									if (recipe === "draft") {
										await click("Edit workflow")
										await text("Output checks")
										expect(
											await browser.evaluate<string>(
												'document.querySelector("#workflow-draft-criteria-credential")?.value',
											),
										).toBe(credential.id)
										await choose("workflow-draft-criteria-credential", fallback.id)
										await click("Save workflow")
										await expect
											.poll(() => sdk.automations.retrieve(saved.id))
											.toMatchObject({
												nodes: { draft: { criteria: { provider_credential_id: fallback.id } } },
											})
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
