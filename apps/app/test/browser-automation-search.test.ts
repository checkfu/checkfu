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
	"finds older Automations by name and restores the filtered page after opening a result",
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
						const create = (name: string) =>
							owner.automations.create({
								name,
								agent: agent.id,
								environment_id: environment.id,
								initial_events: [
									{
										type: "user.message",
										content: [{ type: "text", text: "Review the reading list." }],
									},
								],
							})
						const older = await create("Café %_ North")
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
										`Array.from(document.querySelectorAll('main tbody a'), link => link.getAttribute('href'))`,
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
								await fill(field, `  ${term}  `)
								await click("Search")
								await show(updated.id)
								const next = new URL(await link("Older"))
								expect(next.searchParams.get("name")).toBe(term)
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
								expect(
									await evaluate<string>(`document.querySelector(${JSON.stringify(field)}).value`),
								).toBe(term)
								await fill(field, "Evening reading list")
								await click("Search")
								await text("No automations match “Evening reading list”.")
								await click("Clear name search")
								await show(decoy.id)
								expect(await evaluate<string>("location.search")).toBe("")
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
