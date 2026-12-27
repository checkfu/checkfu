import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"lets an operator keep an Agent draft or discard it before switching to an isolated workspace",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const options = {
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					}
					const owner = new Checkfu(options)
					try {
						const destination = await owner.workspaces.create({ name: "Reading room" })
						const twin = await owner.workspaces.create({ name: "Reading room" })
						const destinationOption = `${destination.name} · ${destination.id}`
						const scoped = new Checkfu({
							...options,
							workspace: destination.id,
						})
						try {
							const defaultAgent = await owner.agents.create({
								name: "Main catalog",
								model: "gpt-4o-mini",
							})
							const isolatedAgent = await scoped.agents.create({
								name: "Reading catalog",
								model: "gpt-4o-mini",
							})
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate, reload } = browser
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('button')].some(button => {
								if (!button.getClientRects().length || button.disabled || (button.getAttribute('aria-label') ?? button.textContent.trim()) !== ${JSON.stringify(label)}) return false
								button.scrollIntoView({ block: 'nearest' })
								const { left, top, width, height } = button.getBoundingClientRect()
								if (!button.contains(document.elementFromPoint(left + width / 2, top + height / 2))) return false
								button.click()
								return true
							})`),
											label,
										)
									const select = async (from: string, to: string) => {
										await click(`Workspace: ${from}`)
										await click(to)
									}
									const agentIds = () =>
										evaluate<Array<string>>(
											`fetch('/v1/agents').then(r => r.json()).then(({data}) => data.map(({id}) => id))`,
										)
									const workspaceButton = (name: string) =>
										`button[aria-label="Workspace: ${name}"]`
									const waitWorkspace = (name: string) =>
										until(
											() =>
												evaluate<boolean>(
													`location.pathname === '/sessions' && !!document.querySelector(${JSON.stringify(workspaceButton(name))})`,
												),
											`Sessions in ${name}`,
										)
									const draft = "Unsaved catalog idea"
									await send("Page.navigate", { url: origin + "/agents/new" })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await until(
										() =>
											evaluate<boolean>(
												`Boolean(document.querySelector('#agent-name')?.getClientRects().length)`,
											),
										"the new Agent form",
									)
									await evaluate(`document.querySelector('#agent-name').focus()`)
									await send("Input.insertText", { text: draft })
									await select("Default", destinationOption)
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector('dialog:modal')?.textContent.includes('Leave without saving?') === true`,
											),
										"the navigation warning before switching workspaces",
									)
									await click("Keep editing")
									expect(
										await evaluate<string>(`document.querySelector('#agent-name').value`),
									).toBe(draft)
									expect(await agentIds()).toEqual([defaultAgent.id])
									await select("Default", destinationOption)
									await click("Discard and leave")
									await waitWorkspace(destination.name)
									await reload()
									await waitWorkspace(destination.name)
									expect(await agentIds()).toEqual([isolatedAgent.id])
									await openDashboardLink(evaluate, "/agents")
									await until(
										() =>
											evaluate<boolean>(
												`!!document.querySelector('main a[href="/agents/${isolatedAgent.id}"]')`,
											),
										"the selected workspace Agent",
									)
									expect(
										await evaluate<boolean>(
											`!!document.querySelector('main a[href="/agents/${defaultAgent.id}"]')`,
										),
									).toBe(false)
									await click(`Workspace: ${destination.name}`)
									const menu = await until(async () => {
										const labels = await evaluate<Array<string>>(
											`[...document.querySelectorAll('button')].filter(button => button.getClientRects().length).map(button => button.textContent.trim()).filter(text => text === 'Default' || /^Reading room . ws_/.test(text)).sort()`,
										)
										return labels.length === 3 ? labels : undefined
									}, "both same-named workspaces in the menu")
									expect(menu).toEqual(
										["Default", destinationOption, `${twin.name} · ${twin.id}`].toSorted(),
									)
									await click("Default")
									await waitWorkspace("Default")
									expect(await agentIds()).toEqual([defaultAgent.id])

									await send("Page.navigate", { url: `${origin}/agents/${defaultAgent.id}` })
									await click("Edit")
									await until(
										() =>
											evaluate<boolean>(`(() => {
										const name = document.querySelector('#agent-name');
										if (!name?.getClientRects().length) return false;
										name.focus();
										name.select();
										return true;
									})()`),
										"the saved Agent editor",
									)
									await send("Input.insertText", { text: "Uncommitted rename" })
									await select("Default", destinationOption)
									await click("Discard and leave")
									await waitWorkspace(destination.name)
									expect(await agentIds()).toEqual([isolatedAgent.id])
									expect((await owner.agents.retrieve(defaultAgent.id)).name).toBe(
										defaultAgent.name,
									)

									await select(destination.name, "Default")
									await waitWorkspace("Default")
									for (let index = 0; index < 100; index++) {
										await owner.workspaces.create({ name: `Newer ${index}` })
									}
									await select("Default", "Load more workspaces")
									await click(`${twin.name} · ${twin.id}`)
									await waitWorkspace(twin.name)
									expect(await agentIds()).toEqual([])

									await send("Emulation.setDeviceMetricsOverride", {
										width: 375,
										height: 720,
										deviceScaleFactor: 1,
										mobile: true,
									})
									const other = await browser.openTab(origin + "/sessions")
									await until(
										() =>
											other.evaluate<boolean>(
												`!!document.querySelector(${JSON.stringify(workspaceButton(twin.name))})`,
											),
										"the other tab's workspace",
									)
									await other.evaluate(
										`document.querySelector(${JSON.stringify(workspaceButton(twin.name))}).click()`,
									)
									await until(
										() =>
											other.evaluate<boolean>(
												`[...document.querySelectorAll("button")].some(button=>button.innerText==="Default")`,
											),
										"the default workspace option",
									)
									await other.evaluate(
										`[...document.querySelectorAll("button")].find(button=>button.innerText==="Default").click()`,
									)
									await send("Page.bringToFront")
									await click("Reload")
									await waitWorkspace("Default")
								}),
							)
						} finally {
							await scoped.close()
						}
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
