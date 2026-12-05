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
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"keeps the file saved by an Automation run after other runs and later Session turns",
	{ timeout: 85_000, tags: ["acceptance", "browser-automation-run-files"] },
	async () => {
		assert.ok(chrome)
		let finish = Promise.withResolvers<void>()
		let running = Promise.withResolvers<void>()
		const world = makePiDurableTestLayer(async (model) => {
			running.resolve()
			await finish.promise
			return makeAssistantReply(model, null, "The report is saved.", 4, 2)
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
							baseUrl: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const agent = await owner.waitForPending(
								await owner.agents.create({ name: "Reading reviewer", model: "gpt-4o-mini" }),
							)
							const environment = await owner.waitForPending(
								await owner.environments.create({ name: "Reading room" }),
							)
							const automation = await owner.waitForPending(
								await owner.automations.create(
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
								),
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
								expect(new TextDecoder().decode(await owner.files.content(file.id))).toBe(text)
								return file
							}
							const outputsRead: Array<URL> = []
							const browserFetch: typeof fetch = (input, init) => {
								const request = new Request(input, init)
								const url = new URL(request.url)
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
										const preview = async (id: string, text: string) => {
											await click(`${panel}[open] [aria-label="Preview report.txt"]`)
											const contents = await until(
												() =>
													evaluate<string>(`document.querySelector('${panel} pre')?.textContent`),
												"the saved report preview",
											)
											expect(contents).toBe(text)
											expect(
												await evaluate<string>(
													`document.querySelector('${panel} a')?.getAttribute('href')`,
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
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('[aria-label="Session status"] [role="status"]')?.textContent === "Running"`,
												),
											"the active first run",
										)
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

										finish = Promise.withResolvers<void>()
										running = Promise.withResolvers<void>()
										const second = await owner.automations.run(automation.id, {
											idempotencyKey: "write-second-report",
										})
										assert.ok(second.session_id && second.session_id !== first.session_id)
										const secondText = "Second reading report, from the afternoon run."
										await running.promise
										const secondFile = await save(second.session_id, secondText)
										expect(secondFile.id).not.toBe(firstFile.id)

										await click(`main a[href="/automations/${automation.id}"]`)
										await click(`main a[href="${runPath(second.run)}"]`)
										await click(`${panel}:not([open]) summary`)
										await preview(secondFile.id, secondText)
										await click(`main a[href="/automations/${automation.id}"]`)
										await click(`main a[href="${firstPath}"]`)
										await click(`${panel}:not([open]) summary`)
										await preview(firstFile.id, firstText)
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
