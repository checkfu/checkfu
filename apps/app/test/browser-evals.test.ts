import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { Checkfu } from "@checkfu/sdk"
import { AgentId, DEFAULT_WORKSPACE_ID, SessionId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import {
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	TEST_API_KEY,
	TEST_RUNTIME,
} from "../../api/test/helpers/ApiHarness.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const screenshot = process.env["CHECKFU_EVALS_SCREENSHOT"]

const doubling = (system: string, prompt: string): string => {
	const n = Number(/What is (\d+) plus \1\?/u.exec(prompt)?.[1] ?? "0")
	return system.includes("Add carefully.") || n % 2 === 0 ? `${n + n}` : `${n + n + 1}`
}

it.skipIf(!required && !chrome)(
	"shows in Chrome which of two agent versions did better on a twenty-case eval set, and what each cost",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const world = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(
				model,
				null,
				doubling(extractSystemText(context), extractLastUserText(context)),
				20,
				3,
			),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const api = yield* makeApiHandler
					const runWithApi = Effect.runPromiseWith(yield* Effect.context<never>())
					yield* Effect.promise(async () => {
						const apiFetch: typeof globalThis.fetch = (input, init) => {
							const request =
								typeof input === "object" && "method" in input ? input : new Request(input, init)
							const url = new URL(request.url)
							if (url.pathname.endsWith("/runs") && url.pathname.startsWith("/v1/eval_sets/")) {
								url.searchParams.set("limit", "2")
							}
							return runWithApi(
								api.fetch.pipe(
									Effect.provideService(
										HttpServerRequest.HttpServerRequest,
										HttpServerRequest.fromWeb(
											url.href === request.url ? request : new Request(url, request),
										),
									),
									Effect.provideService(RuntimeContext, TEST_RUNTIME),
									Effect.map(HttpServerResponse.toWeb),
								),
							)
						}
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const agent = await owner.agents.create({
							name: "Adder",
							model: "gpt-4o-mini",
							replies_only: true,
						})
						await owner.agents.update(agent.id, { version: 1, system: "Add carefully." })
						const environment = await owner.environments.create({ name: "Evals" })
						const set = await owner.evalSets.create({
							name: "Doubling",
							cases: Array.from({ length: 20 }, (_, i) => ({
								id: `sum-${i + 1}`,
								input: `What is ${i + 1} plus ${i + 1}?`,
								expected: `${2 * (i + 1)}`,
							})),
							graders: [{ type: "exact_match" }],
						})
						const settled = async (id: string) =>
							until(async () => {
								const run = await owner.evalRuns.retrieve(id)
								return run.status === "completed" ? run : undefined
							}, `eval run ${id} completes`)
						const first = await settled(
							(
								await owner.evalRuns.create({
									eval_set_id: set.id,
									agent_id: agent.id,
									agent_version: 1,
									environment_id: environment.id,
								})
							).id,
						)
						const second = await settled(
							(
								await owner.evalRuns.create({
									eval_set_id: set.id,
									agent_id: agent.id,
									environment_id: environment.id,
								})
							).id,
						)
						assert.equal(first.summary.passed, 10)
						assert.equal(second.summary.passed, 20)
						// The harness keeps no usage ledger of its own, so each case's model spend is recorded here.
						for (const [index, result] of [...first.results, ...second.results].entries()) {
							const sessionId = result.session_id
							assert.ok(sessionId)
							await runWithApi(
								Effect.flatMap(Clock.currentTimeMillis, (now) =>
									world.usageStore.service.record({
										id: `req_${index}`,
										workspace_id: DEFAULT_WORKSPACE_ID,
										session_id: SessionId.make(sessionId),
										agent_id: AgentId.make(agent.id),
										automation_id: null,
										automation_run_id: null,
										model: "gpt-4o-mini",
										input_tokens: 20,
										output_tokens: 3,
										total_tokens: 23,
										cost_micro_usd: index === 0 ? 0 : index < 20 ? 10_000 : 20_000,
										unpriced: index === 0,
										occurred_at_ms: now,
									}),
								),
							)
						}
						let running: string | undefined
						let runReads = 0
						const dashboardFetch: typeof globalThis.fetch = async (input, init) => {
							const request = new Request(input, init)
							const response = await apiFetch(request)
							if (
								running === undefined ||
								new URL(request.url).pathname !== `/v1/eval_runs/${running}`
							) {
								return response
							}
							runReads++
							const run = (await response.json()) as { readonly status: string }
							return Response.json(runReads < 3 ? { ...run, status: "running" } : run)
						}
						await withDashboard(
							dashboardFetch,
							(origin) =>
								withChrome(chrome, async ({ send, evaluate }) => {
									const breadcrumb = () =>
										evaluate<string>(
											`document.querySelector('nav[aria-label="Breadcrumb"]')?.textContent`,
										)
									const text = () => evaluate<string>("document.body?.innerText ?? ''")
									const contains = (wanted: string) =>
										until(async () => (await text()).includes(wanted), wanted)
									await send("Page.navigate", { url: origin + "/evals" })
									await enterDashboardKey({ evaluate, send }, TEST_API_KEY)
									await until(
										() =>
											evaluate<boolean>(
												`Array.from(document.querySelectorAll('button')).some(button => button.textContent.trim() === "Sign in" && (button.click(), true))`,
											),
										"Sign in",
									)
									await contains("Doubling")
									await openDashboardLink(evaluate, `/evals/${set.id}`)
									await contains("Adder v2")
									await contains("20 of 20")
									await contains("$0.40")
									await contains("$0.19 + 1 unpriced")
									await openDashboardLink(
										evaluate,
										`/evals/${set.id}/runs/${second.id}?with=${first.id}`,
									)
									await contains(
										"Adder v2 did better: it passed 20 of 20 cases, against 10. Adder v2 cost $0.40. Adder v1 cost $0.19 + 1 unpriced.",
									)
									await until(
										() =>
											evaluate<number>(
												`document.querySelectorAll('table[aria-label="Cases side by side"] tbody tr').length`,
											).then((rows) => (rows === 20 ? rows : undefined)),
										"twenty cases side by side",
									)
									assert.equal(await breadcrumb(), "Evals / Doubling")
									if (screenshot !== undefined) {
										const shot = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.String }))(
											await send("Page.captureScreenshot", {
												format: "png",
												captureBeyondViewport: true,
											}),
										)
										await writeFile(screenshot, Buffer.from(shot.data, "base64"))
									}
									await openDashboardLink(evaluate, `/evals/${set.id}`)
									await openDashboardLink(evaluate, `/evals/${set.id}/runs/${first.id}`)
									await contains("10 of 20")
									await contains("Failed")
									await contains("$0.19 + 1 unpriced")
									assert.ok(
										await evaluate<boolean>(
											`Array.from(document.querySelectorAll('table[aria-label="Cases"] td')).some(cell => cell.textContent.trim() === '1 unpriced')`,
										),
									)
									assert.equal(await breadcrumb(), "Evals / Doubling")
									const trial = await settled(
										(
											await owner.evalRuns.create({
												eval_set_id: set.id,
												agent_id: agent.id,
												agent_version: 1,
												system: "Add carefully.",
												environment_id: environment.id,
											})
										).id,
									)
									await send("Page.navigate", { url: origin + `/evals/${set.id}/runs/${trial.id}` })
									await until(
										() =>
											evaluate<boolean>(
												`Array.from(document.querySelectorAll('button')).some(button => button.textContent.trim() === "Load more runs" && (button.click(), true))`,
											),
										"Load more runs",
									)
									await openDashboardLink(
										evaluate,
										`/evals/${set.id}/runs/${trial.id}?with=${first.id}`,
									)
									await contains("Adder v1 with trial instructions did better")
									await contains("Adder v1 cost $0.19 + 1 unpriced")
									running = trial.id
									await send("Page.navigate", { url: origin + `/evals/${set.id}/runs/${trial.id}` })
									await contains("Running")
									await until(
										async () => (await text()).includes("Completed"),
										"the running eval to complete on its own",
										20_000,
									)
									assert.equal(runReads, 3)
									await new Promise<void>((resolve) => {
										setTimeout(resolve, 6000)
									})
									assert.equal(runReads, 3)
									running = undefined
									await send("Page.navigate", {
										url: origin + `/evals/${set.id}/runs/${trial.id}?with=${first.id}`,
									})
									await contains("Adder v1 with trial instructions did better")
									const headings = await evaluate<Array<string>>(
										`Array.from(document.querySelectorAll('table[aria-label="Cases side by side"] th'), cell => cell.textContent.trim())`,
									)
									assert.deepEqual(headings.slice(1, 3), [
										"Adder v1 with trial instructions",
										"Adder v1",
									])
								}),
							TEST_API_KEY,
						)
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)
