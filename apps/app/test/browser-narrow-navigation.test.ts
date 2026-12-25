import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const sections = [
	["/sessions", "Sessions", "Sessions"],
	["/agents", "Agents", "Agents"],
	["/environments", "Environments", "Environments"],
	["/automations", "Automations", "Automations"],
	["/runs", "Runs", "Runs"],
	["/issues", "Issues", "Issues"],
	["/evals", "Evals", "Evals"],
	["/files", "Files", "Files"],
	["/artifacts", "Artifacts", "Artifacts"],
	["/memory-stores", "Memory", "Memory"],
	["/vaults", "Vaults", "Vaults"],
	["/integrations?view=catalog", "Integrations", "Integration catalog"],
	["/api-keys", "API keys", "API keys"],
	["/browser-sessions", "Sign-ins", "Sign-ins"],
	["/members", "Members", "Members"],
	["/traces", "Traces", "Traces"],
	["/webhooks", "Webhooks", "Webhooks"],
	["/models", "Models", "Models"],
	["/budgets", "Budgets", "Budgets"],
	["/usage", "Usage", "Usage"],
] as const

it.skipIf(!required && !chrome)(
	"keeps desktop navigation and account controls reachable in a short window",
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
							await send("Emulation.setDeviceMetricsOverride", {
								width: 1200,
								height: 360,
								deviceScaleFactor: 1,
								mobile: false,
							})
							await send("Page.navigate", { url: origin + "/sessions" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate<void>("document.querySelector('button[type=\"submit\"]').click()")
							await until(
								() =>
									evaluate<boolean>(
										'document.querySelector("main h1")?.textContent === "Sessions"',
									),
								"the signed-in Sessions screen",
							)
							const geometry = () =>
								evaluate<{
									accountVisible: boolean
									navScroll: number
									pageScroll: number
									footerTop: number
								}>(`(() => {
									const button = document.querySelector('button[aria-label="Sign out"]')
									const footer = button.getBoundingClientRect()
									return {
										accountVisible: footer.top >= 0 && footer.bottom <= innerHeight,
										navScroll: document.querySelector('nav[aria-label="Main"]').scrollTop,
										pageScroll: scrollY,
										footerTop: footer.top,
									}
								})()`)
							const initial = await geometry()
							expect(initial.accountVisible).toBe(true)
							const point = await evaluate<{ x: number; y: number }>(`(() => {
								const rect = document.querySelector('nav[aria-label="Main"]').getBoundingClientRect()
								return { x: rect.left + rect.width / 2, y: rect.top + 20 }
							})()`)
							await send("Input.dispatchMouseEvent", {
								type: "mouseWheel",
								...point,
								deltaX: 0,
								deltaY: 1000,
							})
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const nav = document.querySelector('nav[aria-label="Main"]')
										const last = nav.querySelector('a[href="/usage"]').getBoundingClientRect()
										const bounds = nav.getBoundingClientRect()
										return nav.scrollTop > 0 && last.top >= bounds.top && last.bottom <= bounds.bottom + 0.5
									})()`),
								"the lowest navigation section reached by scrolling the sidebar",
							)
							expect(await geometry()).toMatchObject({
								accountVisible: true,
								pageScroll: initial.pageScroll,
								footerTop: initial.footerTop,
							})

							const key = async (code: string, windowsVirtualKeyCode: number, modifiers = 0) => {
								const input = { code, key: code, windowsVirtualKeyCode, modifiers }
								await send("Input.dispatchKeyEvent", {
									...input,
									type: "keyDown",
									...(code === "Enter" ? { text: "\r" } : {}),
								})
								await send("Input.dispatchKeyEvent", { ...input, type: "keyUp" })
							}
							await evaluate<void>(
								"document.querySelector('button[aria-label=\"Sign out\"]').focus()",
							)
							await key("Tab", 9, 8)
							await key("Tab", 9, 8)
							expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
								"Usage",
							)
							await key("Enter", 13)
							await until(
								() =>
									evaluate<boolean>(`location.pathname === "/usage" &&
										document.querySelector('nav[aria-label="Main"] [aria-current="page"]')?.textContent.trim() === "Usage" &&
										document.querySelector("main h1")?.textContent.trim() === "Usage"`),
								"Usage reached with the keyboard",
							)
							expect((await geometry()).accountVisible).toBe(true)

							await evaluate<void>(
								`document.querySelector('nav[aria-label="Main"] a[href="/agents"]').focus()`,
							)
							await key("Enter", 13)
							await until(
								() =>
									evaluate<boolean>(`location.pathname === "/agents" &&
									document.querySelector("main h1")?.textContent === "Agents"`),
								"the Agents page after keyboard navigation on desktop",
							)
							expect(await evaluate<string>("document.activeElement.id")).toBe("dashboard-main")
							await key("Tab", 9)
							expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
								"New agent",
							)

							const previousDocument = await evaluate<number>("performance.timeOrigin")
							await send("Page.reload")
							await until(
								() =>
									evaluate<boolean>(`performance.timeOrigin !== ${previousDocument} &&
										document.querySelector("main h1")?.textContent === "Agents"`),
								"a fresh Agents page with keyboard focus at the start",
							)
							const historyLength = await evaluate<number>("history.length")
							await key("Tab", 9)
							expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
								"Skip to content",
							)
							await key("Enter", 13)
							await until(
								() =>
									evaluate<boolean>('document.activeElement === document.querySelector("main")'),
								"the skip link moves keyboard focus into the main content",
								5000,
							)
							expect(await evaluate<number>("history.length")).toBe(historyLength)
							await key("Tab", 9)
							expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
								"New agent",
							)
						}),
					),
				)
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"finds archived resources from their catalogs and offers only active Vaults during connector setup",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the archived catalog journey.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const active = await owner.agents.create({
							name: "Reading assistant",
							model: "gpt-4o-mini",
						})
						const agent = await owner.agents.create({
							name: "Retired reading assistant",
							model: "gpt-4o-mini",
						})
						const environment = await owner.environments.create({ name: "Retired workspace" })
						const store = await owner.memoryStores.create({ name: "Retired reading notes" })
						await owner.vaults.create({ display_name: "Reading room access" })
						await owner.vaults.create({ display_name: "Reference shelves" })
						const {
							data: [vault, activeVault],
						} = await owner.vaults.list()
						assert.ok(vault && activeVault)
						const automation = await owner.automations.create(
							{
								name: "Retired reading review",
								agent: active.id,
								environment_id: environment.id,
								initial_events: [
									{ type: "user.message", content: [{ type: "text", text: "Review one book." }] },
								],
							},
							{ idempotencyKey: "catalog-retired-reading-review" },
						)
						await owner.automations.archive(automation.id)
						await owner.agents.archive(agent.id, { version: agent.version })
						await owner.environments.archive(environment.id)
						await owner.memoryStores.archive(store.id)
						await owner.vaults.archive(vault.id)
						const catalog = [
							["/agents", agent, active.name],
							["/environments", environment, "No active environments."],
							["/automations", automation, "No active automations."],
							["/memory-stores", store, "No active memory stores."],
							["/vaults", { id: vault.id, name: vault.display_name }, activeVault.display_name],
						] as const
						const forward: typeof fetch = (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							if (request.method === "GET" && ["/v1/agents", "/v1/vaults"].includes(url.pathname)) {
								url.searchParams.set("limit", "1")
								return apiFetch(new Request(url, request))
							}
							return apiFetch(request)
						}
						await withDashboard(forward, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const viewport = (width: number) =>
									send("Emulation.setDeviceMetricsOverride", {
										width,
										height: 844,
										deviceScaleFactor: 1,
										mobile: false,
									})
								const see = (text: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector('main')?.innerText.includes(${JSON.stringify(text)})`,
											),
										text,
									)
								const checkbox = `[...document.querySelectorAll('main label')].find(label => label.textContent.trim() === 'Include archived')?.control`
								const toggle = () =>
									until(
										() =>
											evaluate<boolean>(`(() => {
									const checkbox = ${checkbox}
									if (!checkbox || checkbox.disabled) return false
									checkbox.click()
									return true
								})()`),
										"the Include archived checkbox",
									)
								await send("Page.navigate", { url: origin + "/agents" })
								await viewport(390)
								await enterDashboardKey(browser, TEST_API_KEY)
								await evaluate(`document.querySelector('button[type="submit"]').click()`)
								const { click, link } = connectionControls(browser)
								for (const [path, archived, defaultText] of catalog) {
									if (path !== "/agents") {
										await send("Page.navigate", { url: origin + path })
									}
									await see(defaultText)
									const detailPath = `${path}/${archived.id}`
									const target = `main a:is([href="${detailPath}"], [href^="${detailPath}?"])`
									expect(
										await evaluate<boolean>(`!!document.querySelector(${JSON.stringify(target)})`),
									).toBe(false)
									expect(
										await evaluate<boolean>(`!!(${checkbox})`),
										`${path} has an archive filter`,
									).toBe(true)
									const archivedRow = () =>
										until(
											() =>
												evaluate<boolean>(`(() => {
											const link = document.querySelector(${JSON.stringify(target)})
											return location.pathname === ${JSON.stringify(path)} && location.search === '?include_archived=true' &&
												link?.textContent.trim() === ${JSON.stringify(archived.name)} && link.closest('tr').textContent.includes('Archived')
										})()`),
											`the archived ${archived.name}`,
										)
									await toggle()
									await archivedRow()
									if (path === "/agents" || path === "/automations" || path === "/vaults") {
										const href = await evaluate<string>(
											`document.querySelector(${JSON.stringify(target)}).href`,
										)
										expect(new URL(href).searchParams.get("from")).toBe(
											path + "?include_archived=true",
										)
									}
									expect(
										await evaluate<{
											scrolls: boolean
											cellsFit: boolean
											nameAndStatusShareRow: boolean
										}>(`(() => {
											const link = document.querySelector(${JSON.stringify(target)})
											const row = link.closest('tr')
											const viewport = row.closest('table').parentElement
											const bounds = viewport.getBoundingClientRect()
											const status = [...row.cells].find(cell => cell.textContent.includes('Archived'))
											return {
												scrolls: viewport.scrollWidth > viewport.clientWidth,
												cellsFit: [...row.cells].every(cell => {
													const rect = cell.getBoundingClientRect()
													return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1
												}),
												nameAndStatusShareRow: Math.abs(link.closest('td').getBoundingClientRect().top - status.getBoundingClientRect().top) <= 1,
											}
										})()`),
										`the phone-width ${path} resource row`,
									).toEqual({ scrolls: false, cellsFit: true, nameAndStatusShareRow: true })
									if (path === "/agents" || path === "/vaults") {
										await viewport(1200)
										expect(
											await evaluate<string>(
												`getComputedStyle(document.querySelector(${JSON.stringify(target)}).closest('tr')).display`,
											),
										).toBe("table-row")
										await viewport(390)
									}
									await evaluate(`document.querySelector(${JSON.stringify(target)}).click()`)
									await until(
										() =>
											evaluate<boolean>(
												`location.pathname === ${JSON.stringify(detailPath)} && document.querySelector('main h1')?.textContent.trim() === ${JSON.stringify(archived.name)}`,
											),
										`the saved detail page for ${archived.name}`,
									)
									if (path === "/vaults") {
										await openDashboardLink(
											evaluate,
											`${path}?include_archived=true#${archived.id}`,
										)
										await until(
											() =>
												evaluate<boolean>(
													`document.activeElement?.id === ${JSON.stringify(archived.id)}`,
												),
											"focus returned to the archived Vault",
										)
									} else {
										await evaluate("history.back()")
									}
									await archivedRow()
									if (path === "/agents" || path === "/vaults") {
										const pageLink = await until(
											() =>
												evaluate<string | undefined>(
													`document.querySelector('main a[href*="page="]')?.href`,
												),
											`the archived ${path} catalog’s next page`,
										)
										expect(new URL(pageLink).searchParams.get("include_archived")).toBe("true")
										await send("Page.navigate", { url: pageLink })
										await see(path === "/agents" ? active.name : activeVault.display_name)
										expect(await evaluate<boolean>(`(${checkbox})?.checked === true`)).toBe(true)
										if (path === "/vaults") {
											const pageUrl = new URL(pageLink)
											const vaultUrl = new URL(await link(activeVault.display_name))
											expect(vaultUrl.searchParams.get("from")).toBe(
												pageUrl.pathname + pageUrl.search,
											)
										}
									}
									await toggle()
									await until(
										() =>
											evaluate<boolean>(
												`location.search === '' && !document.querySelector(${JSON.stringify(target)})`,
											),
										"the default catalog at its first page",
									)
								}
								await see("Models page")
								await send("Page.navigate", { url: origin + "/integrations?view=catalog" })
								await click("Choose a vault for Linear MCP", "a")
								await see(activeVault.display_name)
								expect(await evaluate<boolean>(`!!(${checkbox})`)).toBe(false)
								const pickerShowsProviderForm = () =>
									evaluate<boolean>("!!document.querySelector('#provider-credentials')")
								expect(await pickerShowsProviderForm()).toBe(false)
								expect(await evaluate<string>("location.search")).toBe("?connector=linear")
								await send("Page.navigate", {
									url: origin + "/vaults?connector=linear&include_archived=true&provider=openai",
								})
								await see(activeVault.display_name)
								expect(await evaluate<boolean>(`!!(${checkbox})`)).toBe(false)
								expect(await pickerShowsProviderForm()).toBe(false)
								await click(activeVault.display_name, "a")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify(`/vaults/${activeVault.id}`)} && location.search === '?connector=linear' && document.querySelector('main h1')?.textContent.trim() === ${JSON.stringify(activeVault.display_name)}`,
										),
									"the active Vault with the selected connector",
								)
								await owner.vaults.archive(activeVault.id)
								await send("Page.navigate", { url: origin + "/vaults?connector=linear" })
								await see("No active vaults.")
								const create = new URL(await link("New vault"))
								expect(create.pathname + create.search).toBe("/vaults/new?connector=linear")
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

it.skipIf(!required && !chrome)(
	"reloads once when a dropped route script fails, offers a reload when another fails soon after, and waits while the browser is offline",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the page recovery journey.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				const owner = yield* Effect.acquireRelease(
					Effect.sync(
						() =>
							new Checkfu({
								dangerouslyAllowBrowser: true,
								baseURL: "https://api.test",
								apiKey: TEST_API_KEY,
								fetch: apiFetch,
							}),
					),
					(owner) => Effect.promise(() => owner.close()),
				)
				const vault = yield* Effect.promise(
					async () => await owner.vaults.create({ display_name: "Reading room access" }),
				)
				yield* Effect.promise(() =>
					withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							await send("Page.navigate", { url: origin + "/sessions" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate(`document.querySelector('button[type="submit"]').click()`)
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector("main h1")?.textContent === "Sessions"`,
									),
								"the signed-in Sessions page",
							)
							const documentOf = () => evaluate<number>("performance.timeOrigin")
							// Chrome fails a script the way a network change drops it: "once" fails the first
							// script the page asks for next, "always" fails that script on every request.
							let failing: "off" | "once" | "always" = "once"
							let target: string | undefined
							let failures = 0
							const interceptions = new Set<Promise<void>>()
							const interceptionErrors: Array<unknown> = []
							browser.onEvent("Fetch.requestPaused", (params) => {
								const { requestId, request } = params as {
									requestId: string
									request: { url: string }
								}
								const fails =
									failing !== "off" &&
									(target === undefined || request.url === target) &&
									(failing === "always" || failures === 0)
								if (fails) {
									target ??= request.url
									failures++
								}
								const interception = send(
									fails ? "Fetch.failRequest" : "Fetch.continueRequest",
									fails ? { requestId, errorReason: "InternetDisconnected" } : { requestId },
								).then(
									() => undefined,
									(error: unknown) => {
										// Reloading can cancel unrelated scripts before Chrome continues them.
										if (
											!fails &&
											error instanceof Error &&
											error.message === "Invalid InterceptionId."
										) {
											return
										}
										interceptionErrors.push(error)
									},
								)
								interceptions.add(interception)
								void interception.then(() => interceptions.delete(interception))
							})
							await send("Fetch.enable", {
								patterns: [{ urlPattern: `${origin}/assets/*.js`, requestStage: "Request" }],
							})
							try {
								const signedIn = await documentOf()
								await evaluate(
									`document.querySelector('nav[aria-label="Main"] a[href="/vaults"]').click()`,
								)
								await until(
									() =>
										evaluate<boolean>(
											`performance.timeOrigin !== ${signedIn} &&
												document.querySelector("main h1")?.textContent === "Vaults" &&
												document.querySelector('main a[href="/vaults/${vault.id}"]')?.textContent.trim() === ${JSON.stringify(vault.display_name)}`,
										),
									"the saved Vault in a fresh document after one dropped script",
								)
								expect(failures).toBe(1)
								expect(await evaluate<string>("location.pathname")).toBe("/vaults")

								const recovered = await documentOf()
								failing = "always"
								target = undefined
								failures = 0
								await evaluate(
									`document.querySelector('nav[aria-label="Main"] a[href="/agents"]').click()`,
								)
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector("main")?.textContent.includes("Could not load this page")`,
										),
									"the route load failure without a second automatic reload",
								)
								expect(await documentOf()).toBe(recovered)
								expect(failures).toBe(1)
								expect(await evaluate<string>("location.pathname")).toBe("/agents")
							} finally {
								failing = "off"
								await send("Fetch.disable")
								await Promise.all(interceptions)
							}
							expect(interceptionErrors).toEqual([])
							const failedDocument = await documentOf()
							expect(
								await evaluate<boolean>(`(() => {
								const button = [...document.querySelectorAll("main button")].find(button => button.textContent.trim() === "Reload page")
								if (!button || button.disabled || !button.getBoundingClientRect().height) return false
								button.focus()
								return document.activeElement === button
							})()`),
							).toBe(true)
							await send("Input.dispatchKeyEvent", {
								type: "keyDown",
								key: "Enter",
								code: "Enter",
								windowsVirtualKeyCode: 13,
								text: "\r",
							})
							await until(
								() =>
									evaluate<boolean>(
										`performance.timeOrigin !== ${failedDocument} &&
											document.querySelector("main h1")?.textContent === "Agents"`,
									),
								"the Agents page in a fresh document",
							)
							expect(await evaluate<string>("location.pathname")).toBe("/agents")
							expect(
								await evaluate<string>(
									`document.querySelector('nav [aria-current="page"]')?.textContent.trim()`,
								),
							).toBe("Agents")

							const online = await documentOf()
							await evaluate(`sessionStorage.removeItem("checkfu:chunk-reload")`)
							const connection = (offline: boolean) =>
								send("Network.emulateNetworkConditions", {
									offline,
									latency: 0,
									downloadThroughput: -1,
									uploadThroughput: -1,
								})
							const goOfflineTo = async (href: string) => {
								await connection(true)
								// The pointer reaches the link first, and that asks for the page's code.
								await evaluate(`(() => {
									const link = document.querySelector('nav[aria-label="Main"] a[href="${href}"]')
									link.dispatchEvent(new Event("pointerover", { bubbles: true }))
									link.click()
								})()`)
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === "${href}" && document.querySelector("main")?.textContent.includes("The connection was lost before Checkfu answered.")`,
										),
									`the lost connection on ${href}`,
								)
							}
							await goOfflineTo("/files")
							expect(await documentOf()).toBe(online)
							await connection(false)
							await until(
								() =>
									evaluate<boolean>(
										`performance.timeOrigin !== ${online} &&
											document.querySelector("main h1")?.textContent === "Files"`,
									),
								"the Files page in a fresh document once the browser is online",
							)

							// The page asks the server once the connection has settled, then decides.
							const reconnect = async () => {
								const since = await evaluate<number>(`performance.now()`)
								await connection(false)
								await until(
									() =>
										evaluate<boolean>(
											`performance.getEntriesByType("resource").some(({ name, startTime, responseStatus }) => name.endsWith("/auth/session") && startTime > ${since + 900} && responseStatus > 0)`,
										),
									"an answer after the connection returned",
								)
								await new Promise((resolve) => {
									setTimeout(resolve, 250)
								})
							}
							// A connection that comes and goes does not reload again within the window.
							const reloaded = await documentOf()
							await goOfflineTo("/issues")
							await reconnect()
							expect(await documentOf()).toBe(reloaded)

							// Text in a form that holds no navigation is kept, and the reload waits until it is gone.
							await evaluate(
								`document.querySelector('nav[aria-label="Main"] a[href="/budgets"]').click()`,
							)
							await until(
								() =>
									evaluate<boolean>(
										`(() => {
											const create = [...document.querySelectorAll("main button")].find((button) => button.textContent.trim() === "Create budget")
											create?.click()
											return document.querySelector("#budget-name") !== null
										})()`,
									),
								"the budget form",
							)
							await evaluate(`document.querySelector("#budget-name").focus()`)
							await send("Input.insertText", { text: "Unsent" })
							await evaluate(`sessionStorage.removeItem("checkfu:chunk-reload")`)
							await connection(true)
							await reconnect()
							expect(await documentOf()).toBe(reloaded)
							expect(await evaluate<string>(`document.querySelector("#budget-name").value`)).toBe(
								"Unsent",
							)
							await evaluate(`document.querySelector("#budget-name").select()`)
							await send("Input.insertText", { text: "" })
							await connection(true)
							await connection(false)
							await until(
								async () => (await documentOf()) !== reloaded,
								"a fresh document once nothing is typed",
							)
						}),
					),
				)
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"keeps the narrow header compact and opens every dashboard section through the disclosed navigation",
	{ timeout: 75_000, tags: ["acceptance"] },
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
							expect(await evaluate<string>("document.title")).toBe("Sign in · Checkfu")
							await evaluate<void>(`document.querySelector('button[type="submit"]').click()`)
							const mainNavigation = 'nav[aria-label="Main"]'
							const menuButton = 'button[aria-controls="dashboard-navigation"]'
							await until(
								() =>
									evaluate<boolean>(`!!document.querySelector(${JSON.stringify(mainNavigation)})`),
								"the signed-in dashboard navigation",
							)
							const collapsed = () =>
								until(
									() =>
										evaluate<boolean>(`(() => {
										const nav = document.querySelector(${JSON.stringify(mainNavigation)})
										const toggle = document.querySelector(${JSON.stringify(menuButton)})
										return toggle?.textContent.trim() === "Menu" &&
											toggle.getAttribute("aria-expanded") === "false" &&
											nav?.getBoundingClientRect().height === 0 &&
											toggle.closest("aside").getBoundingClientRect().height < 80
									})()`),
									"the compact navigation with its links collapsed",
								)
							await collapsed()
							const workspaceButton = 'button[aria-label="Workspace: Default"]'
							const compactWorkspace = () =>
								evaluate<boolean>(`(() => {
									const button = document.querySelector(${JSON.stringify(workspaceButton)})
									const bounds = button?.closest('aside')?.getBoundingClientRect()
									const rect = button?.getBoundingClientRect()
									return !!bounds && !!rect && rect.top >= bounds.top && rect.bottom <= bounds.bottom &&
										button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
								})()`)
							const clickMenu = () =>
								evaluate(`document.querySelector(${JSON.stringify(menuButton)}).click()`)
							await viewport(320)
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector(${JSON.stringify(workspaceButton)})?.getClientRects().length === 0`,
									),
								"the workspace switcher is hidden while the phone menu is closed",
							)
							await clickMenu()
							await until(compactWorkspace, "the workspace switcher is reachable in the open menu")
							await evaluate(`document.querySelector(${JSON.stringify(workspaceButton)}).click()`)
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const trigger = document.querySelector(${JSON.stringify(workspaceButton)})
										const option = [...trigger.closest('aside').querySelectorAll('button')]
											.find(item => item.textContent.trim() === "Default" && item !== trigger)
										const rect = option?.getBoundingClientRect()
										const header = trigger.closest('aside').getBoundingClientRect()
										return trigger.getAttribute('aria-expanded') === 'true' && !!rect &&
											rect.top >= header.bottom && rect.bottom <= innerHeight &&
											option.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
									})()`),
								"workspace options open below the compact header",
							)
							await evaluate(`document.querySelector(${JSON.stringify(workspaceButton)}).click()`)
							await clickMenu()
							await collapsed()
							await viewport(390)
							await evaluate(`document.querySelector(${JSON.stringify(menuButton)}).focus()`)
							const key = async (code: string, virtualCode: number) => {
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: code,
									code,
									windowsVirtualKeyCode: virtualCode,
									...(code === "Enter" ? { text: "\r" } : {}),
								})
								await send("Input.dispatchKeyEvent", {
									type: "keyUp",
									key: code,
									code,
									windowsVirtualKeyCode: virtualCode,
								})
							}
							await key("Enter", 13)
							await until(
								() =>
									evaluate<boolean>(`document.querySelector(${JSON.stringify(menuButton)})
									?.getAttribute("aria-expanded") === "true"`),
								"the keyboard opens main navigation",
							)
							await until(
								compactWorkspace,
								"the workspace switcher stays within the wider phone header",
							)
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const icons = [...document.querySelectorAll('#dashboard-navigation svg use')]
										return icons.length === ${sections.length} &&
											icons.every(icon => icon.getBBox().width > 0 && icon.getBBox().height > 0)
									})()`),
								"each navigation icon renders",
							)
							await key("Tab", 9)
							expect(
								await evaluate<string>("document.activeElement.getAttribute('aria-label')"),
							).toBe("Workspace: Default")
							await key("Tab", 9)
							expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
								"Sessions",
							)
							await key("Escape", 27)
							await collapsed()
							await until(
								() =>
									evaluate<boolean>(
										`document.activeElement.matches(${JSON.stringify(menuButton)})`,
									),
								"Escape returns focus to the menu button",
							)

							await key("Enter", 13)
							await until(
								() =>
									evaluate<boolean>(`document.querySelector(${JSON.stringify(menuButton)})
										?.getAttribute("aria-expanded") === "true"`),
								"the compact menu opens again",
							)
							await key("Tab", 9)
							await key("Tab", 9)
							await key("Tab", 9)
							expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
								"Agents",
							)
							await key("Enter", 13)
							await until(
								() =>
									evaluate<boolean>(
										`location.pathname === "/agents" &&
											document.querySelector("main h1")?.textContent === "Agents"`,
									),
								"Agents opens after keyboard activation",
							)
							await collapsed()
							expect(await evaluate<string>("document.activeElement.id")).toBe("dashboard-main")
							await key("Tab", 9)
							expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
								"New agent",
							)

							for (const [route, label, heading] of sections) {
								await evaluate(`document.querySelector(${JSON.stringify(menuButton)}).click()`)
								await until(
									() =>
										evaluate<boolean>(`document.querySelector(${JSON.stringify(mainNavigation)})
										.getBoundingClientRect().height > 0`),
									"the menu displays the navigation links",
								)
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
								expect(await evaluate<string>("document.title")).toBe(label + " · Checkfu")
								await collapsed()
							}
							await viewport(1200)
							const desktop = await evaluate<{
								column: boolean
								active: string
								menuVisible: boolean
							}>(`(() => {
								const nav = document.querySelector(${JSON.stringify(mainNavigation)})
								const links = nav.querySelectorAll('a')
								return {
									column: links[0].getBoundingClientRect().top < links[1].getBoundingClientRect().top,
									active: nav.querySelector('[aria-current=page]').textContent.trim(),
									menuVisible: document.querySelector(${JSON.stringify(menuButton)}).getBoundingClientRect().width > 0,
								}
							})()`)
							expect(desktop).toEqual({ column: true, active: "Usage", menuVisible: false })
							const draft = await browser.openTab(origin + "/automations/new")
							await until(
								() =>
									draft.evaluate<boolean>(
										`document.querySelector("main h1")?.textContent.trim() === "New automation"`,
									),
								"the Automation draft in a second tab",
							)
							expect(await draft.evaluate<string>("document.title")).toBe(
								"New automation · Checkfu",
							)
							expect(await evaluate<string>("document.title")).toBe("Usage · Checkfu")
							await draft.send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 400,
								deviceScaleFactor: 1,
								mobile: false,
							})
							await until(
								() =>
									draft.evaluate<boolean>(`document.documentElement.scrollHeight > 620 &&
									!!document.getElementById("automation-message")`),
								"the Automation form extends below the phone viewport",
							)
							await draft.evaluate<void>('document.getElementById("automation-message").focus()')
							await draft.send("Input.insertText", { text: "Summarize this week’s reading notes." })
							await draft.evaluate<void>("window.scrollTo(0, 220)")
							const scrolled = await until(async () => {
								const y = await draft.evaluate<number>("scrollY")
								return y >= 200 && y
							}, "the reader is partway through the Automation form")
							const menu = await draft.evaluate<{ x: number; y: number; clickable: boolean }>(
								`(() => {
									const button = document.querySelector(${JSON.stringify(menuButton)})
									const rect = button.getBoundingClientRect()
									const x = rect.left + rect.width / 2
									const y = rect.top + rect.height / 2
									return { x, y, clickable: button.contains(document.elementFromPoint(x, y)) }
								})()`,
							)
							expect(menu.clickable, "Menu is reachable partway through the form").toBe(true)
							const point = { x: menu.x, y: menu.y, button: "left", clickCount: 1 }
							await draft.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point })
							await draft.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point })
							await until(
								() =>
									draft.evaluate<boolean>(`(() => {
										const menu = document.querySelector(${JSON.stringify(menuButton)})
										const nav = document.querySelector(${JSON.stringify(mainNavigation)})
										const bottom = nav.querySelector('[href="/webhooks"]').getBoundingClientRect()
										const within = document.elementFromPoint(bottom.left + 12, bottom.top + bottom.height / 2)
										return menu.getAttribute('aria-expanded') === 'true' && nav.contains(within)
									})()`),
								"the disclosed menu overlays the form and keeps Webhooks reachable",
							)
							expect(await draft.evaluate<number>("scrollY")).toBe(scrolled)
							await draft.send("Input.dispatchKeyEvent", {
								type: "keyDown",
								key: "Escape",
								code: "Escape",
								windowsVirtualKeyCode: 27,
							})
							await until(
								() =>
									draft.evaluate<boolean>(`document.activeElement?.matches(${JSON.stringify(menuButton)}) &&
										document.activeElement.getAttribute("aria-expanded") === "false"`),
								"Escape closes the menu and restores focus to its button",
							)
							expect(await draft.evaluate<number>("scrollY")).toBe(scrolled)
							expect(
								await draft.evaluate<string>('document.getElementById("automation-message").value'),
							).toBe("Summarize this week’s reading notes.")
						}),
					),
				)
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"shows a collector retry and updates its status after a test span",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				let sent = false
				const forward: typeof fetch = async (input, init) => {
					const request =
						typeof input === "object" && "method" in input ? input : new Request(input, init)
					const path = new URL(request.url).pathname
					const id = "otel_111111111111111111111111"
					if (path === "/v1/otel_exporters/" + id + "/test" && request.method === "POST") {
						sent = true
						return Response.json({ status: "delivered", attempt: 1, http_status: 200, at: 2000 })
					}
					if (path === "/v1/otel_exporters") {
						return Response.json({
							data: [
								{
									id,
									endpoint: "https://collector.example.test/private-path",
									name: "Operations",
									enabled: true,
									protocol: "otlp_http_json",
									sample_rate: 0.25,
									created_at: "2026-01-01T00:00:00.000Z",
									last_delivery: sent
										? { status: "delivered", attempt: 1, http_status: 200, at: 2000 }
										: { status: "retrying", attempt: 2, http_status: 503, at: 1000 },
								},
							],
						})
					}
					return apiFetch(input, init)
				}
				yield* Effect.promise(() =>
					withDashboard(forward, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							await send("Page.navigate", { url: origin + "/traces" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate("document.querySelector('button[type=submit]').click()")
							const shows = (text: string) =>
								until(
									() =>
										evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(text)})`),
									text,
								)
							await shows("Retrying · attempt 2 · HTTP 503")
							await shows("collector.example.test")
							await shows("25%")
							expect(await evaluate<string>("document.body.innerText")).not.toContain(
								"private-path",
							)
							await evaluate(
								"[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Send test').click()",
							)
							await shows("Delivered · attempt 1 · HTTP 200")
							expect(sent).toBe(true)
						}),
					),
				)
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"changes a workspace role and confirms removal of a member",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const directory = owner.workspaces.members
					await directory.create("ws_default", {
						identifier: "casey@example.test",
						display_name: "Casey",
						role: "viewer",
					})
					await withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							await send("Page.navigate", { url: origin + "/members" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate("document.querySelector('button[type=submit]').click()")
							const shows = (text: string) =>
								until(
									() =>
										evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(text)})`),
									text,
								)
							const click = async (text: string) => {
								await until(
									() =>
										evaluate<boolean>(
											`[...document.querySelectorAll('button')].some(b=>!b.disabled && b.textContent.trim()===${JSON.stringify(text)})`,
										),
									text,
								)
								await evaluate(
									`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)}).click()`,
								)
							}
							await shows("Casey")
							const role =
								"document.querySelector('select[aria-label=\"Role for casey@example.test\"]')"
							await evaluate(
								`(()=>{const s=${role}; s.value='member';s.dispatchEvent(new Event('change',{bubbles:true}))})()`,
							)
							await click("Save role")
							await until(
								async () => (await directory.list("ws_default")).members[0]?.role === "member",
								"role persisted",
							)
							await click("Remove")
							await click("Cancel")
							expect((await directory.list("ws_default")).members).toHaveLength(1)
							await click("Remove")
							await click("Confirm removal")
							await shows("No members in this workspace.")
							expect((await directory.list("ws_default")).members).toHaveLength(0)
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"lists sign-ins and ends a second session for the same key",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(() =>
					withDashboard(apiFetch, async (origin) => {
						const first = await fetch(origin + "/auth/sign-in", {
							method: "POST",
							headers: { origin },
							body: new URLSearchParams({ key: TEST_API_KEY }),
						})
						const cookie = first.headers.get("set-cookie")?.split(";")[0] ?? ""
						const status = async () =>
							(await fetch(origin + "/auth/session", { headers: { cookie } })).status
						expect(await status()).toBe(204)
						await withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							await send("Page.navigate", { url: origin + "/browser-sessions" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate("document.querySelector('button[type=submit]').click()")
							for (const label of ["End sign-in", "Confirm sign-out"]) {
								await until(
									() =>
										evaluate<boolean>(
											`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()===${JSON.stringify(label)})`,
										),
									label,
								)
								await evaluate(
									`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}).click()`,
								)
							}
							await until(async () => (await status()) === 401, "first browser is refused")
							await until(
								() =>
									evaluate<boolean>(
										"document.body.innerText.includes('This browser')&&!document.body.innerText.includes('End sign-in')",
									),
								"only this browser remains",
							)
						})
					}),
				)
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"opens the failed runs of the issue's Agent version and returns to Issues",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const queries: Array<URLSearchParams> = []
		const at = "2026-12-19T10:00:00.000Z"
		await withDashboard(
			async (input) => {
				const url = new URL(typeof input === "object" && "url" in input ? input.url : input)
				if (url.pathname === "/v1/issues") {
					return Response.json({
						data: [
							{
								type: "issue",
								id: "iss_0123456789abcdef01234567",
								agent_id: "agnt_support",
								agent_version: 2,
								error_type: "overload",
								title: "Overload in version 2",
								status: "open",
								resolution_note: null,
								occurrences: 4,
								first_seen_at: at,
								last_seen_at: at,
								status_changed_at: null,
								created_at: at,
								example_runs: [],
							},
						],
						next_page: null,
					})
				}
				if (url.pathname === "/v1/runs") {
					queries.push(url.searchParams)
					return Response.json({ data: [], groups: [], next_page: null })
				}
				return Response.json({})
			},
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { send, evaluate } = browser
					await send("Emulation.setDeviceMetricsOverride", {
						width: 360,
						height: 640,
						deviceScaleFactor: 1,
						mobile: false,
					})
					await send("Page.navigate", { url: origin + "/issues" })
					await enterDashboardKey(browser, TEST_API_KEY)
					await connectionControls(browser).click("Sign in")
					await until(
						() => evaluate<boolean>('Boolean(document.querySelector("a[aria-label^=Failed]"))'),
						"failure link",
					)
					await evaluate<void>('document.querySelector("a[aria-label^=Failed]").click()')
					await until(
						() =>
							evaluate<boolean>(
								'location.pathname === "/runs" && document.body.innerText.includes("v2")',
							),
						"filtered Runs",
					)
					await until(async () => queries.length >= 2, "row and group requests")
					const grouped = queries.find((q) => q.has("group_by"))
					const rows = queries.find((q) => !q.has("group_by"))
					expect(Object.fromEntries(grouped ?? [])).toEqual({
						agent_id: "agnt_support",
						agent_version: "2",
						status: "failed",
						from: expect.any(String) as unknown,
						group_by: "error_type",
						limit: "1",
					})
					const now = await evaluate<number>("Date.now()")
					const covered = now - Date.parse(grouped?.get("from") ?? "")
					expect(Math.round(covered / 86_400_000)).toBe(30)
					expect(Object.fromEntries(rows ?? [])).toMatchObject({
						agent_id: "agnt_support",
						agent_version: "2",
						status: "failed",
						error_type: "overload",
					})
					expect(rows?.has("from")).toBe(false)
					await evaluate<void>("history.back()")
					await until(
						() => evaluate<boolean>('location.pathname === "/issues"'),
						"return to Issues",
					)
				}),
		)
	},
)

it.skipIf(!required && !chrome)(
	"keeps the focus on Load more while it is disabled, and near it once it is gone",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const at = "2026-12-19T10:00:00.000Z"
		await withDashboard(
			async (input) => {
				const url = new URL(typeof input === "object" && "url" in input ? input.url : input)
				if (url.pathname !== "/v1/runs") {
					return Response.json({ data: [], next_page: null })
				}
				if (url.searchParams.has("group_by")) {
					return Response.json({ data: [], groups: [], next_page: null })
				}
				const page = Number(url.searchParams.get("page") ?? "1")
				if (page > 1) {
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 300)
					})
				}
				return Response.json({
					data: [
						{
							type: "run",
							id: `srun_${page}`,
							session_id: "sesn_alpha",
							agent_id: "agnt_support",
							agent_version: 2,
							turn: page,
							status: "completed",
							stop_reason: "end_turn",
							error_type: null,
							actor: null,
							cost_micro_usd: 1500,
							input_tokens: 10,
							output_tokens: 5,
							tool_calls: 0,
							started_at: at,
							finished_at: at,
							first_token_ms: 420,
							first_tool_ms: null,
						},
					],
					next_page: page < 3 ? String(page + 1) : null,
				})
			},
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { send, evaluate } = browser
					await send("Page.navigate", { url: origin + "/runs" })
					await enterDashboardKey(browser, TEST_API_KEY)
					await connectionControls(browser).click("Sign in")
					const more =
						'[...document.querySelectorAll("main button")].find((b) => b.textContent.trim() === "Load more")'
					const shows = (turn: number) =>
						until(
							() => evaluate<boolean>(`document.body.innerText.includes("turn ${turn}")`),
							`turn ${turn}`,
						)
					await shows(1)
					await evaluate<void>(`${more}.focus()`)
					await evaluate<void>(`${more}.click()`)
					await until(
						() => evaluate<boolean>("document.activeElement === document.body"),
						"the disabled button to drop the focus",
					)
					await shows(2)
					await until(
						() => evaluate<boolean>(`document.activeElement === ${more}`),
						"the focus back on Load more",
					)
					await evaluate<void>(`${more}.click()`)
					await shows(3)
					await until(
						() =>
							evaluate<boolean>(
								`${more} === undefined && document.querySelector('[aria-labelledby="run-list"]').contains(document.activeElement)`,
							),
						"the focus in the list",
					)
				}),
		)
	},
)
