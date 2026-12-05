import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { expect, it } from "vitest"
import type { McpPreview, McpPreviewRequest } from "../../api/src/Connection/McpPreview.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"renews tool preview sign-in without losing the Agent draft or contacting the account on focus",
	{ timeout: 90_000, tags: ["acceptance", "browser-connection-preview-reauth"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							baseUrl: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const server = "https://mcp.example.com/mcp"
							const vault = await owner.waitForPending(
								await owner.vaults.create({ display_name: "Reading account" }),
							)
							const credential = await owner.waitForPending(
								await owner.vaults.credentials.create(vault.id, {
									display_name: "Shelf lookup",
									auth: {
										type: "static_secret",
										scope: { match: "exact", targets: [server] },
										send: { type: "header", name: "Authorization", value: "Bearer {token}" },
										token: Redacted.make("fixture-shelf-credential"),
									},
								}),
							)
							const agent = await owner.waitForPending(
								await owner.agents.create({
									name: "Reading assistant",
									model: "gpt-4o-mini",
									mcp_servers: [{ type: "url", name: "reading", url: server }],
								}),
							)
							const requests: Array<McpPreviewRequest> = []
							const previewMcpTools = async (input: McpPreviewRequest): Promise<McpPreview> => {
								requests.push(input)
								return input.tool_name === undefined
									? {
											status: "listed",
											tools: [{ name: "lookup_book", description: "Read a shelf entry." }],
										}
									: {
											status: "schema",
											name: "lookup_book",
											input_schema: { type: "object", properties: { title: { type: "string" } } },
										}
							}
							await withDashboard(
								apiFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const page = connectionControls(browser)
										const { evaluate, send } = browser
										const name = "Updated reading assistant"
										const selection = {
											vault_id: vault.id,
											credential_id: credential.id,
											server_url: server,
										}
										const schema = { ...selection, tool_name: "lookup_book" }
										await send("Page.navigate", { url: origin + "/agents/" + agent.id })
										await enterDashboardKey(browser, TEST_API_KEY)
										await page.click("Sign in")
										await page.click("Edit")
										await page.fill("#agent-name", name)
										await page.choose("-access", "selected")
										await page.click("Preview connected tools")
										await page.choose("-preview-vault", vault.id)
										await page.choose("-preview-credential", credential.id)
										await page.click("List tools")
										await page.text("lookup_book")
										expect(requests).toEqual([selection])
										const documentStart = await evaluate<number>("performance.timeOrigin")
										expect(
											await evaluate<number>(
												'fetch("/auth/sign-out", { method: "POST" }).then(response => response.status)',
											),
										).toBe(204)
										await page.click("Inspect lookup_book")
										await page.text("Sign in to Checkfu, then retry here.")
										expect(requests).toEqual([selection])

										const signIn = await page.link("Sign in (new tab)")
										expect(new URL(signIn)).toMatchObject({ origin, pathname: "/sign-in" })
										await page.click("Sign in (new tab)", "a")
										const login = await browser.waitForTab(signIn)
										await enterDashboardKey(login, TEST_API_KEY)
										await connectionControls(login).click("Sign in")
										await until(
											() => login.evaluate<boolean>('location.pathname === "/sessions"'),
											"dashboard sign-in in the second tab",
										)
										await send("Page.bringToFront")
										expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
										expect(
											await evaluate<string>('document.querySelector("#agent-name")?.value'),
										).toBe(name)
										expect(requests).toEqual([selection])
										await page.click("Retry schema")
										await page.text("Input schema")
										await page.text('"title"')
										expect(requests).toEqual([selection, schema])
										await page.click("Refresh tools")
										await until(() => requests.length === 3, "the explicitly refreshed catalog")
										await page.text("lookup_book")
										expect(requests).toEqual([selection, schema, selection])

										await page.click("Save new version")
										const saved = await until(async () => {
											const latest = await owner.agents.retrieve(agent.id)
											return latest.version === 2 ? latest : undefined
										}, "the saved Agent version")
										expect(saved.name).toBe(name)
									}),
								TEST_API_KEY,
								undefined,
								undefined,
								{ previewMcpTools },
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
