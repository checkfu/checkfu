import assert from "node:assert/strict"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const sections = [
	["/sessions", "Sessions", "Sessions"],
	["/agents", "Agents", "Agents"],
	["/environments", "Environments", "Environments"],
	["/automations", "Automations", "Automations"],
	["/artifacts", "Artifacts", "Artifacts"],
	["/memory-stores", "Memory", "Memory"],
	["/vaults", "Vaults", "Vaults"],
	["/integrations?view=catalog", "Integrations", "Integration catalog"],
	["/webhooks", "Webhooks", "Webhooks"],
] as const

it.skipIf(!required && !chrome)(
	"opens every dashboard section from the visible narrow navigation",
	{ timeout: 75_000, tags: ["acceptance", "browser-narrow-navigation"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the navigation journey.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(() =>
					withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							const viewport = (width: number) =>
								send("Emulation.setDeviceMetricsOverride", {
									width,
									height: 850,
									deviceScaleFactor: 1,
									mobile: false,
								})
							await viewport(390)
							await send("Page.navigate", { url: origin + "/sessions" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate<void>(`document.querySelector('button[type="submit"]').click()`)
							const mainNavigation = 'nav[aria-label="Main"]'
							await until(
								() =>
									evaluate<boolean>(`!!document.querySelector(${JSON.stringify(mainNavigation)})`),
								"the signed-in dashboard navigation",
							)
							for (const [route, label, heading] of sections) {
								const area = await evaluate<{
									label: string
									left: number
									right: number
									top: number
									bottom: number
									navRight: number
									navScroll: number
								}>(`(() => {
									const nav = document.querySelector(${JSON.stringify(mainNavigation)})
									const link = [...nav.querySelectorAll('a')].find(link => link.getAttribute('href') === ${JSON.stringify(route)})
									const rect = link.getBoundingClientRect()
									return { label: link.textContent.trim(), left: rect.left, right: rect.right,
										top: rect.top, bottom: rect.bottom, navRight: nav.getBoundingClientRect().right,
										navScroll: nav.scrollLeft }
								})()`)
								expect(area.label).toBe(label)
								expect(area.navScroll).toBe(0)
								expect(area.left).toBeGreaterThanOrEqual(0)
								expect(area.right, `${label} is completely visible`).toBeLessThanOrEqual(
									area.navRight + 0.5,
								)
								const at = {
									x: (area.left + area.right) / 2,
									y: (area.top + area.bottom) / 2,
									button: "left",
									clickCount: 1,
								}
								await send("Input.dispatchMouseEvent", { type: "mousePressed", ...at })
								await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at })
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const current = document.querySelector(${JSON.stringify(mainNavigation + " [aria-current=page]")})
										return location.pathname + location.search === ${JSON.stringify(route)} &&
											current?.textContent.trim() === ${JSON.stringify(label)} &&
											document.querySelector('main h1')?.textContent.trim() === ${JSON.stringify(heading)}
									})()`),
									label + " to open and mark its own link active",
								)
							}
							await viewport(1200)
							const desktop = await evaluate<{
								column: boolean
								active: string
							}>(`(() => {
								const nav = document.querySelector(${JSON.stringify(mainNavigation)})
								const links = nav.querySelectorAll('a')
								return {
									column: links[0].getBoundingClientRect().top < links[1].getBoundingClientRect().top,
									active: nav.querySelector('[aria-current=page]').textContent.trim(),
								}
							})()`)
							expect(desktop).toEqual({ column: true, active: "Webhooks" })
						}),
					),
				)
			}).pipe(Effect.scoped),
		)
	},
)
