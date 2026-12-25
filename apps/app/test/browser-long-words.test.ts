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
	"keeps detail pages as wide as the window when a description or message is one long word",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const word = "northern_region_reading_room_".repeat(8)
					const owner = new Checkfu({
						apiKey: TEST_API_KEY,
						baseURL: "https://api.test",
						fetch: apiFetch,
					})
					const environment = await owner.environments.create({ name: "Room", description: word })
					const agent = await owner.agents.create({
						name: "Reader",
						model: "claude-sonnet-5-5",
						description: word,
					})
					const automation = await owner.automations.create({
						name: "Reading list",
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [{ type: "user.message", content: [{ type: "text", text: word }] }],
					})
					const store = await owner.memoryStores.create({ name: "Notes", description: word })
					await owner.close()
					await withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: false,
							})
							await send("Page.navigate", { url: origin + `/environments/${environment.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate<void>("document.querySelector('button[type=\"submit\"]').click()")
							const beyond: Record<string, number> = {}
							for (const path of [
								`/environments/${environment.id}`,
								`/agents/${agent.id}`,
								`/automations/${automation.id}`,
								`/memory-stores/${store.id}`,
							]) {
								if (path !== `/environments/${environment.id}`) {
									await send("Page.navigate", { url: origin + path })
								}
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('main')?.innerText.includes(${JSON.stringify(word)}) === true`,
										),
									`the long word on ${path}`,
								)
								beyond[path.split("/")[1] ?? path] = await evaluate<number>(
									"document.documentElement.scrollWidth - document.documentElement.clientWidth",
								)
							}
							expect(beyond).toEqual({
								environments: 0,
								agents: 0,
								automations: 0,
								"memory-stores": 0,
							})
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"keeps every column in view when an API key or a member has a long name",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const create = async (path: string, body: Readonly<Record<string, string>>) => {
						const response = await apiFetch(`https://api.test${path}`, {
							method: "POST",
							headers: {
								authorization: `Bearer ${TEST_API_KEY}`,
								"content-type": "application/json",
							},
							body: JSON.stringify(body),
						})
						expect(response.ok).toBe(true)
					}
					const name = "northern_region_reading_room_".repeat(4).slice(0, 100)
					await create("/v1/api_keys", { name })
					await create("/v1/workspaces/ws_default/members", {
						identifier: "reader@example.com",
						display_name: name,
						role: "member",
					})
					await withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							await send("Emulation.setDeviceMetricsOverride", {
								width: 1280,
								height: 900,
								deviceScaleFactor: 1,
								mobile: false,
							})
							await send("Page.navigate", { url: origin + "/api-keys" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate<void>("document.querySelector('button[type=\"submit\"]').click()")
							const button = (label: string) =>
								`[...document.querySelectorAll('main tbody button')].find(b => b.textContent === '${label}')`
							const inView = async (label: string) => {
								await until(() => evaluate<boolean>(`Boolean(${button(label)})`), label)
								return evaluate<boolean>(
									`${button(label)}.getBoundingClientRect().right <= document.querySelector('main').getBoundingClientRect().right`,
								)
							}
							expect(await inView("Archive")).toBe(true)
							await send("Page.navigate", { url: origin + "/members" })
							expect(await inView("Remove")).toBe(true)
							// As wide as its widest choice, so that the chosen role is not cut.
							expect(
								await evaluate<boolean>(`(() => {
									const role = document.querySelector('main tbody select')
									const width = role.getBoundingClientRect().width
									role.style.width = 'max-content'
									role.style.minWidth = '0'
									return width >= role.getBoundingClientRect().width
								})()`),
							).toBe(true)
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
