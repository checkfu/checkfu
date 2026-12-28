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
	"finds named resources and returns to the filtered Agent catalog through versions and Sessions",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				const owner = new Checkfu({
					dangerouslyAllowBrowser: true,
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				const createEnvironment = async (name: string) => await owner.environments.create({ name })
				const archived = yield* Effect.promise(() => createEnvironment("Café %_! Archive"))
				yield* Effect.promise(async () => await owner.environments.archive(archived.id))
				const active = yield* Effect.promise(() => createEnvironment("Café %_! Review"))
				yield* Effect.forEach(
					Array.from({ length: 100 }, (_, index) => `Workspace ${index}`),
					(name) => Effect.promise(() => createEnvironment(name)),
					{ concurrency: 10, discard: true },
				)
				yield* Effect.promise(async () => {
					const agent = await owner.agents.create({
						name: "Field notes assistant",
						model: "gpt-4o-mini",
						system: "Draft a short field report.",
					})
					const fieldSession = await owner.sessions.create({
						agent: { type: "agent", id: agent.id, version: agent.version },
						environment_id: active.id,
						title: "Morning field notes",
					})
					await owner.agents.update(agent.id, {
						version: agent.version,
						system: "Draft an annotated field report.",
					})
					const newer = await owner.agents.create({
						name: "Field notes index",
						model: "gpt-4o-mini",
					})
					const forward: typeof fetch = (input, init) => {
						const request = new Request(input, init)
						const url = new URL(request.url)
						if (
							request.method === "GET" &&
							url.pathname === "/v1/agents" &&
							url.searchParams.has("name")
						) {
							url.searchParams.set("limit", "1")
							return apiFetch(new Request(url, request))
						}
						return apiFetch(request)
					}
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
					await withDashboard(forward, (origin) =>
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
							const resourceLink = (kind: string, id: string) =>
								`main a[href="/${kind}/${id}"], main a[href^="/${kind}/${id}?"]`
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

							const agentLink = (id: string) =>
								`main a[href="/agents/${id}"], main a[href^="/agents/${id}?"]`
							await send("Page.navigate", {
								url: origin + "/agents?include_archived=true&name=field+notes",
							})
							await until(() => visible(agentLink(newer.id)), "the newest matching Agent")
							await click('main nav[aria-label="Pages"] a', "Older Agents")
							await until(() => visible(agentLink(agent.id)), "the older matching Agent")
							const agentCatalog = new URL(await url())
							expect(agentCatalog.searchParams.get("include_archived")).toBe("true")
							expect(agentCatalog.searchParams.get("name")).toBe("field notes")
							expect(agentCatalog.searchParams.get("page")).toBeTruthy()

							await click(agentLink(agent.id), "Field notes assistant")
							const breadcrumb = 'main nav[aria-label="Breadcrumb"] a'
							const catalogLink = () =>
								until(
									() =>
										evaluate<string | undefined>(
											`document.querySelector(${JSON.stringify(breadcrumb)})?.href`,
										),
									"the Agents breadcrumb",
								)
							const destination = new URL(await catalogLink())
							expect(destination.pathname + destination.search).toBe(
								agentCatalog.pathname + agentCatalog.search,
							)
							await click("#agent-version-history-toggle", "Version history")
							await click(
								'section[aria-label="Agent version history"] a[href*="version=1"]',
								"Version 1",
							)
							await until(
								async () => new URL(await url()).searchParams.get("version") === "1",
								"the pinned Agent revision",
							)
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const compare = document.querySelector('#compare-agent-version')
									if (!compare || !Array.from(compare.options).some(option => option.value === '2')) return false
									compare.value = '2'
									compare.dispatchEvent(new Event('change', { bubbles: true }))
									return true
								})()`),
								"the current Agent version comparison",
							)
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const comparison = document.querySelector('table[aria-label="Agent version comparison"]')
									return comparison?.textContent.includes('Draft a short field report.') === true &&
										comparison.textContent.includes('Draft an annotated field report.')
								})()`),
								"the exact before and after instructions",
							)
							expect(new URL(await url()).searchParams.get("from")).toBe(
								agentCatalog.pathname + agentCatalog.search,
							)
							await click(
								'nav[aria-label="Agent sections"] a[href*="view=sessions"]',
								"Agent Sessions",
							)
							const titleInput = "#session-list-title"
							await until(
								() =>
									evaluate<boolean>(`(() => {
								const field = document.querySelector(${JSON.stringify(titleInput)})
								if (!field) return false
								field.focus()
								return true
							})()`),
								"the title search on the Agent Sessions tab",
							)
							await send("Input.insertText", { text: "Morning" })
							await click(
								'main form[aria-label="Sessions"] button[type="submit"]',
								"Search Sessions",
							)
							await until(
								async () => new URL(await url()).searchParams.get("title") === "Morning",
								"the Agent Session title filter",
							)
							const filtered = new URL(await url())
							const query = new URLSearchParams({ from: filtered.pathname + filtered.search })
							await click(
								`main a[href="/sessions/${fieldSession.id}?${query}"]`,
								"Morning field notes in the filtered Agent Sessions",
							)
							await until(
								async () => new URL(await url()).pathname === `/sessions/${fieldSession.id}`,
								"the exact pinned Session",
							)
							await click(breadcrumb, "Agent sessions breadcrumb")
							await until(async () => {
								const current = new URL(await url())
								return (
									current.pathname === `/agents/${agent.id}` &&
									current.searchParams.get("view") === "sessions" &&
									current.searchParams.get("version") === "1" &&
									current.searchParams.get("title") === "Morning"
								)
							}, "the original pinned Agent Sessions list and search")
							await click(breadcrumb, "Agents breadcrumb from Sessions")
							await until(async () => {
								const current = new URL(await url())
								return (
									current.pathname + current.search ===
										agentCatalog.pathname + agentCatalog.search &&
									(await evaluate<boolean>(
										`document.activeElement?.textContent.trim() === ${JSON.stringify(agent.name)}`,
									))
								)
							}, "the previous Agent catalog page and focused row")
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
