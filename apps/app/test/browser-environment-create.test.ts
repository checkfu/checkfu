import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"keeps the self-hosted Environment draft during navigation and sign-in and creates it once",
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
					const statuses: Array<number> = []
					let createdId: string | undefined
					const dashboardFetch: typeof fetch = async (input, init) => {
						const request = new Request(input, init)
						const path = new URL(request.url).pathname
						const response = await apiFetch(request)
						if (request.method !== "POST" || path !== "/v1/environments") {
							return response
						}
						statuses.push(response.status)
						if (response.ok) {
							createdId = ((await response.clone().json()) as { id: string }).id
						}
						return response
					}
					try {
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('main button, main a, main summary')].some(control => {
									if (control.matches(':disabled') || control.getClientRects().length === 0 || (control.getAttribute('aria-label') ?? control.textContent.trim()) !== ${JSON.stringify(label)}) return false
											control.click()
											return true
										})`),
										label,
									)
								const fill = async (id: string, text: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const field = document.getElementById(${JSON.stringify(id)})
											if (!field || field.matches(':disabled')) return false
											field.focus()
											field.select()
											return document.activeElement === field
										})()`),
										id,
									)
									await send("Input.insertText", { text })
								}
								const choose = (id: string, value: string) =>
									evaluate(`(() => {
										const select = document.getElementById(${JSON.stringify(id)});
										select.value = ${JSON.stringify(value)};
										select.dispatchEvent(new Event('change', { bubbles: true }));
									})()`)
								const signOut = async () =>
									expect(
										await evaluate<number>(
											'fetch("/auth/sign-out", { method: "POST" }).then(r => r.status)',
										),
									).toBe(204)
								const signIn = async () => {
									await fill("environment-create-sign-in-key", TEST_API_KEY)
									await click("Sign in")
								}
								const reviewExit = async () => {
									await click("Cancel")
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector('dialog:modal')?.textContent.includes('Leave without saving?') === true`,
											),
										"the navigation warning for an unfinished Environment",
										5000,
									)
								}
								const openNewEnvironment = () =>
									until(
										() =>
											evaluate<boolean>(`(() => {
												if (location.pathname === '/environments/new') return Boolean(document.getElementById('environment-name'));
												if (location.pathname !== '/environments' || document.querySelector('dialog:modal')) return false;
												const link = document.querySelector('main a[href="/environments/new"]');
												link?.click();
												return false;
											})()`),
										"the new Environment form reached from the list",
									)
								const draft = { name: "Reading room workspace", description: "Review new titles." }
								await send("Page.navigate", { url: origin + "/environments/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const input = document.querySelector('#environment-name');
											input?.focus();
											return input !== null && document.activeElement === input;
										})()`),
									"the untouched Environment form",
								)
								expect(
									await evaluate<string>(`document.querySelector('#environment-execution')?.value`),
								).toBe("cloud")
								const layout = async (width: number) => {
									await send("Emulation.setDeviceMetricsOverride", {
										width,
										height: 860,
										deviceScaleFactor: 1,
										mobile: false,
									})
									return evaluate<{
										details: string | null
										machines: string | null
										identityAligned: boolean
										machinesAligned: boolean
										ordered: boolean
										fits: boolean
									}>(`(() => {
										const name = document.getElementById('environment-name')
										const description = document.getElementById('environment-description')
										const execution = document.getElementById('environment-execution')
										const network = document.getElementById('network-access')
										const group = field => field.closest('section[aria-labelledby]')
										const label = (first, second) => group(first) === group(second)
											? document.getElementById(group(first)?.getAttribute('aria-labelledby'))?.textContent ?? null
											: null
										const top = field => field.getBoundingClientRect().top
										return {
											details: label(name, description), machines: label(execution, network),
											identityAligned: Math.abs(top(name) - top(description)) < 1,
											machinesAligned: Math.abs(top(execution) - top(network)) < 1,
											ordered: top(name) <= top(description) && top(description) < top(execution) && top(execution) <= top(network),
											fits: document.documentElement.scrollWidth <= Math.ceil(document.documentElement.getBoundingClientRect().width),
										}
									})()`)
								}
								const expectedLayout = {
									details: "Details",
									machines: "Machines",
									ordered: true,
									fits: true,
								}
								expect(await layout(390)).toEqual({
									...expectedLayout,
									identityAligned: false,
									machinesAligned: false,
								})
								expect(await layout(1440)).toEqual({
									...expectedLayout,
									identityAligned: true,
									machinesAligned: true,
								})
								await click("Cancel")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === '/environments' && !document.querySelector('dialog:modal')`,
										),
									"the Environments list after leaving a clean draft",
								)
								await openNewEnvironment()
								await fill("environment-name", "Temporary draft")
								await reviewExit()
								await click("Discard and leave")
								await until(
									() => evaluate<boolean>(`location.pathname === '/environments'`),
									"the Environments list after confirming discard",
								)
								await openNewEnvironment()
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('#environment-name')?.value === ''`),
									"a fresh Environment form after discarding the draft",
								)
								expect(statuses).toEqual([])
								await choose("environment-execution", "self_hosted")
								await until(
									() => evaluate<boolean>(`!document.querySelector('#network-access')`),
									"host-managed networking in the self-hosted draft",
								)
								await reviewExit()
								await click("Keep editing")
								await choose("environment-execution", "cloud")
								await until(
									() => evaluate<boolean>(`Boolean(document.querySelector('#network-access'))`),
									"the managed machine network settings",
								)
								await choose("network-access", "limited")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('main')?.textContent.includes('Allowed hosts')`,
										),
									"the managed machine allowlist",
								)
								await choose("environment-execution", "self_hosted")
								await fill("environment-name", draft.name)
								await fill("environment-description", draft.description)
								await reviewExit()
								expect(await evaluate<string>("location.pathname")).toBe("/environments/new")
								await click("Keep editing")
								expect(
									await evaluate<string>(
										`document.querySelector('#environment-description').value`,
									),
								).toBe(draft.description)
								const documentStart = await evaluate<number>("performance.timeOrigin")
								await signOut()
								await evaluate(`(() => {
									for (const value of ["hidden", "visible"]) {
										Object.defineProperty(document, "visibilityState", { configurable: true, value })
										document.dispatchEvent(new Event("visibilitychange"))
									}
									Reflect.deleteProperty(document, "visibilityState")
								})()`)
								await until(
									() =>
										evaluate<boolean>(
											'document.activeElement?.id === "environment-create-sign-in-key"',
										),
									"sign-in for the expired session on return to the draft",
								)
								expect(statuses).toEqual([])
								expect(await evaluate<string>("location.pathname")).toBe("/environments/new")
								await signIn()
								await until(
									() => evaluate<boolean>('document.activeElement?.id === "environment-name"'),
									"focus back in the untouched draft after returning to the tab",
								)
								await signOut()
								await click("Create environment")
								await until(
									() =>
										evaluate<boolean>(
											'location.pathname === "/sign-in" || document.activeElement?.id === "environment-create-sign-in-key"',
										),
									"the sign-in prompt for a refused Environment create",
								)
								expect(await evaluate<string>("location.pathname")).toBe("/environments/new")
								expect(statuses).toEqual([401])
								await signIn()
								await until(
									() => evaluate<boolean>('document.activeElement?.id === "environment-name"'),
									"focus back in the Environment draft",
								)
								expect(
									await evaluate<string>('document.getElementById("environment-name").value'),
								).toBe(draft.name)
								expect(
									await evaluate<string>(
										'document.getElementById("environment-description").value',
									),
								).toBe(draft.description)
								expect(statuses).toEqual([401])
								expect(
									await evaluate<string>(`document.querySelector('#environment-execution')?.value`),
								).toBe("self_hosted")
								await click("Create environment")
								const id = await until(() => createdId, "the created Environment identifier")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/environments/" + id)} && document.querySelector('main h1')?.textContent === ${JSON.stringify(draft.name)}`,
										),
									"the saved Environment in the original tab",
								)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
								expect(statuses).toHaveLength(2)
								expect(await owner.environments.retrieve(id)).toMatchObject({
									...draft,
									config: { type: "self_hosted", networking: { type: "unrestricted" } },
									runner_key: null,
									version: 1,
								})
								expect(
									(await owner.environments.list()).data.map((environment) => environment.id),
								).toEqual([id])
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 900,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await click("Set up a runner")
								await send("Page.bringToFront")
								await send("Browser.grantPermissions", {
									origin,
									permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
								})
								for (const [label, command] of [
									[
										"Copy key creation command",
										`checkfu environments create-runner-key --environment-id ${id}`,
									],
									[
										"Copy runner startup command",
										`checkfu --base-url "$CHECKFU_BASE_URL" runner --environment ${id}`,
									],
								] as const) {
									await click(label)
									await until(
										() =>
											evaluate<boolean>(
												`navigator.clipboard.readText().then(text => text === ${JSON.stringify(command)})`,
											),
										label,
									)
								}
								// The layout viewport excludes the width reserved for a vertical scrollbar.
								const { width, scrollWidth } = await evaluate<{
									width: number
									scrollWidth: number
								}>(`
									({ width: document.documentElement.getBoundingClientRect().width,
										scrollWidth: document.documentElement.scrollWidth })
								`)
								expect(scrollWidth).toBeLessThanOrEqual(Math.ceil(width))

								const environmentPath = "/environments/" + id
								const rowSelector = 'main a[href="' + environmentPath + '"]'
								await openDashboardLink(evaluate, "/environments")
								const savedRow = await until(
									() =>
										evaluate<string | undefined>(
											`document.querySelector(${JSON.stringify(rowSelector)})?.closest('tr')?.innerText`,
										),
									"the self-hosted Environment in the list",
								)
								expect(savedRow).toContain("Host-managed")
								await openDashboardLink(evaluate, environmentPath)
								await click("Edit")
								await until(
									() =>
										evaluate<boolean>(`Boolean(document.querySelector('#environment-edit-name'))`),
									"the self-hosted Environment editor",
								)
								expect(
									await evaluate<boolean>(`!document.querySelector('#environment-edit-network')`),
								).toBe(true)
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

