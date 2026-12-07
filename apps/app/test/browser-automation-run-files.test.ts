import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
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
	"recovers an Automation run's original task, reply and file through sign-in",
	{ timeout: 85_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		let finish = Promise.withResolvers<void>()
		let running = Promise.withResolvers<void>()
		let replyText = "The first reading report is ready."
		const world = makePiDurableTestLayer(async (model) => {
			const reply = replyText
			running.resolve()
			await finish.promise
			return makeAssistantReply(model, null, reply, 4, 2)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const api = yield* makeApiHandler
					const runWithApi = Effect.runPromiseWith(yield* Effect.context<never>())
					yield* Effect.promise(async () => {
						const apiFetch: typeof fetch = (input, init) => {
							const request = new Request(input, init)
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
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const agent = await owner.agents.create({
								name: "Reading reviewer",
								model: "gpt-4o-mini",
							})
							const environment = await owner.environments.create({ name: "Reading room" })
							const automation = await owner.automations.create(
								{
									name: "Write a reading report",
									agent: agent.id,
									environment_id: environment.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Write the reading report." }],
										},
									],
								},
								{ idempotencyKey: "reading-report" },
							)
							const first = await owner.automations.run(automation.id, {
								idempotencyKey: "write-first-report",
							})
							assert.ok(first.session_id)
							const runPath = (run: number) => `/automations/${automation.id}/runs/${run}`
							const save = async (session: string, text: string, turn = 1) => {
								world.workspaceFiles(session).set("/mnt/session/outputs/report.txt", text)
								finish.resolve()
								const output = await until(async () => {
									const latest = await owner.sessions.outputs.retrieve(session)
									return latest.status === "saved" && latest.turn === turn ? latest : undefined
								}, "the independently recorded file")
								const [file] = output.files
								assert.ok(file)
								expect(file.origin).toMatchObject({
									type: "session",
									session_id: session,
									turn,
									path: "report.txt",
								})
								expect(new TextDecoder().decode(await owner.files.bytes(file.id))).toBe(text)
								return file
							}
							const outputsRead: Array<URL> = []
							let rejectReply = false
							const browserFetch: typeof fetch = (input, init) => {
								const request = new Request(input, init)
								const url = new URL(request.url)
								if (
									rejectReply &&
									request.method === "GET" &&
									url.pathname === `/v1/sessions/${first.session_id}/events` &&
									url.searchParams.getAll("types").includes("agent.message") &&
									url.searchParams.get("limit") === "1"
								) {
									return Promise.resolve(new Response(null, { status: 401 }))
								}
								if (request.method === "GET" && /\/outputs(?:\/history)?$/.test(url.pathname)) {
									outputsRead.push(url)
								}
								return apiFetch(request)
							}
							await withDashboard(
								browserFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { evaluate, send } = browser
										const firstPath = runPath(first.run)
										const panel = 'details[aria-label="Saved run files"]'
										const click = (locator: string) =>
											until(
												() =>
													evaluate<boolean>(`(() => {
										const control = document.querySelector(${JSON.stringify(locator)})
										if (!control || control.disabled) return false
										control.click()
										return true
									})()`),
												locator,
											)
										const preview = async (id: string, text: string, disclosure = panel) => {
											await click(`${disclosure}[open] [aria-label="Preview report.txt"]`)
											const contents = await until(
												() =>
													evaluate<string>(
														`document.querySelector('${disclosure} pre')?.textContent`,
													),
												"the saved report preview",
											)
											expect(contents).toBe(text)
											expect(
												await evaluate<string>(
													`document.querySelector('${disclosure} a[aria-label="Use in new session: report.txt"]')?.getAttribute('href')`,
												),
											).toBe("/sessions/new?file=" + id)
										}
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: true,
										})
										await send("Page.navigate", { url: origin + firstPath })
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("button[type=submit]")
										let reloaded = false
										await until(async () => {
											const outcome = await evaluate<"running" | "reloading" | undefined>(`(() => {
												if (document.querySelector('[aria-label="Session status"] [role="status"]')?.textContent === "Running")
													return "running"
												if (${!reloaded}) {
													const reload = [...document.querySelectorAll("main button")].find(
														(button) => button.textContent.trim() === "Reload page",
													)
													if (reload) {
														reload.click()
														return "reloading"
													}
												}
											})()`)
											reloaded ||= outcome === "reloading"
											return outcome === "running"
										}, "the active first run")
										expect(outputsRead).toEqual([])
										const documentAge = await evaluate<number>("performance.timeOrigin")
										await click(`${panel}:not([open]) summary`)
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('${panel}[open]')?.textContent.includes("No files saved yet.")`,
												),
											"the pending first output",
										)
										const firstText = "First reading report, from the morning run."
										const firstFile = await save(first.session_id, firstText)
										await preview(firstFile.id, firstText)
										expect(await evaluate<number>("performance.timeOrigin")).toBe(documentAge)
										expect(await evaluate<string>("location.pathname")).toBe(firstPath)

										finish = Promise.withResolvers<void>()
										running = Promise.withResolvers<void>()
										replyText = "The follow-up changes are ready."
										await owner.sessions.events.send(first.session_id, {
											events: [
												{
													type: "user.message",
													content: [{ type: "text", text: "Revise the reading report." }],
												},
											],
										})
										await running.promise
										const revision = await save(
											first.session_id,
											"Separate report saved by the follow-up.",
											2,
										)
										expect(revision.id).not.toBe(firstFile.id)
										const captures = await owner.sessions.outputs.history(first.session_id)
										expect(captures.data.map(({ turn, files }) => [turn, files[0]?.id])).toEqual([
											[1, firstFile.id],
											[2, revision.id],
										])

										const latest = await owner.automations.retrieve(automation.id)
										await owner.automations.update(automation.id, {
											revision: latest.revision,
											initial_events: [
												{
													type: "user.message",
													content: [{ type: "text", text: "Write the afternoon report." }],
												},
											],
										})
										finish = Promise.withResolvers<void>()
										running = Promise.withResolvers<void>()
										replyText = "The afternoon report is ready."
										const second = await owner.automations.run(automation.id, {
											idempotencyKey: "write-second-report",
										})
										assert.ok(second.session_id && second.session_id !== first.session_id)
										const secondText = "Second reading report, from the afternoon run."
										await running.promise
										const secondFile = await save(second.session_id, secondText)
										expect(secondFile.id).not.toBe(firstFile.id)

										await click(
											`main a[href="/automations/${automation.id}#run-history-${first.run}"]`,
										)
										await click(`main a[href="${runPath(second.run)}"]`)
										await click(`${panel}:not([open]) summary`)
										await preview(secondFile.id, secondText)
										rejectReply = true
										await click(
											`main a[href="/automations/${automation.id}#run-history-${second.run}"]`,
										)
										await click(`main a[href="${firstPath}"]`)
										const reply = '[aria-label="Task reply"]'
										const task = 'details[aria-label="Original task"]'
										const error = (section: string) =>
											until(
												() =>
													evaluate<boolean>(
														`document.querySelector('${section} [role="alert"]') !== null`,
													),
												"the protected read error in " + section,
											)
										await error(reply)
										const reopenedAt = await evaluate<number>("performance.timeOrigin")
										expect(
											await evaluate<number>(
												'fetch("/auth/sign-out", { method: "POST" }).then(response => response.status)',
											),
										).toBe(204)
										await click(`${task}:not([open]) summary`)
										await click(`${panel}:not([open]) summary`)
										await error(task)
										await error(panel)
										const recoveryLink = (section: string) =>
											`${section} [role="alert"] a[href="/sign-in"]`
										for (const section of [reply, task, panel]) {
											await until(
												() =>
													evaluate<boolean>(
														`document.querySelector('${recoveryLink(section)}[target="_blank"][rel="noopener"]') !== null`,
													),
												"sign-in in a new tab from " + section,
											)
										}
										expect(
											await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
										).toBe(true)
										await until(
											() =>
												evaluate<boolean>(`(() => {
													const link = document.querySelector(${JSON.stringify(recoveryLink(panel))})
													if (!link) return false
													link.focus()
													return document.activeElement === link
												})()`),
											"focus on the saved files sign-in link",
										)
										await send("Input.dispatchKeyEvent", {
											type: "keyDown",
											key: "Enter",
											code: "Enter",
											windowsVirtualKeyCode: 13,
											text: "\r",
										})
										await send("Input.dispatchKeyEvent", {
											type: "keyUp",
											key: "Enter",
											code: "Enter",
											windowsVirtualKeyCode: 13,
										})
										const login = await browser.waitForTab(origin + "/sign-in")
										await enterDashboardKey(login, TEST_API_KEY)
										await connectionControls(login).click("Sign in")
										await until(
											() => login.evaluate<boolean>('location.pathname === "/sessions"'),
											"sign-in has completed",
										)
										rejectReply = false
										await send("Page.bringToFront")
										const retry = (section: string, label: string) =>
											evaluate<boolean>(`[...document.querySelectorAll('${section} button')].some(button => {
												if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false
												button.click()
												return true
											})`)
										await retry(reply, "Retry reply")
										await retry(task, "Retry original task")
										await retry(panel, "Retry files")
										await until(
											() =>
												evaluate<boolean>(`document.querySelector('${task}[open]')?.innerText.includes("Write the reading report.") &&
													document.querySelector('${reply}')?.innerText.includes("The first reading report is ready.")`),
											"the first run's exact original task and reply",
										)
										await preview(firstFile.id, firstText)
										expect(await evaluate<number>("performance.timeOrigin")).toBe(reopenedAt)
										expect(await evaluate<string>("location.pathname")).toBe(firstPath)
										expect(
											(await owner.automations.runs.list(automation.id)).data
												.map(({ run }) => run)
												.toSorted((left, right) => left - right),
										).toEqual([first.run, second.run])
										expect(new Set(outputsRead.map(({ pathname }) => pathname))).toEqual(
											new Set([
												`/v1/sessions/${first.session_id}/outputs/history`,
												`/v1/sessions/${second.session_id}/outputs/history`,
											]),
										)
										for (const { searchParams } of outputsRead) {
											expect(searchParams.get("order")).toBe("asc")
											expect(searchParams.get("limit")).toBe("1")
										}

										const workflow = await owner.automations.create(
											{
												name: "Compile a reading report",
												agent: agent.id,
												environment_id: environment.id,
												initial_events: [
													{
														type: "user.message",
														content: [{ type: "text", text: "Compile the reading report." }],
													},
												],
												start: "draft",
												nodes: {
													draft: {
														type: "agent",
														then: { done: "finish", error: null, needs_action: null },
													},
													finish: { type: "end", result: "Report compiled" },
												},
											},
											{ idempotencyKey: "compile-reading-report" },
										)
										finish = Promise.withResolvers<void>()
										running = Promise.withResolvers<void>()
										const receipt = await owner.automations.run(workflow.id)
										assert.ok(receipt.session_id)
										await running.promise
										const stepSession = `${receipt.session_id}_draft`
										const stepText = "Reading report from the workflow draft step."
										const stepFile = await save(stepSession, stepText)
										const completed = await until(async () => {
											const run = await owner.automationRuns.retrieve(receipt.id)
											return run.status === "succeeded" ? run : undefined
										}, "the finished workflow")
										expect(completed.session_id).toBeNull()
										expect(completed.steps).toMatchObject([
											{ node: "draft", session_id: stepSession },
											{ node: "finish" },
										])
										await send("Page.navigate", {
											url: `${origin}/automations/${workflow.id}/runs/${receipt.run}`,
										})
										const stepPanel = 'details[aria-label="Saved files from draft"]'
										const stepOutputs = `/v1/sessions/${stepSession}/outputs`
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('${stepPanel}:not([open])') !== null`,
												),
											"the closed workflow step files",
										)
										expect(outputsRead.some(({ pathname }) => pathname === stepOutputs)).toBe(false)
										await click(`${stepPanel} summary`)
										await preview(stepFile.id, stepText, stepPanel)
										expect(outputsRead.some(({ pathname }) => pathname === stepOutputs)).toBe(true)
										const stepLibrary = `/files?session_id=${stepSession}`
										const browse = `${stepPanel} a[href=${JSON.stringify(stepLibrary)}]`
										expect(
											await evaluate<string>(
												`document.querySelector(${JSON.stringify(browse)})?.textContent.trim()`,
											),
										).toBe("Browse session files")
										await click(browse)
										await until(
											() =>
												evaluate<boolean>(`(() => {
												const files = [...document.querySelectorAll('table[aria-label="Saved Files"] a')].map(
													link => new URL(link.href).searchParams.get("file")
												).filter(Boolean)
												return location.pathname + location.search === ${JSON.stringify(stepLibrary)} &&
													files.length === 1 && files[0] === ${JSON.stringify(stepFile.id)}
											})()`),
											"the workflow step's scoped saved file in the library",
										)
									}),
								TEST_API_KEY,
							)
						} finally {
							finish.resolve()
							await owner.close()
						}
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)
