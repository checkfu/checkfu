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
import { enterDashboardKey, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"resumes a failed workflow from the Dashboard and shows its original run",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		let calls = 0
		const network = (async () =>
			++calls === 1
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
						try {
							const automation = await checkfu.automations.create({
								name: "Check publishing status",
								start: "check",
								nodes: {
									check: {
										type: "http",
										method: "GET",
										url: "https://publish.example.com/status",
										then: { out: "done", error: null },
									},
									done: { type: "end", result: "Publication ready" },
								},
							})
							const first = await checkfu.automations.run(automation.id)
							await expect
								.poll(() => checkfu.automationRuns.retrieve(first.id), { timeout: 15_000 })
								.toMatchObject({
									status: "failed",
									recoverable_step: { node: "check", position: 1 },
								})
							await checkfu.automations.update(automation.id, {
								revision: automation.revision,
								start: "new",
								nodes: { new: { type: "end", result: "New workflow" } },
							})
							await withDashboard(
								apiFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const page = connectionControls(browser)
										await browser.send("Page.navigate", {
											url: `${origin}/automations/${automation.id}/runs/${first.run}`,
										})
										await enterDashboardKey(browser, WORKFLOW_API_KEY)
										await page.click("Sign in")
										await page.click("Resume from check")
										await page.text("Publication ready")
										await page.text("Recovered from")
										await page.click(`Run ${first.run}`, "a")
										await page.text("The server returned HTTP 503.")
										expect(
											await browser.evaluate<boolean>(
												`[...document.querySelectorAll('button')].every(button => !button.textContent.includes('Resume from check'))`,
											),
										).toBe(true)
									}),
								WORKFLOW_API_KEY,
							)
							expect(calls).toBe(2)
						} finally {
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
