import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import {
	enterDashboardKey,
	goBackWithHeldRestore,
	openDashboardLink,
	until,
	withChrome,
} from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"protects first Session setup and the unsent task when leaving the dashboard form",
	{ tags: ["acceptance"], timeout: 75_000 },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === "fixture"),
				)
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
								const { evaluate, send } = browser
								const { click, fill, text } = connectionControls(browser)
								const viewport = (width: number, height: number) =>
									send("Emulation.setDeviceMetricsOverride", {
										width,
										height,
										deviceScaleFactor: 1,
										mobile: false,
									})
								const abandon = () => openDashboardLink(evaluate, "/agents")
								const keepDraft = async () => {
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector('dialog:modal')?.textContent.includes('Leave without saving?') === true`,
											),
										"the unsaved Session draft warning",
										5000,
									)
									expect(await evaluate<string>("location.pathname")).toBe("/sessions/new")
									await click("Keep editing")
								}
								const guardSetupEdit = async (selector: string, value: string) => {
									await send("Emulation.setCPUThrottlingRate", { rate: 6 })
									try {
										await fill(selector, value)
										await abandon()
										await keepDraft()
									} finally {
										await send("Emulation.setCPUThrottlingRate", { rate: 1 })
									}
								}
								const openDraft = () => openDashboardLink(evaluate, "/sessions/new")
								const agentName = "Reading room assistant"
								const environmentName = "Reading room"
								await send("Page.navigate", { url: origin + "/sessions" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await openDraft()
								await text("Create your first agent")
								expect(
									await evaluate<boolean>(
										`document.querySelector('#session-setup-environment') === null`,
									),
								).toBe(true)
								await abandon()
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === '/agents' && !document.querySelector('dialog:modal')`,
										),
									"the Agents page from an untouched draft",
								)
								await openDashboardLink(evaluate, "/sessions")
								await openDraft()
								await guardSetupEdit("#session-setup-agent", agentName)
								expect(
									await evaluate<string>(`document.getElementById('session-setup-agent')?.value`),
								).toBe(agentName)
								expect((await owner.agents.list()).data).toEqual([])
								await fill("#session-setup-model", "fixture")
								await click("Create agent")
								await text("Create your first environment")
								await guardSetupEdit("#session-setup-environment", environmentName)
								expect(
									await evaluate<string>(
										`document.getElementById('session-setup-environment')?.value`,
									),
								).toBe(environmentName)
								await viewport(390, 844)
								await click("Create environment")
								await text("Workspace")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const context = document.getElementById('session-context');
										const start = document.querySelector('#create-session button[type=submit]');
										const bounds = start?.getBoundingClientRect();
										return context?.open === false && start?.disabled === false &&
											bounds.top >= 0 && bounds.bottom <= innerHeight;
									})()`),
									"a visible Start session action with optional context collapsed",
								)
								await click("Resources and credentials", "summary")
								await click("Repository")
								await click("Resources and credentials", "summary")
								await until(
									() =>
										evaluate<boolean>("document.getElementById('session-context')?.open === false"),
									"the closed resource group with a repository that needs a URL",
								)
								await click("Review attached resources")
								await until(
									() =>
										evaluate<boolean>(`document.getElementById('session-context')?.open === true &&
										document.activeElement?.id === 'session-resources'`),
									"the resource warning reopens the correct group and moves focus there",
								)
								await click("Remove repository")
								await viewport(1280, 900)
								const oldTask = "Check the returned books before closing."
								await fill("#session-task", oldTask)
								await abandon()
								await keepDraft()
								expect(
									await evaluate<string>(`document.getElementById('session-task')?.value`),
								).toBe(oldTask)
								expect((await owner.sessions.list()).data).toEqual([])
								const releaseHistory = await goBackWithHeldRestore(evaluate)
								await click("Discard and leave")
								await releaseHistory()
								await until(
									() => evaluate<boolean>("location.pathname === '/sessions'"),
									"the Sessions list after discarding",
								)
								const fileBytes = new TextEncoder().encode("Check the reading tables.\n")
								const filename = "Reading room notes.txt"
								const upload = await apiFetch(
									`https://api.test/v1/files?${new URLSearchParams({ filename })}`,
									{
										method: "POST",
										headers: {
											authorization: `Bearer ${TEST_API_KEY}`,
											"content-type": "text/plain",
											"content-length": String(fileBytes.byteLength),
										},
										body: fileBytes,
									},
								)
								expect(upload.status).toBe(201)
								const file = await until(
									async () => (await owner.files.list({ filename })).data[0],
									"the saved File in the independent API list",
								)
								await openDashboardLink(evaluate, "/files")
								await click(filename, "a")
								await click("Use in new session", "a")
								await until(
									() =>
										evaluate<boolean>("document.getElementById('session-context')?.open === true"),
									"the optional context open for an attached File",
								)
								await until(
									() => evaluate<boolean>(`document.getElementById('session-task')?.value === ''`),
									"a fresh Session task",
								)
								const task = "Prepare the reading room for tomorrow."
								await fill("#session-task", task)
								const documentStart = await evaluate<number>("performance.timeOrigin")
								const draftUrl = await evaluate<string>("location.href")
								const previewHref = `/files?file=${file.id}`
								const previewLabel = `Preview ${filename} (new tab)`
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const preview = document.querySelector(${JSON.stringify(`a[aria-label="${previewLabel}"]`)});
										if (preview?.getAttribute('href') !== ${JSON.stringify(previewHref)} || preview.target !== '_blank') return false;
										preview.focus();
										return document.activeElement === preview;
									})()`),
									"the exact attached File’s preview link",
									5000,
								)
								const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
								await send("Input.dispatchKeyEvent", { type: "keyDown", ...enter })
								await send("Input.dispatchKeyEvent", { type: "keyUp", ...enter })
								const preview = await browser.waitForTab(origin + previewHref)
								await until(
									() =>
										preview.evaluate<boolean>(
											`document.querySelector('[aria-label="File details"] pre')?.textContent === ${JSON.stringify(new TextDecoder().decode(fileBytes))}`,
										),
									"the original saved bytes in a separate preview tab",
								)
								expect(await preview.evaluate<boolean>("window.opener === null")).toBe(true)
								await send("Page.bringToFront")
								expect(
									await evaluate(
										`[location.href, performance.timeOrigin, document.getElementById('session-task').value]`,
									),
								).toEqual([draftUrl, documentStart, task])
								await click("Remove file")
								await until(
									() =>
										evaluate<boolean>(`location.pathname === '/sessions/new' &&
										!new URL(location.href).searchParams.has('file') &&
										!document.querySelector('dialog:modal') &&
										document.getElementById('session-task')?.value === ${JSON.stringify(task)}`),
									"the same edited Session draft without the detached File",
								)
								await click("Start session")
								const session = await until(
									async () => (await owner.sessions.list()).data[0],
									"the first persisted Session",
								)
								await until(
									() =>
										evaluate<boolean>(`location.pathname === ${JSON.stringify("/sessions/" + session.id)} &&
									!document.querySelector('dialog:modal') &&
									document.querySelector('[aria-label="Session transcript"]')?.textContent.includes(${JSON.stringify(task)}) === true`),
									"the new Session transcript",
								)
								const {
									data: [agent],
								} = await owner.agents.list()
								const {
									data: [environment],
								} = await owner.environments.list()
								assert.ok(agent && environment)
								expect(agent.name).toBe(agentName)
								expect(environment.name).toBe(environmentName)
								const saved = await owner.sessions.retrieve(session.id)
								expect(saved).toMatchObject({
									agent: { id: agent.id, version: 1 },
									environment_id: environment.id,
								})
								expect(saved.resources ?? []).toEqual([])
								expect(await owner.files.bytes(file.id)).toEqual(fileBytes)
								expect((await owner.sessions.list()).data.map(({ id }) => id)).toEqual([session.id])
								expect(
									(await owner.sessions.events.list(session.id, { types: ["user.message"] })).data,
								).toEqual([expect.objectContaining({ content: [{ type: "text", text: task }] })])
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
