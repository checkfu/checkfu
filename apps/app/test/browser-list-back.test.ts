import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"goes back to the row of a long list that was opened, and gives it the focus",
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
						for (let index = 0; index < 60; index++) {
							await owner.environments.create({ name: `Room ${index}` })
						}
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								await send("Page.navigate", { url: origin + "/environments" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await evaluate<void>("document.querySelector('button[type=\"submit\"]').click()")
								const heading = (title: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector('main h1')?.textContent === ${JSON.stringify(title)}`,
											),
										`the ${title} page`,
									)
								const row = `[...document.querySelectorAll('main tbody a')].find(a => a.textContent === 'Room 5')`
								await until(() => evaluate<boolean>(`Boolean(${row})`), "the list")
								const left = await evaluate<number>(`(() => {
									const link = ${row}
									link.scrollIntoView({ block: 'center' })
									link.focus({ preventScroll: true })
									return scrollY
								})()`)
								expect(left).toBeGreaterThan(500)
								for (const round of ["first", "second"]) {
									// A frame for the scroll event of the list, as a person's click comes after it.
									await evaluate<void>(
										"new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))",
									)
									await evaluate<void>(`${row}.click()`)
									await heading("Room 5")
									expect(await evaluate<number>("scrollY")).toBe(0)
									await evaluate<void>("history.back()")
									await until(
										() => evaluate<boolean>(`document.activeElement === ${row} && scrollY > 0`),
										`the opened row after going back the ${round} time`,
									)
									expect(await evaluate<number>("scrollY")).toBe(left)
								}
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
