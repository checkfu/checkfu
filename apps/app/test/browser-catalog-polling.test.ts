import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"configures a catalog poll using a workspace Vault and the vendor's setup fields",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const agent = await owner.agents.create({ name: "Issue reviewer", model: "fixture" })
					const environment = await owner.environments.create({ name: "Review desk" })
					const vault = await owner.vaults.create({ display_name: "Repository credentials" })
					const createCredential = (display_name: string, target: string) =>
						owner.vaults.credentials.create(vault.id, {
							display_name,
							auth: {
								type: "static_secret",
								scope: { match: "prefix", targets: [target] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: Redacted.make("repository-browser-fixture"),
							},
						})
					const eligible = await createCredential(
						"Issue reader",
						"https://api.github.com/repos/fixture/sample/",
					)
					const unrelated = await createCredential(
						"Other repository",
						"https://api.github.com/repos/fixture/other/",
					)
					const automation = await owner.automations.create({
						name: "Review updates",
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [
							{ type: "user.message", content: [{ type: "text", text: "Review the change." }] },
						],
					})
					await withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const page = connectionControls(browser)
							await browser.send("Page.navigate", { url: origin + "/automations/" + automation.id })
							await enterDashboardKey(browser, TEST_API_KEY)
							await page.click("Sign in")
							await page.click("Edit triggers")
							await page.choose("poll-source", "github")
							await page.choose("poll-recipe", "updated_issues")
							await page.fill("#poll-input-owner", "fixture")
							await page.fill("#poll-input-repo", "sample")
							await page.fill("#poll-interval", "86400")
							await page.choose("poll-vault", vault.id)
							await page.choose("poll-credential", eligible.id)
							expect(
								await browser.evaluate(`[...document.querySelector('#poll-credential').options].some(
								option => option.value === ${JSON.stringify(unrelated.id)})`),
							).toBe(false)
							await page.click("Save triggers")
							await page.text("Every 86400 seconds")
							const polling = await until(
								async () => (await owner.automations.retrieve(automation.id)).polling,
								"reading the saved catalog poll",
							)
							expect(polling).toEqual({
								kind: "catalog",
								source: "github",
								poll: "updated_issues",
								every_seconds: 86_400,
								inputs: { owner: "fixture", repo: "sample" },
								credential: { vault_id: vault.id, credential_id: eligible.id },
							})
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
