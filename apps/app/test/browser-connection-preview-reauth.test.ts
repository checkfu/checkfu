import assert from "node:assert/strict"
import { Checkfu, secret } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import type { McpPreview, McpPreviewRequest } from "../../api/src/Connection/McpPreview.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"recovers tool preview sign-in and opens the exact Vault account without discarding either editor",
	{ timeout: 90_000, tags: ["acceptance"] },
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
							const server = "https://mcp.example.com/mcp"
							const vault = await owner.vaults.create({ display_name: "Reading account" })
							const credential = await owner.vaults.credentials.create(vault.id, {
								display_name: "Shelf lookup",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [server] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: secret("fixture-shelf-credential"),
								},
							})
							const other = await owner.vaults.credentials.create(vault.id, {
								display_name: "Other shelf account",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [server + "/other"] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: secret("fixture-other-shelf-credential"),
								},
							})
							const credentialLists: Array<string> = []
							const fetchDashboard: typeof fetch = (input, init) => {
								const request = new Request(input, init)
								const url = new URL(request.url)
								if (
									request.method === "GET" &&
									url.pathname === `/v1/vaults/${vault.id}/credentials`
								) {
									credentialLists.push(url.href)
								}
								return apiFetch(request)
							}
							let reconnectRequired = false
							const agent = await owner.agents.create({
								name: "Reading assistant",
								model: "gpt-4o-mini",
								mcp_servers: [{ type: "url", name: "reading", url: server }],
							})
							const requests: Array<McpPreviewRequest> = []
							const previewMcpTools = async (input: McpPreviewRequest): Promise<McpPreview> => {
								requests.push(input)
								if (reconnectRequired) {
									return { status: "sign_in_required" }
								}
								return input.tool_name === undefined
									? {
											status: "listed",
											catalog: false,
											tools: [
												{
													name: "lookup_book",
													description: "Read a shelf entry.",
													effect: "destructive",
												},
											],
										}
									: {
											status: "schema",
											name: "lookup_book",
											input_schema: { type: "object", properties: { title: { type: "string" } } },
										}
							}
							await withDashboard(
								fetchDashboard,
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

										reconnectRequired = true
										await page.click("Refresh tools")
										const account = await page.link("Open account in Vault (new tab)")
										expect(new URL(account).searchParams.get("credential")).toBe(credential.id)
										const listsBeforeRecovery = credentialLists.length
										const point = await until(
											() =>
												evaluate<{ x: number; y: number } | undefined>(`(() => {
												const link = [...document.querySelectorAll('a')].find(link => link.href === ${JSON.stringify(account)});
												if (!link || link.target !== '_blank') return undefined;
												link.scrollIntoView({ block: 'center' });
												const box = link.getBoundingClientRect();
												return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
											})()`),
											"the exact new-tab account link",
										)
										const pointer = { ...point, button: "left", clickCount: 1 }
										await send("Input.dispatchMouseEvent", { type: "mousePressed", ...pointer })
										await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...pointer })
										const recovery = await browser.waitForTab(account)
										const vaultPage = connectionControls(recovery)
										await recovery.send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: false,
										})
										await vaultPage.text("Shelf lookup")
										const rowIds = await recovery.evaluate<Array<string>>(
											`Array.from(document.querySelectorAll('tbody span[id^="vault-credential-"]'), row => row.id)`,
										)
										expect(rowIds).toEqual([`vault-credential-${credential.id}`])
										expect(credentialLists).toHaveLength(listsBeforeRecovery)
										expect(
											await recovery.evaluate<boolean>(`(() => {
											const button = [...document.querySelectorAll("#vault-credentials button")]
												.find(button => button.textContent.trim() === "Replace token");
											const bounds = button?.getBoundingClientRect();
											return bounds !== undefined && bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth;
										})()`),
										).toBe(true)
										await vaultPage.click("Replace token")
										await vaultPage.fill(
											`#vault-credential-${credential.id}-token`,
											"fixture-replacement",
										)
										await vaultPage.click("Save new token")
										const updated = await until(async () => {
											const item = await owner.vaults.credentials.retrieve(credential.id, {
												vault_id: vault.id,
											})
											return item.updated_at !== credential.updated_at ? item : undefined
										}, "replacement of the selected credential")
										expect(updated.id).toBe(credential.id)
										expect(
											(await owner.vaults.credentials.retrieve(other.id, { vault_id: vault.id }))
												.updated_at,
										).toBe(other.updated_at)
										await vaultPage.click("Show all credentials", "a")
										await vaultPage.text(other.display_name ?? "Other shelf account")

										await send("Page.bringToFront")
										expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
										expect(
											await evaluate<string>('document.querySelector("#agent-name")?.value'),
										).toBe(name)
										reconnectRequired = false
										await page.click("Refresh tools")
										await page.text("lookup_book")
										expect(requests).toEqual([selection, schema, selection, selection, selection])

										reconnectRequired = true
										await page.click("Inspect lookup_book")
										expect(await page.link("Open account in Vault (new tab)")).toBe(account)
										reconnectRequired = false
										await page.click("Retry schema")
										await page.text("Input schema")
										expect(requests.slice(-2)).toEqual([schema, schema])

										await page.click("Save new version")
										const saved = await until(async () => {
											const latest = await owner.agents.retrieve(agent.id)
											return latest.version === 2 ? latest : undefined
										}, "the saved Agent version")
										expect(saved.name).toBe(name)
										await until(
											() =>
												evaluate<boolean>(
													`![...document.querySelectorAll("button")].some((button) => button.textContent.trim() === "Save new version")`,
												),
											"the Agent editor to close after saving",
										)

										const environment = await owner.environments.create({ name: "Library desk" })
										const automation = await owner.automations.create({
											name: "Find a book",
											agent: agent.id,
											environment_id: environment.id,
											initial_events: [
												{ type: "user.message", content: [{ type: "text", text: "Find a book." }] },
											],
											start: "lookup",
											nodes: {
												lookup: {
													type: "tool",
													target: { type: "mcp", url: server, name: "lookup_book" },
													vault_id: vault.id,
													credential_id: credential.id,
													arguments: { title: "The Garden" },
													then: { out: "done", error: "unavailable" },
												},
												done: { type: "end", result: "Checked the shelf" },
												unavailable: { type: "end", result: "Shelf unavailable" },
											},
										})
										await send("Page.navigate", { url: origin + "/automations/" + automation.id })
										await page.click("Edit workflow")
										await page.fill("#workflow-lookup-arguments", '{"title":"A different book"}')
										reconnectRequired = true
										await page.click("List tools")
										expect(await page.link("Open account in Vault (new tab)")).toBe(account)
										expect(
											await evaluate<string>(
												'document.querySelector("#workflow-lookup-arguments")?.value',
											),
										).toBe('{"title":"A different book"}')
										expect(requests.at(-1)).toEqual(selection)
										expect((await owner.automations.retrieve(automation.id)).revision).toBe(
											automation.revision,
										)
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