it.skipIf(!required && !chrome)(
	"pastes an Environment allowlist as separate hosts on create and edit",
	{ timeout: 75_000, tags: ["acceptance"] },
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
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const { click, fill, choose } = connectionControls(browser)
								const name = "Reading room network"
								const host = (number: number) => `textarea[aria-label="Allowed host ${number}"]`
								await send("Page.navigate", { url: origin + "/environments/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await fill("#environment-name", name)
								await choose("network-access", "limited")
								await click("Add host")
								await fill(host(1), "placeholder.example.test")
								await click("Add host")
								await fill(host(2), " kept.example.test ")
								await fill(host(1), " api.example.test \n\n files.example.test ")
								await choose("environment-execution", "self_hosted")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const mode = document.getElementById('environment-execution')
										return !document.getElementById('network-access') &&
											document.getElementById(mode.getAttribute('aria-describedby'))?.textContent.includes('That host controls network access.')
									})()`),
									"the self-hosted networking explanation announced with the mode",
								)
								await choose("environment-execution", "cloud")
								await until(
									() =>
										evaluate<boolean>(
											`document.getElementById('network-access')?.value === 'limited'`,
										),
									"the restored managed network draft",
								)
								await click("Create environment")

								const created = await until(
									async () =>
										(await owner.environments.list()).data.find((env) => env.name === name),
									"the created Environment",
								)
								const readNetworking = async () =>
									(await owner.environments.retrieve(created.id)).config.networking
								expect(await readNetworking()).toEqual({
									type: "limited",
									allow_mcp_servers: false,
									allow_package_managers: false,
									allowed_hosts: ["api.example.test", "files.example.test", "kept.example.test"],
								})
								await until(
									() => evaluate<boolean>(`location.pathname === "/environments/${created.id}"`),
									"the saved Environment in Chrome",
								)
								await click("Edit")
								await fill(host(2), " files.example.test \n assets.example.test:8443 ")
								await click("Add host")
								await fill(host(5), "manual.example.test")
								await click("Remove allowed host 4")
								await click("Save changes")
								await until(async () => {
									const network = await readNetworking()
									return (
										network.type === "limited" &&
										network.allowed_hosts.includes("manual.example.test")
									)
								}, "the saved edited allowlist")
								expect(await readNetworking()).toEqual({
									type: "limited",
									allow_mcp_servers: false,
									allow_package_managers: false,
									allowed_hosts: [
										"api.example.test",
										"files.example.test",
										"assets.example.test:8443",
										"manual.example.test",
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
