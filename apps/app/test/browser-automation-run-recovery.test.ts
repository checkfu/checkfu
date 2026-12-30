import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { expect, it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import {
	makePiDurableTestLayer,
	TEST_API_KEY as WORKFLOW_API_KEY,
	TEST_RUNTIME,
} from "../../api/test/helpers/ApiHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome).each([
	{ scope: "in the workflow", inline: false },
	{ scope: "in an inline branch", inline: true },
])(
	"resumes a failed step $scope from the Dashboard and shows its original run",
	{ timeout: 120_000, tags: ["acceptance"] },
	async ({ inline }) => {
		assert.ok(chrome)
		let calls = 0
		const network = (async () =>
			++calls <= 2
				? new Response(null, { status: 503 })
				: Response.json({ ready: true })) as typeof fetch
		const { layer, closeAll } = makePiDurableTestLayer(
			async () => {
				throw new Error("The workflow called a model.")
			},
			{ automationHttpNetwork: network },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: app } = yield* makeApiHandler
					const runEffect = Effect.runPromiseWith(yield* Effect.context<never>())
					const apiFetch: typeof fetch = (input, init) =>
						runEffect(
							app.pipe(
								Effect.provideService(
									HttpServerRequest.HttpServerRequest,
									HttpServerRequest.fromWeb(new Request(input, init)),
								),
								Effect.provideService(RuntimeContext, TEST_RUNTIME),
								Effect.map(HttpServerResponse.toWeb),
							),
						)
					yield* Effect.promise(async () => {
						const checkfu = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: WORKFLOW_API_KEY,
							fetch: apiFetch,
						})
						const releaseSource = Promise.withResolvers<void>()
						try {
							const automation = await checkfu.automations.create({
								name: "Check publishing status",
								run_budget_micro_usd: 250_000,
								start: inline ? "checks" : "check",
								nodes: {
									check: {
										type: "http",
										method: "GET",
										url: "https://publish.example.com/status",
										then: { out: "verified", error: null },
									},
									verified: { type: "end", result: "Publication ready" },
									...(inline
										? {
												checks: {
													type: "parallel",
													branches: {
														publication: { type: "inline", start: "check" },
														inventory: { type: "inline", start: "available" },
													},
													then: { out: "done", error: null },
												},
												available: { type: "end", result: "Available" },
												done: { type: "end", result: "{{nodes.checks.output.publication.result}}" },
											}
										: {}),
								},
							})
							const failedRun = async () => {
								const source = await checkfu.automations.run(automation.id)
								await expect
									.poll(() => checkfu.automationRuns.retrieve(source.id), { timeout: 15_000 })
									.toMatchObject({
										status: "failed",
										recoverable_step: inline
											? { node: "checks", position: 1, branch: { node: "check", position: 1 } }
											: { node: "check", position: 1 },
									})
								return source
							}
							const first = await failedRun()
							const second = await failedRun()
							await checkfu.automations.update(automation.id, {
								revision: automation.revision,
								start: "new",
								nodes: { new: { type: "end", result: "New workflow" } },
							})
							const sourcePath = `/automations/${automation.id}/runs/${first.run}`
							let replay: Request | undefined
							let sourceRequested = false
							let recoveryAccepted = false
							const dashboardFetch: typeof fetch = async (input, init) => {
								const request = new Request(input, init)
								const { pathname } = new URL(request.url)
								if (
									recoveryAccepted &&
									request.method === "GET" &&
									pathname === `/v1${sourcePath}`
								) {
									sourceRequested = true
									await releaseSource.promise
								}
								if (
									request.method === "POST" &&
									pathname === `/v1/automation_runs/${second.id}/recover`
								) {
									replay = request.clone()
								}
								const response = await apiFetch(request)
								if (
									request.method === "POST" &&
									pathname === `/v1/automation_runs/${first.id}/recover` &&
									response.ok
								) {
									recoveryAccepted = true
								}
								return response
							}
							await withDashboard(
								dashboardFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const page = connectionControls(browser)
										await browser.send("Page.navigate", {
											url: origin + sourcePath,
										})
										await enterDashboardKey(browser, WORKFLOW_API_KEY)
										await page.click("Sign in")
										await page.text("$0.00 of $0.25")
										await page.click("Resume from check")
										await page.text("Publication ready")
										await page.text("Resumed from")
										if (inline) {
											await page.text("branch step 1 (check)")
											await page.click("Branch outcomes", "summary")
											await page.text("inventory · out (reused)")
										}
										await page.click(`Run ${first.run}`, "a")
										await page.text(`Run #${first.run}`)
										await until(() => sourceRequested, "a fresh read of the original run")
										expect(
											await browser.evaluate<boolean>(
												`[...document.querySelectorAll('button')].some(button => !button.disabled && button.textContent.includes('Resume from check'))`,
											),
										).toBe(false)
										releaseSource.resolve()
										await page.text("The server returned HTTP 503.")
										await until(
											() =>
												browser.evaluate<boolean>(
													`[...document.querySelectorAll('button')].every(button => !button.textContent.includes('Resume from check'))`,
												),
											"the refreshed original run no longer offers recovery",
										)
										await browser.send("Page.navigate", {
											url: `${origin}/automations/${automation.id}/runs/${second.run}`,
										})
										await page.text(`Run #${second.run}`)
										await page.click("Resume from check")
										await page.text("Publication ready")
										await page.link(`Run ${second.run}`)
									}),
								WORKFLOW_API_KEY,
							)
							expect(
								(await checkfu.automationRuns.retrieve(first.id)).recoverable_step,
							).toBeUndefined()
							assert.ok(replay)
							const repeated = await apiFetch(replay)
							expect(repeated.status).toBe(201)
							const { data } = await checkfu.automations.runs.list(automation.id)
							expect(data).toHaveLength(4)
							const recovery = data.find((run) => run.recovered_from?.run_id === second.id)
							assert.ok(recovery)
							expect(await repeated.json()).toMatchObject({ id: recovery.id, run: recovery.run })
							expect(data.some((run) => run.recovered_from?.run_id === first.id)).toBe(true)
							expect(calls).toBe(4)
						} finally {
							releaseSource.resolve()
							await checkfu.close()
						}
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)
