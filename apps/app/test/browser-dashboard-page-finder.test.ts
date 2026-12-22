import assert from "node:assert/strict"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"finds a dashboard page from the keyboard and respects unsaved work on a narrow screen",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(() =>
					withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							const { click, fill } = connectionControls(browser)
							const key = async (fields: {
								key: string
								code: string
								windowsVirtualKeyCode: number
								modifiers?: number
							}) => {
								await send("Input.dispatchKeyEvent", { type: "keyDown", ...fields })
								await send("Input.dispatchKeyEvent", { type: "keyUp", ...fields })
							}
							const shortcut = () =>
								key({ key: "k", code: "KeyK", windowsVirtualKeyCode: 75, modifiers: 2 })
							const escape = () => key({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
							const enter = () => key({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
							const down = () =>
								key({ key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 })
							const up = () => key({ key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 })
							const filter = 'dialog[open] input[aria-label="Filter pages"]'
							const results = () =>
								evaluate<Array<string>>(
									`[...document.querySelectorAll("dialog[open] a[href]")].map(link => link.getAttribute("href"))`,
								)
							const focusedResult = (href: string) =>
								until(
									() =>
										evaluate<boolean>(
											`document.activeElement.matches('dialog[open] a') &&
												document.activeElement.getAttribute("href") === ${JSON.stringify(href)}`,
										),
									`keyboard focus on ${href}`,
								)
							const waitForFinder = () =>
								until(
									() => evaluate<boolean>(`document.activeElement.matches('${filter}')`),
									"the page finder with focus in its filter",
									5000,
								)
							await send("Emulation.setDeviceMetricsOverride", {
								width: 360,
								height: 640,
								deviceScaleFactor: 1,
								mobile: false,
							})
							await send("Page.navigate", { url: origin })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await until(
								() =>
									evaluate<boolean>(
										"Boolean(document.querySelector('button[aria-label=\"Find a page\"]'))",
									),
								"the visible page finder",
							)
							const documentStart = await evaluate<number>("performance.timeOrigin")
							for (const [query, href, heading] of [
								["Approvals", "/automations/approvals", "Workflow approvals"],
								["Workflow runs", "/automations/runs", "Workflow runs"],
								["Runs", "/runs", "Runs"],
							] as const) {
								await shortcut()
								await waitForFinder()
								await fill(filter, query)
								expect((await results())[0]).toBe(href)
								await enter()
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify(href)} && !document.querySelector("dialog[open]") && document.querySelector("main h1")?.textContent === ${JSON.stringify(heading)}`,
										),
									query + " opened from the page finder",
								)
							}
							await shortcut()
							await waitForFinder()
							await fill(filter, "new")
							expect(await results()).toEqual([
								"/sessions/new",
								"/agents/new",
								"/environments/new",
								"/automations/new",
								"/artifacts/new",
								"/artifacts/new-skill",
								"/memory-stores/new",
								"/vaults/new",
							])
							await down()
							await focusedResult("/sessions/new")
							await down()
							await focusedResult("/agents/new")
							await enter()
							await until(
								() =>
									evaluate<boolean>(
										`location.pathname === "/agents/new" && !document.querySelector("dialog[open]") &&
											document.querySelector("main h1")?.textContent === "New agent"`,
									),
								"the second result opened from its focused link",
							)
							await shortcut()
							await waitForFinder()
							await fill(filter, "new")
							await down()
							await focusedResult("/sessions/new")
							await up()
							await waitForFinder()
							await fill(filter, "New session")
							await enter()
							await until(
								() =>
									evaluate<boolean>(
										`location.pathname === "/sessions/new" && !document.querySelector("dialog[open]") &&
											document.querySelector("main h1")?.textContent === "New session"`,
									),
								"the new Session form reached directly from page search",
							)
							const task = "Check the reading room inventory."
							await fill("#session-task", task)

							await shortcut()
							await waitForFinder()
							await fill(filter, "unknown page")
							await until(
								() =>
									evaluate<boolean>(
										'document.querySelector("dialog[open] [role=status]")?.textContent === "No matching pages"',
									),
								"the empty page search",
							)
							await escape()
							await until(
								() =>
									evaluate<boolean>(
										'!document.querySelector("dialog[open]") && document.activeElement.id === "session-task"',
									),
								"focus back in the original draft after Escape",
							)

							await click("Find a page")
							await waitForFinder()
							await fill(filter, " InteG ")
							expect(await results()).toEqual(["/integrations?view=catalog"])
							await enter()
							await click("Keep editing")
							expect(await evaluate<string>('document.querySelector("#session-task").value')).toBe(
								task,
							)
							expect(await evaluate<string>("location.pathname")).toBe("/sessions/new")

							await shortcut()
							await waitForFinder()
							await fill(filter, "Integrations")
							await enter()
							await click("Discard and leave")
							await until(
								() =>
									evaluate<boolean>(`location.pathname + location.search === "/integrations?view=catalog" &&
										document.querySelector("main h1")?.textContent === "Integration catalog"`),
								"the selected integration catalog",
							)
							expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
							expect(
								await evaluate<string>(
									'document.querySelector("nav[aria-label=Main] [aria-current=page]").textContent.trim()',
								),
							).toBe("Integrations")
						}),
					),
				)
			}).pipe(Effect.scoped),
		)
	},
)
