import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"saves the commit author typed in the Agent editor as the agent's git identity",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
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
							await withDashboard(
								apiFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { evaluate, send } = browser
										const page = connectionControls(browser)
										await send("Page.navigate", { url: origin + "/agents/new" })
										await enterDashboardKey(browser, TEST_API_KEY)
										await page.click("Sign in")
										await page.text("New agent")
										await page.text("Leave both empty to commit as Checkfu.")
										await page.fill("#agent-name", "Release helper")
										await page.fill("#agent-model", "gpt-4o-mini")
										await page.fill("#agent-git-name", "Release Bot")
										await page.fill("#agent-git-email", "release-bot@example.com")
										await page.click("Create agent")
										await until(
											() => evaluate<boolean>(`/^\\/agents\\/agent_/.test(location.pathname)`),
											"the saved Agent",
										)
										const [saved] = (await owner.agents.list()).data
										assert.ok(saved)
										expect(saved.git_identity).toEqual({
											name: "Release Bot",
											email: "release-bot@example.com",
										})
									}),
								TEST_API_KEY,
							)
						} finally {
							await owner.close()
						}
					})
				}),
			),
		)
	},
)
