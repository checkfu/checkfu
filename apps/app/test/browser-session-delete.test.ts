import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startToolPauseFixture, toolPauseExample } from "../../api/test/workerd/ToolPauseFixture.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"confirms permanent Session deletion and recovers a lost response from the archived history",
	{ tags: ["acceptance"], timeout: 240_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const fixture = await startToolPauseFixture(signal)
		const owner = new Checkfu({
			dangerouslyAllowBrowser: true,
			baseURL: fixture.baseUrl,
			apiKey: TEST_API_KEY,
		})
		try {
			const settings = { agent: fixture.agentId, environment_id: fixture.environmentId }
			const title = "Finished reading list"
			const session = await owner.sessions.create({ ...settings, title })
			const retained = await owner.sessions.create({
				...settings,
				title: "Tomorrow’s reading list",
			})
			const history = "/sessions?include_archived=true"
			const path = `/sessions/${session.id}`
			await owner.sessions.events.send(session.id, {
				events: [
					{ type: "user.message", content: [{ type: "text", text: toolPauseExample.setup }] },
				],
			})
			await fixture.waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === 1,
			)
			await owner.sessions.archive(session.id)
			const requests: Array<number> = []
			const proxy: typeof fetch = async (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				const forward = () => fetch(new Request(fixture.baseUrl + pathname + search, request))
				if (request.method !== "DELETE" || pathname !== `/v1${path}`) {
					return forward()
				}
				if (requests.length === 0) {
					requests.push(401)
					return new Response(null, { status: 401 })
				}
				if (requests.length === 1) {
					requests.push(503)
					return Response.json(
						{ error: { message: "Session erasure is still running." } },
						{ status: 503 },
					)
				}
				const response = await forward()
				requests.push(response.status)
				if (requests.length === 3) {
					await response.body?.cancel()
					return Response.json(
						{ error: { message: "Deletion could not be confirmed." } },
						{ status: 503 },
					)
				}
				return response
			}
			await withDashboard(
				proxy,
				(origin) =>
					withChrome(chrome, async (browser) => {
						const { send, evaluate } = browser
						const { click, fill, text } = connectionControls(browser)
						await send("Emulation.setDeviceMetricsOverride", {
							width: 390,
							height: 844,
							deviceScaleFactor: 1,
							mobile: false,
						})
						await send("Page.navigate", { url: origin + history })
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						await click(title, '[aria-label="Session results"] a')
						await text(toolPauseExample.setupReply)
						await click("Session details")
						await click("Delete session")
						await text("Saved files remain in Files.")
						await until(
							() => evaluate<boolean>("document.activeElement?.textContent.trim() === 'Cancel'"),
							"initial focus on Cancel",
						)
						await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" })
						await until(
							() =>
								evaluate<boolean>(
									"document.activeElement?.textContent.trim() === 'Delete session'",
								),
							"return to the Delete session button",
						)
						expect(requests).toEqual([])
						await click("Delete session")
						await click("Delete permanently")
						await fill("#session-delete-sign-in-key", TEST_API_KEY)
						await click("Sign in")
						await text("Delete permanently")
						expect(requests).toEqual([401])
						await click("Delete permanently")
						await text("Session erasure is still running.")
						expect(await owner.sessions.retrieve(session.id)).toMatchObject({ title })
						await click("Delete permanently")
						await text("Deletion could not be confirmed.")
						await expect(owner.sessions.retrieve(session.id)).rejects.toMatchObject({ status: 404 })
						await click("Delete permanently")
						await until(
							() =>
								evaluate<boolean>(
									`(() => {
										const list = document.querySelector('[aria-label="Session results"]')?.innerText ?? '';
										return location.pathname + location.search === ${JSON.stringify(history)} &&
											list.includes('Tomorrow’s reading list') && !list.includes(${JSON.stringify(title)});
									})()`,
								),
							"the filtered history to refresh without the deleted Session",
						)
						expect(requests).toEqual([401, 503, 200, 404])
						await expect(owner.sessions.events.list(session.id)).rejects.toMatchObject({
							status: 404,
						})
						expect(
							(await owner.sessions.list({ include_archived: true })).data.map(({ id }) => id),
						).toEqual([retained.id])
						await send("Page.navigate", { url: origin + path })
						await text("Session not found")
						expect(
							await evaluate<boolean>(
								`document.body.innerText.includes(${JSON.stringify(toolPauseExample.setupReply)})`,
							),
						).toBe(false)
					}),
				TEST_API_KEY,
			)
		} finally {
			await owner.close()
			await fixture.close()
		}
	},
)
