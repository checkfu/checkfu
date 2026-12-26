import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const model = "filtered-lists-fixture"

interface FilteredPage {
	readonly name: string
	readonly path: string
	/** What only the unfiltered answer shows. */
	readonly before: string
	/** What only the filtered answer shows. */
	readonly after: string
	readonly loading: string
	readonly filtered: (url: URL) => boolean
	/** The search text, or the control that sets the filter. */
	readonly filter: { readonly search: string } | { readonly click: string }
}

const busyTable = "main table[aria-busy=true]"

const pages: ReadonlyArray<FilteredPage> = [
	{
		name: "Sessions",
		path: "/sessions",
		before: "Field notes",
		after: "River maps",
		loading: busyTable,
		filtered: ({ pathname, searchParams }) =>
			pathname === "/v1/sessions" && searchParams.has("title"),
		filter: { search: "river" },
	},
	{
		name: "Agents",
		path: "/agents",
		before: "Note keeper",
		after: "River guide",
		loading: busyTable,
		filtered: ({ pathname, searchParams }) => pathname === "/v1/agents" && searchParams.has("name"),
		filter: { search: "river" },
	},
	{
		name: "API keys",
		path: "/api-keys?include_archived=true",
		before: "Retired laptop",
		after: "Reading room",
		loading: busyTable,
		filtered: ({ pathname, searchParams }) =>
			pathname === "/v1/api_keys" && searchParams.get("include_archived") !== "true",
		filter: { click: "main input[type=checkbox]" },
	},
	{
		name: "Usage",
		path: "/usage",
		before: "Model cost",
		after: "Model cost",
		loading: "main p[role=status]",
		// The totals are answered and only the days are held: neither may show before the other.
		filtered: ({ pathname }) => pathname === "/v1/usage/series",
		filter: { click: "main [aria-label=Window] button[aria-pressed=false]" },
	},
]

type Answer = "forward" | "hold" | "fail"

const withLists = (
	run: (tab: {
		readonly browser: Parameters<Parameters<typeof withChrome>[1]>[0]
		readonly open: (page: FilteredPage) => Promise<void>
		readonly setFilter: (page: FilteredPage) => Promise<void>
		readonly shows: (text: string) => Promise<boolean>
		readonly answer: (page: FilteredPage, how: Answer) => void
		readonly asked: () => number
	}) => Promise<void>,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			assert.ok(chrome)
			const { apiFetch } = yield* makeTestServer.pipe(
				Effect.provideService(IsSupportedAgentModel, (id) => id === model),
			)
			yield* Effect.promise(async () => {
				const owner = new Checkfu({
					dangerouslyAllowBrowser: true,
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				await owner.agents.create({ name: "Note keeper", model })
				const agent = await owner.agents.create({ name: "River guide", model })
				const environment = await owner.environments.create({ name: "Reading room" })
				for (const title of ["Field notes", "River maps"]) {
					await owner.sessions.create({ agent: agent.id, environment_id: environment.id, title })
				}
				await owner.apiKeys.create({ name: "Reading room" })
				await owner.apiKeys.archive((await owner.apiKeys.create({ name: "Retired laptop" })).id)

				let asked = 0
				let how: Answer = "forward"
				let filtered: FilteredPage["filtered"] = () => false
				let held = Promise.withResolvers<void>()
				const forward: typeof fetch = async (input, init) => {
					const request = new Request(input, init)
					if (request.method === "GET" && filtered(new URL(request.url))) {
						asked++
						if (how === "fail") {
							return Response.json(
								{ error: { type: "upstream_error", message: "The list was lost." } },
								{ status: 503 },
							)
						}
						if (how === "hold") {
							await held.promise
						}
					}
					return apiFetch(request)
				}
				await withDashboard(forward, (origin) =>
					withChrome(chrome, async (browser) => {
						const { evaluate, send } = browser
						const shows = (text: string) =>
							evaluate<boolean>(
								`document.querySelector("main")?.innerText.includes(${JSON.stringify(text)}) === true`,
							)
						const key = (type: "keyDown" | "keyUp", name: string, text?: string) =>
							send("Input.dispatchKeyEvent", {
								type,
								key: name,
								...(name === "Enter" ? { code: "Enter", windowsVirtualKeyCode: 13 } : {}),
								...(text === undefined ? {} : { text }),
							})
						await send("Page.navigate", { url: origin + "/sessions" })
						await enterDashboardKey(browser, TEST_API_KEY)
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const button = document.querySelector('main button[type="submit"]')
									if (!button || button.disabled) return false
									button.click()
									return true
								})()`),
							"the sign-in button",
						)
						await until(() => shows("Field notes"), "the first Sessions list")
						await run({
							browser,
							shows,
							asked: () => asked,
							answer: (page, next) => {
								held.resolve()
								held = Promise.withResolvers()
								asked = 0
								how = next
								filtered = page.filtered
							},
							open: async (page) => {
								await send("Page.navigate", { url: origin + page.path })
								await until(() => shows(page.before), `${page.name} without the filter`)
							},
							setFilter: async ({ before, filter }) => {
								if ("click" in filter) {
									await evaluate(`document.querySelector(${JSON.stringify(filter.click)}).click()`)
									return
								}
								await evaluate("document.querySelector('main form[role=search] input').focus()")
								for (const letter of filter.search) {
									await key("keyDown", letter, letter)
									await key("keyUp", letter)
								}
								// Typing alone asks nothing and leaves the list as it is.
								expect(await shows(before)).toBe(true)
								expect(asked).toBe(0)
								await key("keyDown", "Enter", "\r")
								await key("keyUp", "Enter")
							},
						})
					}),
				)
			})
		}).pipe(Effect.scoped),
	)

it.skipIf(!required && !chrome).each(pages)(
	"$name shows that it loads, and no old rows, until the filtered answer is in",
	{ timeout: 60_000, tags: ["acceptance"] },
	async (page) => {
		await withLists(async ({ browser: { evaluate }, answer, asked, open, setFilter, shows }) => {
			await open(page)
			answer(page, "hold")
			await setFilter(page)
			await until(() => asked() > 0, "the filtered request")
			await evaluate(
				"new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
			)
			expect({
				old: await shows(page.before),
				loading: await evaluate<boolean>(
					`document.querySelector(${JSON.stringify(page.loading)}) !== null`,
				),
			}).toEqual({ old: false, loading: true })
			if ("search" in page.filter) {
				expect(
					await evaluate<boolean>(
						"document.activeElement === document.querySelector('main form[role=search] input')",
					),
				).toBe(true)
				expect(await evaluate<string>("document.activeElement.value")).toBe(page.filter.search)
			}
			answer(page, "forward")
			await until(() => shows(page.after), "the filtered answer")
			expect(
				await evaluate<boolean>(`document.querySelector(${JSON.stringify(page.loading)}) === null`),
			).toBe(true)
			if (page.before !== page.after) {
				expect(await shows(page.before)).toBe(false)
			}
		})
	},
)

it.skipIf(!required && !chrome)(
	"leaves no old rows under the error when the filtered answer fails",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		await withLists(async ({ browser: { evaluate }, answer, open, setFilter, shows }) => {
			for (const page of pages) {
				answer(page, "forward")
				await open(page)
				answer(page, "fail")
				await setFilter(page)
				await until(
					() => evaluate<boolean>("document.querySelector('main [role=alert]') !== null"),
					`the ${page.name} error`,
				)
				expect([page.name, await shows(page.before)]).toEqual([page.name, false])
			}
		})
	},
)
