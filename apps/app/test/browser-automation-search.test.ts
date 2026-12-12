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
	"finds older Automations by name and returns from a run to the same filtered catalog row",
	{ timeout: 75_000, tags: ["acceptance"] },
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
					try {
						const agent = await owner.agents.create({ name: "Library assistant", model: "fixture" })
						const environment = await owner.environments.create({ name: "Reading room" })
						const create = (name: string, result?: string) =>
							owner.automations.create({
								name,
								agent: agent.id,
								environment_id: environment.id,
								...(result === undefined
									? {}
									: { start: "done", nodes: { done: { type: "end", result } } }),
								initial_events: [
									{
										type: "user.message",
										content: [{ type: "text", text: "Review the reading list." }],
									},
								],
							})
						const result = "Reading list reviewed."
						const older = await create("Café %_ North", result)
						const receipt = await owner.automations.run(older.id)
						const saved = await until(async () => {
							const run = await owner.automationRuns.retrieve(receipt.id)
							return run.status === "succeeded" ? run : undefined
						}, "the older Automation's completed run")
						expect(saved).toMatchObject({ result, session_id: null })
						await owner.automations.archive(older.id)
						const renamed = await create("Evening reading list")
						const decoy = await create("Café AB Reading Room")
						const updated = await owner.automations.update(renamed.id, {
							revision: renamed.revision,
							name: "Café %_ South",
						})
						const forward: typeof fetch = (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							if (request.method === "GET" && url.pathname === "/v1/automations") {
								url.searchParams.set("limit", "1")
								return apiFetch(new Request(url, request))
							}
							return apiFetch(request)
						}
						await withDashboard(forward, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const { click, fill, link, text } = connectionControls(browser)
								const rows = () =>
									evaluate<Array<string>>(
										`Array.from(document.querySelectorAll('main tbody a'), link => link.pathname)`,
									)
								const show = (id: string) =>
									until(async () => {
										const paths = await rows()
										return paths.length === 1 && paths[0] === `/automations/${id}`
									}, `only Automation ${id} in the catalog`)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: origin + "/automations" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await show(decoy.id)

								const term = "cafe\u0301 %_"
								const field = "#catalog-name-search"
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('label[for="catalog-name-search"]')?.textContent.trim() === 'Automation name'`,
										),
									"the Automation name search",
									5000,
								)
								const archiveToggle = 'main input[type="checkbox"]'
								await until(
									() =>
										evaluate<boolean>(`(() => {
									const checkbox = document.querySelector(${JSON.stringify(archiveToggle)});
									if (!checkbox) return false;
									checkbox.click(); return true;
								})()`),
									"Include archived",
								)
								await fill(field, `  ${term}  `)
								await click("Search")
								await show(updated.id)
								const next = new URL(await link("Older"))
								expect(next.searchParams.get("name")).toBe(term)
								expect(next.searchParams.get("include_archived")).toBe("true")
								expect(next.searchParams.get("page")).toBeTruthy()
								await click("Older", "a")
								await show(older.id)
								await click(older.name, "a")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify(`/automations/${older.id}`)} && document.querySelector('main h1')?.textContent.trim() === ${JSON.stringify(older.name)}`,
										),
									"the older saved Automation",
								)
								await evaluate("history.back()")
								await show(older.id)
								expect(await evaluate<string>("location.href")).toBe(next.href)
								await click(older.name, "a")
								const breadcrumb = 'main nav[aria-label="Breadcrumb"] a'
								const returnTo = async () => {
									const returned = new URL(
										await until(
											() =>
												evaluate<string | undefined>(
													`document.querySelector(${JSON.stringify(breadcrumb)})?.href`,
												),
											"the Automation catalog breadcrumb",
										),
									)
									expect(returned.pathname + returned.search).toBe(next.pathname + next.search)
									await click("Automations", breadcrumb)
									await show(older.id)
									expect(await evaluate<string>("location.pathname + location.search")).toBe(
										next.pathname + next.search,
									)
									await until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.textContent.trim() === ${JSON.stringify(older.name)}`,
											),
										"focus restored to the selected Automation row",
									)
								}
								await returnTo()
								await click(older.name, "a")
								await until(
									() =>
										evaluate<boolean>(`(() => {
									const filter = document.querySelector('select[aria-label="Run status"]');
									if (!filter || !Array.from(filter.options).some(option => option.value === 'completed')) return false;
									filter.value = 'completed';
									filter.dispatchEvent(new Event('change', { bubbles: true }));
									return true;
								})()`),
									"Run status control",
								)
								await until(
									() =>
										evaluate<boolean>(
											"new URLSearchParams(location.search).get('runs') === 'completed'",
										),
									"completed Run filter",
								)
								await click(`Run #${saved.run}`, "a")
								await text(result)
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('main h1')?.textContent.trim() === 'Run #${saved.run}'`,
										),
									"the exact numbered Run",
								)
								await click(older.name, breadcrumb)
								await until(
									() =>
										evaluate<boolean>(
											"new URLSearchParams(location.search).get('runs') === 'completed'",
										),
									"the original Run filter",
								)
								await returnTo()
								expect(
									await evaluate<string>(`document.querySelector(${JSON.stringify(field)}).value`),
								).toBe(term)
								await fill(field, "Evening reading list")
								await click("Search")
								await text("No automations match “Evening reading list”.")
								await click("Clear name search")
								await show(decoy.id)
								expect(await evaluate<string>("location.search")).toBe("?include_archived=true")
							}),
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
