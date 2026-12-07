import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"creates an idle Session workflow from the recipe gallery",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const sdk = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate } = browser
									const { click, text } = connectionControls(browser)
									await send("Page.navigate", { url: `${origin}/automations/new` })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Start with a recipe", "a")
									await text("Workflow recipes")
									await text("No model calls")
									await click("Choose Follow up on an idle Session")
									await click("Use recipe")
									await click("Create automation")
									await click("Edit workflow")
									await text("No model calls")
									const path = await evaluate<string>("location.pathname")
									const id = path.split("/").at(-1) ?? ""
									expect(await sdk.automations.retrieve(id)).toMatchObject({
										name: "Follow up on an idle Session",
										agent: null,
										environment_id: null,
										platform_triggers: [
											{ event: "session.status_idled", dedupe: "{{trigger.body.resource.id}}" },
										],
										nodes: {
											read: { type: "code" },
											follow_up: { type: "message", session_id: "{{nodes.read.output.session}}" },
										},
									})
								}),
							)
						} finally {
							await sdk.close()
						}
					})
				}),
			),
		)
	},
)
