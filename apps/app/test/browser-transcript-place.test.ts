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

it.skipIf(!required && !chrome)(
	"keeps the message being read in place when earlier messages load",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const model = "place-fixture"
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === model),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						apiKey: TEST_API_KEY,
						baseURL: "https://api.test",
						fetch: apiFetch,
					})
					const agent = await owner.agents.create({ name: "Reading list helper", model })
					const environment = await owner.environments.create({ name: "Reading list" })
					const session = await owner.sessions.create({
						agent: agent.id,
						environment_id: environment.id,
					})
					for (let turn = 1; turn <= 4; turn++) {
						const text = `Chapter ${turn}\n` + "A line of the chapter.\n".repeat(30)
						await owner.sessions.events.send(session.id, {
							events: [{ type: "user.message", content: [{ type: "text", text }] }],
						})
						await until(async () => {
							const current = await owner.sessions.retrieve(session.id)
							return current.status === "idle" && current.turn === turn
						}, `turn ${turn}`)
					}
					const { data } = await owner.sessions.events.list(session.id, { limit: 100 })
					await owner.close()
					const lastTurn = Math.max(
						...data.filter(({ type }) => type === "user.message").map(({ seq }) => seq),
					)
					const limit = data.filter(({ seq }) => seq >= lastTurn).length
					const dashboardFetch: typeof fetch = (input, init) => {
						const request = new Request(input, init)
						const url = new URL(request.url)
						if (url.pathname === `/v1/sessions/${session.id}/events` && request.method === "GET") {
							url.searchParams.set("limit", String(limit))
						}
						return apiFetch(new Request(url, request))
					}
					await withDashboard(dashboardFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							await send("Page.navigate", { url: origin + `/sessions/${session.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate<void>("document.querySelector('button[type=\"submit\"]').click()")
							const button = `[...document.querySelectorAll('main button')].find(b => b.textContent === 'Load earlier messages' && !b.disabled)`
							const row = (turn: number) =>
								`[...document.querySelectorAll('[aria-label="Session transcript"] > li')].find(li => li.textContent.includes('Chapter ${turn}'))`
							const top = (turn: number) =>
								evaluate<number>(`Math.round(${row(turn)}.getBoundingClientRect().top)`)
							for (const { turn, scroll } of [
								{ turn: 4, scroll: 0 },
								{ turn: 3, scroll: 120 },
							]) {
								await until(
									() => evaluate<boolean>(`Boolean(${button} && ${row(turn)})`),
									`turn ${turn} with earlier messages left`,
								)
								await evaluate<void>(`(async () => {
									const earlier = ${button}
									scrollTo(0, ${scroll})
									if (${scroll} > 0) scrollBy(0, earlier.getBoundingClientRect().top - ${scroll})
									earlier.focus({ preventScroll: true })
									await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
								})()`)
								const before = await top(turn)
								await evaluate<void>(`${button}.click()`)
								await until(
									() => evaluate<boolean>(`Boolean(${row(turn - 1)})`),
									`turn ${turn - 1}`,
								)
								await evaluate<void>(
									"new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))",
								)
								expect(await top(turn)).toBe(before)
							}
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
