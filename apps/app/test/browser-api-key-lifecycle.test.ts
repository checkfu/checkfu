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
	"copies a one-time API key and retires the previous key without interrupting its replacement",
	{ tags: ["acceptance"], timeout: 75_000 },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const baseURL = "https://api.test"
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL,
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const authorizedAt = async (key: string, path: string) => {
							const response = await apiFetch(new URL(path, baseURL), {
								headers: { authorization: `Bearer ${key}` },
							})
							await response.body?.cancel()
							return response.status
						}
						try {
							const previous = await owner.apiKeys.create({ name: "Reading room sync" })
							assert.ok(previous.secret)
							const oldSecret = previous.secret
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const { click, fill, text } = connectionControls(browser)
									await send("Browser.grantPermissions", {
										origin,
										permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
									})
									await send("Page.navigate", { url: origin + "/api-keys" })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await text("Reading room sync")
									await click("Create API key")
									const fieldFocused = () =>
										evaluate<boolean>(`document.activeElement?.id === "api-key-name"`)
									const createFocused = () =>
										evaluate<boolean>(
											`document.activeElement?.textContent.trim() === "Create API key"`,
										)
									await until(fieldFocused, "focus on the key name")
									const escape = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }
									await send("Input.dispatchKeyEvent", { ...escape, type: "keyDown" })
									await send("Input.dispatchKeyEvent", { ...escape, type: "keyUp" })
									await until(createFocused, "focus restored after canceling key creation")
									expect((await owner.apiKeys.list()).data.map(({ id }) => id)).toEqual([
										previous.id,
									])
									await click("Create API key")
									const name = "Reading room sync replacement"
									await fill("#api-key-name", name)
									await click("Create key")
									const replacement = await until(
										() =>
											evaluate<string | undefined>(
												`document.querySelector('[aria-label="API key created"] code')?.textContent`,
											),
										"the one-time replacement key",
									)
									await until(
										() =>
											evaluate<boolean>(`document.activeElement?.id === "api-key-receipt-title"`),
										"focus on the one-time receipt",
									)
									expect(/^cfk_[A-Za-z0-9_-]{43}$/u.test(replacement)).toBe(true)
									await click("Copy API key")
									await until(
										() =>
											evaluate<boolean>(
												`navigator.clipboard.readText().then(value => value === ${JSON.stringify(replacement)})`,
											),
										"the exact replacement key in Chrome's clipboard",
									)
									expect(await authorizedAt(replacement, "/v1/agents")).toBe(200)
									expect(await authorizedAt(replacement, "/v1/api_keys")).toBe(403)
									expect(await authorizedAt(oldSecret, "/v1/agents")).toBe(200)
									await click("Done")
									await until(createFocused, "focus restored after closing the receipt")
									expect(
										await evaluate<boolean>(
											`!document.body.textContent.includes(${JSON.stringify(replacement)})`,
										),
									).toBe(true)
									await click("Archive Reading room sync")
									await text("Anything using this key stops working immediately.")
									await click("Cancel")
									await until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.getAttribute("aria-label") === "Archive Reading room sync"`,
											),
										"focus restored to the key after canceling archive",
									)
									expect(await authorizedAt(oldSecret, "/v1/agents")).toBe(200)
									await click("Archive Reading room sync")
									await click("Archive key")
									await until(
										async () => (await owner.apiKeys.retrieve(previous.id)).status === "archived",
										"the old key's archived receipt",
									)
									expect(await authorizedAt(oldSecret, "/v1/agents")).toBe(401)
									expect(await authorizedAt(replacement, "/v1/agents")).toBe(200)
									await send("Page.reload")
									await text(name)
									expect(
										await evaluate<boolean>(
											`!document.body.innerText.includes(${JSON.stringify(replacement)})`,
										),
									).toBe(true)
									expect((await owner.apiKeys.list()).data.map(({ name }) => name)).toEqual([name])
								}),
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
