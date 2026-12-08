import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"returns from an archived Environment to the filtered list and focuses its row",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						apiKey: TEST_API_KEY,
						baseURL: "https://api.test",
						fetch: apiFetch,
					})
					try {
						const name = "Reading room workspace"
						const archived = await owner.environments.create({ name })
						await owner.environments.archive(archived.id, { version: archived.version })
						await owner.environments.create({ name: "Draft workspace" })
						const listing = "/environments?include_archived=true&name=Reading"
						const detail = `/environments/${archived.id}`
						const returned = `${listing}#${archived.id}`

						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const signIn = async () => {
									await enterDashboardKey(browser, TEST_API_KEY)
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button => {
											if (button.textContent !== 'Sign in' || button.disabled) return false;
											button.click();
											return true;
										})`),
										"the enabled sign-in button",
									)
								}
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: origin + listing })
								await signIn()
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const row = [...document.querySelectorAll('main a')].find(a => a.textContent === ${JSON.stringify(name)});
										if (!row) return false;
										row.click();
										return true;
									})()`),
									"the matching archived Environment link",
								)
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('main h1')?.textContent === ${JSON.stringify(name)}`,
										),
									"the archived Environment detail",
								)
								expect(await evaluate<string>("location.pathname")).toBe(detail)
								expect(
									await evaluate<string | null>("new URLSearchParams(location.search).get('from')"),
								).toBe(listing)

								expect(
									await evaluate<number>(
										'fetch("/auth/sign-out", { method: "POST" }).then(response => response.status)',
									),
								).toBe(204)
								await send("Page.reload")
								await signIn()
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('main h1')?.textContent === ${JSON.stringify(name)}`,
										),
									"the reloaded Environment detail",
								)
								await openDashboardLink(evaluate, returned)
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.id === ${JSON.stringify(archived.id)}`,
										),
									"focus restored to the archived Environment row",
								)
								expect(
									await evaluate<string>("location.pathname + location.search + location.hash"),
								).toBe(returned)
								expect(
									await evaluate(`({
										search: document.getElementById('catalog-name-search')?.value,
										archived: document.querySelector('main input[type=checkbox]')?.checked,
										other: document.querySelector('main').innerText.includes('Draft workspace'),
										fits: document.documentElement.scrollWidth <= Math.ceil(document.documentElement.getBoundingClientRect().width)
									})`),
								).toEqual({ search: "Reading", archived: true, other: false, fits: true })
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
