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
	"connects a Vault account from a Session or Automation draft and returns to the same draft",
	{ timeout: 100_000, tags: ["acceptance"] },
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
					try {
						const endpoint = "https://reading-room.example/mcp"
						const [model] = (await owner.models.list({ harness: "pi", limit: 1 })).data
						assert.ok(model)
						const agent = await owner.agents.create({
							name: "Reading room reviewer",
							model: model.id,
							mcp_servers: [{ type: "url", name: "library", url: endpoint }],
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const automation = await owner.automations.create({
							name: "Check the catalog",
							agent: agent.id,
							environment_id: environment.id,
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Review the list." }] },
							],
						})
						const sessionCreates: Array<unknown> = []
						await withDashboard(
							async (input, init) => {
								const request = new Request(input, init)
								if (request.method === "POST" && new URL(request.url).pathname === "/v1/sessions") {
									sessionCreates.push(await request.clone().json())
								}
								return apiFetch(request)
							},
							(origin) =>
								withChrome(chrome, async (browser) => {
									const page = connectionControls(browser)
									const sessionDraft = `${origin}/sessions/new?agent=${agent.id}&agent_version=${agent.version}&environment=${environment.id}`
									const serverQuery = new URLSearchParams({ server: endpoint })
									const startTask = "Summarize the reading room catalog."
									const selectVault = async (name: string) => {
										await until(
											() =>
												browser.evaluate<boolean>(`[...document.querySelectorAll('main label')].some(label => {
									const checkbox = label.querySelector('input[type=checkbox]');
									if (!checkbox || checkbox.disabled || label.textContent.trim() !== ${JSON.stringify(name)}) return false;
									if (!checkbox.checked) checkbox.click();
									return checkbox.checked;
								})`),
											`select the ${name} Vault`,
										)
									}
									const connect = async (id: string, credentialName: string) => {
										const label = "Connect an account (new tab)"
										const href = await page.link(label)
										expect(href).toBe(`${origin}/vaults/${id}?${serverQuery}#vault-credentials`)
										await page.click(label, "a")
										const tab = await browser.waitForTab(href)
										await tab.send("Page.bringToFront")
										await until(
											() => browser.evaluate<boolean>("document.visibilityState === 'hidden'"),
											"the draft tab to be in the background",
										)
										const setup = connectionControls(tab)
										await setup.fill("#vault-new-name", credentialName)
										expect(
											await tab.evaluate<string>(
												"document.querySelector('#vault-new-server').value",
											),
										).toBe(endpoint)
										expect(await tab.evaluate<boolean>("window.opener === null")).toBe(true)
										await setup.fill("#vault-new-token", "reading-room-fixture-token")
										await setup.click("Save credential")
										const credential = await until(
											async () =>
												(await owner.vaults.credentials.list(id)).data.find(
													({ display_name, custody }) =>
														display_name === credentialName && custody === "held",
												),
											"the saved exact account",
										)
										expect(credential.auth).toMatchObject({
											type: "static_secret",
											scope: { match: "exact", targets: [endpoint] },
										})
										await browser.send("Page.bringToFront")
										await page.text(`Matching account · ${credentialName}`)
										expect(
											await browser.evaluate<string>(
												"document.querySelector('#workspace-server-library').value",
											),
										).toBe("")
										await page.choose("workspace-server-library", credential.id)
										return credential.id
									}
									await browser.send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 840,
										deviceScaleFactor: 1,
										mobile: false,
									})
									await browser.send("Page.navigate", { url: sessionDraft })
									await enterDashboardKey(browser, TEST_API_KEY)
									await page.click("Sign in")
									await page.fill("#session-task", startTask)
									await page.text("Credential for library")
									const createLabel = "Create a Vault (new tab)"
									const createHref = await page.link(createLabel)
									expect(createHref).toBe(`${origin}/vaults/new?${serverQuery}`)
									expect(
										await browser.evaluate<boolean>(
											"document.documentElement.scrollWidth <= innerWidth",
										),
									).toBe(true)
									await page.click(createLabel, "a")
									const createTab = await browser.waitForTab(createHref)
									await createTab.send("Page.bringToFront")
									const create = connectionControls(createTab)
									await create.fill("#resource-name", "Session reading access")
									await create.click("Create vault")
									const vault = await until(
										async () =>
											(await owner.vaults.list()).data.find(
												({ display_name }) => display_name === "Session reading access",
											),
										"the new Session Vault",
									)
									await browser.send("Page.bringToFront")
									await selectVault(vault.display_name)
									const sessionAccount = await connect(vault.id, "Reading account")
									expect(
										await browser.evaluate<string>("document.querySelector('#session-task').value"),
									).toBe(startTask)
									expect(await browser.evaluate<string>("location.href")).toBe(sessionDraft)
									await page.click("Start session")
									const sessionId = await until(
										() =>
											browser.evaluate<string | undefined>(
												String.raw`location.pathname.match(/^\/sessions\/(sess_[^/]+)$/u)?.[1]`,
											),
										"the new Session",
									)
									const message = await until(async () => {
										const { data } = await owner.sessions.events.list(sessionId, {
											types: ["user.message"],
										})
										return data.find(({ type }) => type === "user.message")
									}, "the original task in the saved Session")
									expect(message).toMatchObject({ content: [{ type: "text", text: startTask }] })
									expect(sessionCreates).toHaveLength(1)
									expect(sessionCreates[0]).toMatchObject({
										vault_ids: [vault.id],
										mcp_server_credentials: [
											{ mcp_server_name: "library", credential_id: sessionAccount },
										],
									})

									const scheduledVault = await owner.vaults.create({
										display_name: "Scheduled reading access",
									})
									await browser.send("Page.navigate", {
										url: `${origin}/automations/${automation.id}`,
									})
									await page.click("Edit")
									const updatedName = "Review the reading room catalog"
									await page.fill("#automation-name", updatedName)
									await selectVault(scheduledVault.display_name)
									const scheduledAccount = await connect(
										scheduledVault.id,
										"Scheduled reading account",
									)
									expect(
										await browser.evaluate<string>(
											"document.querySelector('#automation-name').value",
										),
									).toBe(updatedName)
									await page.click("Save")
									await page.text(updatedName)
									expect(await owner.automations.retrieve(automation.id)).toMatchObject({
										name: updatedName,
										vault_ids: [scheduledVault.id],
										mcp_server_credentials: [
											{ mcp_server_name: "library", credential_id: scheduledAccount },
										],
									})
								}),
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
