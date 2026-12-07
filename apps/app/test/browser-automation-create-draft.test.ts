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
	"keeps Automation drafts before submission and opens the saved Automation or endpoint setup",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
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
						const agent = await owner.agents.create({ name: "Inventory agent", model: "fixture" })
						const environment = await owner.environments.create({ name: "Inventory workspace" })
						const name = "Check auditorium inventory"
						const task = "Count chairs and report any damaged seats."
						const draftPath = "/automations/new"
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, fill } = connectionControls(browser)
								await send("Page.navigate", { url: origin + "/automations" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await openDashboardLink(evaluate, draftPath)
								await fill("#automation-name", name)
								await fill("#automation-message", task)
								await openDashboardLink(evaluate, "/sessions")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('dialog:modal')?.textContent.includes('Leave without saving?') === true`,
										),
									"the unsaved Automation draft warning",
									5000,
								)
								expect(await evaluate<string>("location.pathname")).toBe(draftPath)
								await click("Keep editing")
								await until(
									() => evaluate<boolean>("document.querySelector('dialog:modal') === null"),
									"the editor after choosing to keep the draft",
								)
								expect(
									await evaluate<string>(`document.querySelector('#automation-message')?.value`),
								).toBe(task)
								expect((await owner.automations.list()).data).toHaveLength(0)
								const releaseHistory = await goBackWithHeldRestore(evaluate)
								await click("Discard and leave")
								await releaseHistory()
								await until(
									() => evaluate<boolean>("location.pathname === '/automations'"),
									"the Automation list after discarding the draft",
								)
								const filename = "Auditorium notes.txt"
								const fileBytes = new TextEncoder().encode(
									"West aisle, row four: inspect the seat backs.\n",
								)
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
									"the saved file",
								)
								await openDashboardLink(evaluate, "/files")
								await click(filename, "a")
								await click("Use in new automation", "a")
								await until(
									() =>
										evaluate<boolean>(
											"document.querySelector('#automation-message')?.value === ''",
										),
									"an empty Automation form after discarding",
								)
								await fill("#automation-name", name)
								await fill("#automation-message", task)

								const draftDocument = await evaluate<number>("performance.timeOrigin")
								await click(`Preview ${filename} (new tab)`, "a")
								const preview = await browser.waitForTab(`${origin}/files?file=${file.id}`)
								await until(
									() =>
										preview.evaluate<boolean>(
											`document.querySelector('[aria-label="File details"] pre')?.textContent === ${JSON.stringify(new TextDecoder().decode(fileBytes))}`,
										),
									"the Automation attachment's saved bytes in the preview tab",
								)
								await send("Page.bringToFront")
								expect(
									await evaluate(
										`[location.pathname, performance.timeOrigin, document.getElementById('automation-name').value, document.getElementById('automation-message').value]`,
									),
								).toEqual([draftPath, draftDocument, name, task])
								await click("Create automation")
								const resource = await until(async () => {
									const [row] = (await owner.automations.list()).data
									return row
								}, "the new Automation")
								expect(await owner.automations.retrieve(resource.id)).toMatchObject({
									name,
									environment_id: environment.id,
									agent: { id: agent.id, version: 1 },
									resources: [{ type: "file", file_id: file.id }],
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: task }] },
									],
								})
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/automations/" + resource.id)} && !document.querySelector('dialog:modal')`,
										),
									"the new Automation detail without a draft warning",
								)

								const endpointName = "Review new catalog entries"
								await send("Page.navigate", { url: origin + "/integrations" })
								await openDashboardLink(evaluate, "/automations/new?source=webhook")
								await fill("#automation-name", endpointName)
								await fill("#automation-message", "Summarize newly received catalog entries.")
								await click("Create and continue")
								const endpointAutomation = await until(async () => {
									const entries = (await owner.automations.list()).data
									const matches = entries.filter((entry) => entry.name === endpointName)
									expect(matches.length).toBeLessThanOrEqual(1)
									return matches[0]
								}, "the Automation created for the signed endpoint")
								expect(endpointAutomation).toMatchObject({ schedule: null })
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const url = new URL(location.href)
										const id = ${JSON.stringify(endpointAutomation.id)}
										return url.pathname === "/integrations" &&
											url.searchParams.get("automation") === id &&
											document.querySelector("#incoming-automation-id")?.value === id
									})()`),
									"the signed endpoint setup with its saved Automation selected",
								)
							}),
						)
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"previews and runs a workflow from the Dashboard without an Agent or Environment",
	{ timeout: 75_000, tags: ["acceptance"] },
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
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, fill, text } = connectionControls(browser)
								await send("Page.navigate", { url: origin + "/automations" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await openDashboardLink(evaluate, "/automations/new")
								await click("Build a workflow")
								await fill("#automation-name", "Model-free starter")
								await click("Create automation")
								const row = await until(
									async () => (await owner.automations.list()).data[0],
									"the saved workflow",
								)
								expect(await owner.automations.retrieve(row.id)).toMatchObject({
									name: "Model-free starter",
									agent: null,
									environment_id: null,
									initial_events: null,
									start: "finish",
									nodes: { finish: { type: "end" } },
								})
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify(`/automations/${row.id}`)} && document.body.innerText.includes("finish")`,
										),
									"the saved workflow and its finish node",
								)
								const result = "The reading room is ready."
								await click("Edit workflow")
								await fill("#workflow-finish-result", result)
								await click("Test workflow")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const preview = document.querySelector('section[aria-label="Preview result"]')
										return preview?.querySelector('h3')?.textContent === 'Would complete' &&
											[...preview.querySelectorAll('pre')].some(node => node.textContent === ${JSON.stringify(result)})
									})()`),
									"the exact workflow preview without a starting message",
								)
								const prompt = "Remember this reading-room note."
								await fill("#workflow-prompt", prompt)
								await click("Save workflow")
								await until(async () => {
									const current = await owner.automations.retrieve(row.id)
									return current.initial_events?.[0]?.content[0]?.text === prompt
								}, "the saved optional starting message")
								await click("Edit workflow")
								await fill("#workflow-prompt", "")
								await click("Save workflow")
								await until(
									async () => (await owner.automations.retrieve(row.id)).initial_events === null,
									"the removed starting message",
								)
								await click("Run now")
								const run = await until(async () => {
									const data = (await owner.automations.runs.list(row.id)).data
									return data.length === 1 && data[0]?.status === "succeeded" ? data[0] : undefined
								}, "the saved model-free workflow run")
								expect(run.result).toBe(result)
								expect(run.steps?.map(({ node }) => node)).toEqual(["finish"])
								await text(result)
								await click("Automations", 'nav[aria-label="Breadcrumb"] a')
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === "/automations" && document.querySelector('main tbody a[href^="/automations/${row.id}"]')?.textContent.trim() === "Model-free starter"`,
										),
									"the model-free row in the Automation catalog",
								)
								expect((await owner.agents.list()).data).toEqual([])
								expect((await owner.environments.list()).data).toEqual([])
							}),
						)
					})
				}),
			),
		)
	},
)
