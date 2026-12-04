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
	"finds named resources outside the current page and keeps archive and search navigation consistent",
	{ timeout: 90_000, tags: ["acceptance", "browser-resource-name-search"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				const owner = new Checkfu({
					baseUrl: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				const createEnvironment = async (name: string) =>
					owner.waitForPending(await owner.environments.create({ name }))
				const archived = yield* Effect.promise(() => createEnvironment("Café %_! Archive"))
				yield* Effect.promise(async () =>
					owner.waitForPending(await owner.environments.archive(archived.id)),
				)
				const active = yield* Effect.promise(() => createEnvironment("Café %_! Review"))
				yield* Effect.forEach(
					Array.from({ length: 100 }, (_, index) => `Workspace ${index}`),
					(name) => Effect.promise(() => createEnvironment(name)),
					{ concurrency: 10, discard: true },
				)
				yield* Effect.promise(async () => {
					const agent = await owner.waitForPending(
						await owner.agents.create({
							name: "Field notes assistant",
							model: "gpt-4o-mini",
						}),
					)
					const term = "cafe\u0301 %_!"
					const first = await owner.environments.list({ limit: 100, order: "desc" })
					expect(first.next_page).not.toBeNull()
					expect(first.data.some(({ id }) => id === active.id)).toBe(false)
					const hits = await owner.environments.list({
						name: term,
						include_archived: true,
						order: "desc",
					})
					expect(hits.data.map(({ id }) => id)).toEqual([active.id, archived.id])
					await withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: false,
							})
							const click = (selector: string, label: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
									const control = document.querySelector(${JSON.stringify(selector)})
									if (!control?.getClientRects().length || control.disabled) return false
									control.click()
									return true
								})()`),
									label,
								)
							const visible = (selector: string) =>
								evaluate<boolean>(
									`Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`,
								)
							const resourceLink = (kind: string, id: string) => `main a[href="/${kind}/${id}"]`
							const activeLink = resourceLink("environments", active.id)
							const archivedLink = resourceLink("environments", archived.id)
							const form = 'main form[role="search"]'
							const input = form + ' input[name="name"]'
							const url = () => evaluate<string>("location.href")
							await send("Page.navigate", { url: origin + "/environments" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click('main button[type="submit"]', "Sign in")
							await click('main nav[aria-label="Pages"] a', "Older environments")
							await until(() => visible(activeLink), "the older environment")
							expect(new URL(await url()).searchParams.has("page")).toBe(true)
							await evaluate(`document.querySelector(${JSON.stringify(input)}).focus()`)
							await send("Input.insertText", { text: term })
							await send("Input.dispatchKeyEvent", {
								type: "keyDown",
								key: "Enter",
								code: "Enter",
								text: "\r",
								windowsVirtualKeyCode: 13,
							})
							await send("Input.dispatchKeyEvent", {
								type: "keyUp",
								key: "Enter",
								code: "Enter",
								windowsVirtualKeyCode: 13,
							})
							await until(async () => {
								const search = new URL(await url()).searchParams
								return (
									search.get("name") === term && !search.has("page") && (await visible(activeLink))
								)
							}, "the filtered environment on the first matching page")
							expect(await visible(archivedLink)).toBe(false)
							expect(await visible('main nav[aria-label="Pages"]')).toBe(false)
							await click('main input[type="checkbox"]', "Include archived")
							await until(
								() => visible(archivedLink),
								"the archived environment in the same search",
							)
							expect(new URL(await url()).searchParams.get("name")).toBe(term)
							await click('main button[aria-label="Clear name search"]', "Clear search")
							await until(
								async () => !new URL(await url()).searchParams.has("name"),
								"the cleared URL",
							)
							expect(new URL(await url()).searchParams.get("include_archived")).toBe("true")
							expect(
								await evaluate<boolean>(
									`document.activeElement === document.querySelector(${JSON.stringify(input)})`,
								),
							).toBe(true)
							expect(
								await evaluate<number>("document.documentElement.scrollWidth"),
							).toBeLessThanOrEqual(390)

							await send("Page.navigate", { url: origin + "/agents?name=field+notes" })
							await until(
								() => visible(resourceLink("agents", agent.id)),
								"the Agent search deep link",
							)
							const current = await owner.agents.list({ name: "field notes" })
							expect(current.data.map(({ id }) => id)).toEqual([agent.id])
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
