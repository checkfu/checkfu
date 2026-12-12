import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"starts a model-free Automation from a catalog poll and binds a matching Vault credential",
	{ timeout: 90_000, tags: ["acceptance"] },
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
					await withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const page = connectionControls(browser)
							await browser.send("Page.navigate", { url: origin + "/automations/new" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await page.click("Sign in")
							await page.click("Choose an app trigger", "a")
							await until(
								() =>
									browser.evaluate<boolean>(`(() => {
										const link = document.querySelector('a[aria-label="Set up GitHub polling"]');
										if (!link) return false;
										link.click();
										return true;
									})()`),
								"the GitHub polling setup action",
							)
							await page.fill("#automation-name", "Review updates")
							await page.click("Create automation")
							await until(
								() =>
									browser.evaluate<boolean>(
										`document.querySelector('#poll-source')?.value === 'github'`,
									),
								"opening the GitHub poll setup",
							)
							const automation = await until(
								async () =>
									(await owner.automations.list()).data.find(
										({ name }) => name === "Review updates",
									),
								"the new model-free Automation",
							)
							expect(automation).toMatchObject({ agent: null, run_count: 0 })
							expect(automation.polling).toBeUndefined()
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
