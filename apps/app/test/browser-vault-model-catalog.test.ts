import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { ProviderCredentialRegistry } from "../../api/src/Connection/ProviderCredentialRegistry.ts"
import { makeProviderCredentialTestStore } from "../../api/test/helpers/ProviderCredentialTestStore.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"refreshes Session model suggestions after adding and revoking a provider key in Vaults",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const store = makeProviderCredentialTestStore()
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const { apiFetch } = yield* makeTestServer
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const credential = "Library model key"
						const model = "openrouter/anthropic/claude-sonnet-5.5"
						const readModels = async () =>
							(await owner.models.list({ harness: "pi" })).data.map(({ id }) => id)
						yield* Effect.promise(async () => {
							expect(await readModels()).not.toContain(model)
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate } = browser
									const { click, choose, fill, text } = connectionControls(browser)
									const catalogHasModel = () =>
										evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button =>
											button.textContent.trim() === ${JSON.stringify(model)})`)
									await send("Page.navigate", { url: `${origin}/sessions/new` })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Browse models")
									await text("gpt-6.2-sol")
									expect(await catalogHasModel()).toBe(false)
									const document = await evaluate<number>("performance.timeOrigin")
									const returnToCatalog = async () => {
										await evaluate("history.back()")
										await click("Browse models")
										expect(await evaluate("[location.pathname, performance.timeOrigin]")).toEqual([
											"/sessions/new",
											document,
										])
									}
									await click("Vaults", "a")
									await choose("provider-credential-provider", "openrouter")
									await fill("#provider-credential-name", credential)
									await fill("#provider-credential-key", "fixture-library-model-key")
									await click("Add credential")
									await text(`${credential} · OpenRouter`)
									expect(await readModels()).toContain(model)
									await returnToCatalog()
									await until(catalogHasModel, "the new provider's model in the open catalog", 8000)

									await click("Vaults", "a")
									await click(`Revoke ${credential} · OpenRouter`)
									await click("Revoke credential")
									await text("No model credentials yet.")
									expect(await readModels()).not.toContain(model)
									await returnToCatalog()
									await text("gpt-6.2-sol")
									await until(
										async () => !(await catalogHasModel()),
										"the revoked provider's model removed from the catalog",
										8000,
									)
								}),
							)
						})
					}).pipe(Effect.provideService(ProviderCredentialRegistry, store.registry)),
				),
			)
		} finally {
			store.close()
		}
	},
)
