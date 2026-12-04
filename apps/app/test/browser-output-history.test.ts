import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Checkfu } from "@checkfu/sdk"
import { MAX_OUTPUT_HISTORY_PAGE_SIZE } from "@checkfu/sdk/Limits"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { expect, it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import {
	makeAssistantReply,
	makePiDurableTestLayer,
	TEST_API_KEY,
	TEST_RUNTIME,
} from "../../api/test/helpers/ApiHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"pages through saved captures in Chrome, reuses the original, and refreshes after deletion",
	{ timeout: 75_000, tags: ["acceptance", "browser-output-history"] },
	async () => {
		assert.ok(chrome)
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Saved.", 1, 1),
		)
		const directory = await mkdtemp(join(tmpdir(), "output-history-"))
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const api = yield* makeApiHandler
					const runWithApi = Effect.runPromiseWith(yield* Effect.context<never>())
					yield* Effect.promise(async () => {
						const apiFetch: typeof globalThis.fetch = (input, init) => {
							const request =
								typeof input === "object" && "method" in input ? input : new Request(input, init)
							return runWithApi(
								api.fetch.pipe(
									Effect.provideService(
										HttpServerRequest.HttpServerRequest,
										HttpServerRequest.fromWeb(request),
									),
									Effect.provideService(RuntimeContext, TEST_RUNTIME),
									Effect.map(HttpServerResponse.toWeb),
								),
							)
						}
						const owner = new Checkfu({
							baseUrl: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const agent = await owner.waitForPending(
								await owner.agents.create({ name: "Developer", model: "gpt-4o-mini" }),
							)
							const environment = await owner.waitForPending(
								await owner.environments.create({ name: "Workspace" }),
							)
							const session = await owner.waitForPending(
								await owner.sessions.create({
									agent: agent.id,
									environment_id: environment.id,
									title: "Build status page",
								}),
							)
							const original =
								"<script>globalThis.previewExecuted = true</script><p>First build</p>\n"
							const replacement = "<p>Second build</p>\n"
							const newest = "<p>Latest build</p>\n"
							const capture = async (text: string, turn: number) => {
								world.workspaceFiles(session.id).set("/mnt/session/outputs/result.html", text)
								await owner.sessions.events.send(session.id, {
									events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Update the build status page." }],
										},
									],
								})
								return until(async () => {
									const result = await owner.sessions.outputs.retrieve(session.id)
									return result.turn === turn && result.status === "saved" ? result : undefined
								}, `saved capture ${turn}`)
							}
							const first = await capture(original, 1)
							const lastTurn = MAX_OUTPUT_HISTORY_PAGE_SIZE + 1
							const second = await capture(replacement, 2)
							for (let turn = 3; turn < lastTurn; turn += 1) {
								await capture(replacement, turn)
							}
							const file = first.files[0]
							const laterFile = second.files[0]
							assert.ok(file && laterFile)
							expect(laterFile.id).not.toBe(file.id)
							expect(laterFile.origin).toMatchObject({
								type: "session",
								session_id: session.id,
								turn: 2,
							})
							let checkingSource = false
							const transcriptPages: Array<string | null> = []
							const browserFetch: typeof fetch = (input, init) => {
								const request = new Request(input, init)
								const url = new URL(request.url)
								if (
									checkingSource &&
									request.method === "GET" &&
									url.pathname === `/v1/sessions/${session.id}/events`
								) {
									transcriptPages.push(url.searchParams.get("page"))
									url.searchParams.set("limit", "18")
									return apiFetch(new Request(url, request))
								}
								return apiFetch(request)
							}
							await withDashboard(
								browserFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { send, evaluate, onDownloadProgress } = browser
										const { fill } = connectionControls(browser)
										const contains = (text: string) =>
											until(
												() =>
													evaluate<boolean>(
														`document.body?.innerText.includes(${JSON.stringify(text)})`,
													),
												text,
											)
										const click = (label: string) =>
											until(
												() =>
													evaluate<boolean>(
														`Array.from(document.querySelectorAll('button')).some(button => { if (button.textContent.trim() !== ${JSON.stringify(label)} || button.disabled) return false; button.click(); return true })`,
													),
												label,
											)
										await send("Page.navigate", { url: origin + "/sessions/" + session.id })
										await enterDashboardKey({ evaluate, send }, TEST_API_KEY)
										await click("Sign in")
										await contains(`Saved in turn ${lastTurn - 1}`)
										world.workspaceFiles(session.id).set("/mnt/session/outputs/result.html", newest)
										await until(
											() =>
												evaluate<boolean>(`(() => {
													const input = document.querySelector('textarea[aria-label="Message"]');
													if (!input) return false;
													input.focus();
													return document.activeElement === input;
												})()`),
											"the real session composer",
										)
										await send("Input.insertText", { text: "Save the final build." })
										await click("Send")
										await contains(`Saved in turn ${lastTurn}`)
										const output = await owner.sessions.outputs.retrieve(session.id)
										expect(output.turn).toBe(lastTurn)
										const latest = output.files[0]
										assert.ok(latest)
										expect(new Set([file.id, laterFile.id, latest.id]).size).toBe(3)
										await until(
											() =>
												evaluate<boolean>(`(() => {
													const transcript = document.querySelector('[aria-label="Session transcript"]');
													const actions = [...(transcript?.querySelectorAll('button') ?? [])]
														.filter(button => button.textContent.trim() === "View files");
													const action = actions[0];
											const latestReply = [...(transcript?.children ?? [])].findLast(
												row => row.querySelector('p')?.textContent.trim() === "Agent",
											);
											if (actions.length !== 1 || action.closest('li') !== latestReply
												|| !action.closest('li').innerText.includes("Saved.")) return false;
													action.focus();
													return document.activeElement === action;
												})()`),
											"one keyboard-accessible action beside the latest reply",
										)
										await send("Input.dispatchKeyEvent", {
											type: "keyDown",
											text: "\r",
											key: "Enter",
											code: "Enter",
											windowsVirtualKeyCode: 13,
										})
										await send("Input.dispatchKeyEvent", {
											type: "keyUp",
											key: "Enter",
											code: "Enter",
											windowsVirtualKeyCode: 13,
										})
										await expect
											.poll(
												() =>
													evaluate(`(() => {
													const active = document.activeElement;
													const files = document.querySelector('section[aria-label="Files"]');
													const heading = files?.querySelector('h2');
													const bounds = heading?.getBoundingClientRect();
													return { focused: active === files, heading: heading?.textContent,
														visible: bounds && bounds.bottom > 0 && bounds.top < innerHeight,
														file: files?.querySelector('a')?.getAttribute('href') };
												})()`),
												{ timeout: 5000 },
											)
											.toEqual({
												focused: true,
												heading: "Files",
												visible: true,
												file: "/sessions/new?file=" + latest.id,
											})

										await click("Output history")
										await contains("Turn 2 · Saved")
										expect(
											await evaluate<boolean>(
												`document.querySelector('[aria-label="Output capture from turn 1"]') === null`,
											),
										).toBe(true)
										await click("Older captures")
										await contains("Turn 1 · Saved")
										const old =
											"document.querySelector('[aria-label=\"Output capture from turn 1\"]')"
										await evaluate(
											`${old}.querySelector('[aria-label="Preview result.html"]').click()`,
										)
										await until(
											() =>
												evaluate<boolean>(
													`${old}.querySelector('pre code')?.textContent === ${JSON.stringify(original)}`,
												),
											"the original source preview",
										)
										expect(await evaluate<boolean>("globalThis.previewExecuted === true")).toBe(
											false,
										)
										expect(
											await evaluate<boolean>(`${old}.querySelector('script, iframe') === null`),
										).toBe(true)
										expect(
											await evaluate<string>(`${old}.querySelector('a').getAttribute('href')`),
										).toBe("/sessions/new?file=" + file.id)
										let complete = false
										const stopListening = onDownloadProgress((params) => {
											if (params["state"] === "completed") {
												complete = true
											}
										})
										await send("Browser.setDownloadBehavior", {
											behavior: "allow",
											eventsEnabled: true,
											downloadPath: directory,
										})
										await evaluate(
											`${old}.querySelector('[aria-label="Download result.html"]').click()`,
										)
										await until(() => complete, "Chrome to finish writing the original output")
										stopListening()
										const downloaded = await readFile(join(directory, "result.html"), "utf8")
										expect(downloaded).toBe(original)
										expect(Buffer.from(await owner.files.content(file.id)).toString()).toBe(
											original,
										)
										await owner.files.delete(file.id)
										await click("Refresh history")
										await until(
											() =>
												evaluate<boolean>(
													`Boolean(${old}) && ${old}.querySelector('ul, a, button, pre') === null`,
												),
											"the retained capture with its deleted file and preview removed",
										)
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('[aria-label="Output capture from turn ${lastTurn}"] a')?.getAttribute('href') === ${JSON.stringify("/sessions/new?file=" + latest.id)}`,
												),
											"the latest replacement remains usable",
										)
										expect(Buffer.from(await owner.files.content(latest.id)).toString()).toBe(
											newest,
										)
										await owner.files.delete(latest.id)
										await click("Refresh history")
										await until(
											() =>
												evaluate<boolean>(`(() => {
													const files = document.querySelector('section[aria-label="Files"]');
													const transcript = document.querySelector('[aria-label="Session transcript"]');
													return files?.innerText.includes('No saved files are available.')
														&& ![...(transcript?.querySelectorAll('button') ?? [])]
															.some(button => button.textContent.trim() === "View files")
														&& Boolean(document.querySelector('[aria-label="Output capture from turn 2"] [aria-label="Download result.html"]'));
												})()`),
											"the latest shortcut is removed while the older capture remains downloadable",
										)
										expect(Buffer.from(await owner.files.content(laterFile.id)).toString()).toBe(
											replacement,
										)
										const filePath = `/files?filename=result.html&file=${laterFile.id}`
										checkingSource = true
										await send("Page.navigate", { url: origin + filePath })
										const since = transcriptPages.length
										await until(
											() =>
												evaluate<boolean>(`(() => {
													const source = Array.from(document.querySelectorAll('[aria-label="File details"] a'))
														.find(link => link.textContent.trim() === "Session · Turn 2");
													if (!source) return false;
													source.click();
													return true;
												})()`),
											"the saved File's producing turn link",
										)
										const producingTurn = 'section[aria-label="Turn 2 activity"]'
										const focusProducingTurn = () =>
											until(
												() =>
													evaluate<boolean>(`(() => {
														const turn = document.querySelector(${JSON.stringify(producingTurn)});
														const visible = turn?.getBoundingClientRect();
														return new URLSearchParams(location.search).get("turn") === "2"
															&& turn !== null && turn.contains(document.activeElement)
															&& visible.top < innerHeight && visible.bottom > 0;
													})()`),
												"visible, focused activity for the File's older producing turn",
											)
										await focusProducingTurn()
										expect(transcriptPages.slice(since).some((cursor) => cursor !== null)).toBe(
											true,
										)
										await send("Page.reload")
										await focusProducingTurn()
										await until(
											() =>
												evaluate<boolean>(`(() => {
													const back = Array.from(document.querySelectorAll('main a'))
														.find(link => link.getAttribute("href") === ${JSON.stringify(filePath)});
													if (!back) return false;
													back.click();
													return true;
												})()`),
											"the return link to the same filtered File detail",
										)
										await until(
											() =>
												evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(filePath)}
													&& document.querySelector('[aria-label="File details"] h2')?.textContent === "result.html"`),
											"the original File after returning from its producing turn",
										)

										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: false,
										})
										await send("Page.navigate", { url: origin + "/sessions/" + session.id })
										await click("Output history")
										await contains("Turn 2 · Saved")
										expect(
											await evaluate<number>("document.documentElement.scrollWidth"),
										).toBeLessThanOrEqual(390)
										await until(
											() =>
												evaluate<boolean>(`(() => {
													const capture = document.querySelector('[aria-label="Output capture from turn 2"]');
													const action = capture?.querySelector('a[aria-label="Use in new automation: result.html"]');
													if (!action) return false;
													action.click(); return true;
												})()`),
											"the older capture's Use in new automation action",
											5000,
										)
										await contains("New automation")
										expect(
											await evaluate<string>("new URLSearchParams(location.search).get('file')"),
										).toBe(laterFile.id)
										const name = "Review an earlier build"
										const task = "Summarize the attached build status page."
										await fill("#automation-name", name)
										await fill("#automation-message", task)
										await click("Create automation")
										const automation = await until(
											async () =>
												(await owner.automations.list()).data.find((item) => item.name === name),
											"the Automation reviewing the older build",
										)
										const mounted = { type: "file", file_id: laterFile.id }
										expect(await owner.automations.retrieve(automation.id)).toMatchObject({
											resources: [mounted],
											initial_events: [
												{ type: "user.message", content: [{ type: "text", text: task }] },
											],
										})
										await click("Run now")
										const runSession = await until(
											async () =>
												(await owner.automations.runs.list(automation.id)).data[0]?.session_id,
											"the resulting Automation run",
										)
										expect((await owner.sessions.retrieve(runSession)).resources).toMatchObject([
											mounted,
										])
										expect(Buffer.from(await owner.files.content(laterFile.id)).toString()).toBe(
											replacement,
										)
									}),
								TEST_API_KEY,
							)
						} finally {
							await owner.close()
						}
					})
				}).pipe(Effect.provide(world.layer), Effect.scoped),
			)
		} finally {
			await world.closeAll()
			await rm(directory, { recursive: true, force: true })
		}
	},
)
