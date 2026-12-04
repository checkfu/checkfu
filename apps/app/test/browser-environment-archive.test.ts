import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"archives only a reviewed Environment revision once its dependent Automation has moved",
	{ timeout: 60_000, tags: ["acceptance", "browser-environment-archive"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const environment = await owner.waitForPending(
							await owner.environments.create({ name: "Reading room workspace" }),
						)
						const replacement = await owner.waitForPending(
							await owner.environments.create({ name: "Review workspace" }),
						)
						const agent = await owner.waitForPending(
							await owner.agents.create({ name: "Reading list assistant", model: "gpt-4o-mini" }),
						)
						const oldSession = await owner.waitForPending(
							await owner.sessions.create({
								agent: agent.id,
								environment_id: environment.id,
								title: "Previous reading review",
							}),
						)
						const automation = await owner.waitForPending(
							await owner.automations.create(
								{
									name: "Reading list review",
									agent: { type: "agent", id: agent.id, version: agent.version },
									environment_id: environment.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Review the reading list." }],
										},
									],
								},
								{ idempotencyKey: "reading-list-archive-dependency" },
							),
						)
						const paused = await owner.waitForPending(await owner.automations.pause(automation.id))
						const path = "/environments/" + environment.id
						const archiveRequests: Array<{ version: string | null; status: number }> = []
						await withDashboard(
							async (input, init) => {
								const request = new Request(input, init)
								const response = await apiFetch(request)
								const url = new URL(request.url)
								if (request.method === "POST" && url.pathname === "/v1" + path + "/archive") {
									archiveRequests.push({
										version: url.searchParams.get("version"),
										status: response.status,
									})
								}
								return response
							},
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate } = browser
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: false,
									})
									const see = (text: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.querySelector('main')?.innerText.includes(${JSON.stringify(text)})`,
												),
											text,
										)
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button => {
												if (button.matches(':disabled') || !button.getClientRects().length ||
													button.textContent.trim() !== ${JSON.stringify(label)}) return false
												button.click()
												return true
											})`),
											label,
										)
									const focused = (label: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.activeElement?.textContent.trim() === ${JSON.stringify(label)}`,
												),
											`focus on ${label}`,
										)
									const review = async (name: string, version: number) => {
										await click("Archive")
										await see(`Archive ${name} (v${version})?`)
										await focused("Cancel")
									}
									await send("Page.navigate", { url: origin + path })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await review(environment.name, environment.version)
									await see("New Sessions will need a different Environment.")
									expect(archiveRequests).toEqual([])
									expect(
										await evaluate<boolean>("document.documentElement.scrollWidth === innerWidth"),
									).toBe(true)
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key: "Escape",
										code: "Escape",
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyUp",
										key: "Escape",
										code: "Escape",
									})
									await focused("Archive")
									expect(archiveRequests).toEqual([])
									expect((await owner.environments.retrieve(environment.id)).archived_at).toBeNull()

									await review(environment.name, environment.version)
									const updated = await owner.waitForPending(
										await owner.environments.update(environment.id, {
											name: "Reading room with private access",
											version: environment.version,
										}),
									)
									await click("Archive environment")
									await see("Environment version does not match")
									await see(updated.name)
									expect(archiveRequests).toEqual([
										{ version: String(environment.version), status: 409 },
									])
									expect(await owner.environments.retrieve(environment.id)).toEqual(updated)

									await review(updated.name, updated.version)
									await click("Archive environment")
									await see(`Automation ${automation.id} still references this resource.`)
									expect(archiveRequests.at(-1)).toEqual({
										version: String(updated.version),
										status: 409,
									})
									expect(await owner.environments.retrieve(environment.id)).toEqual(updated)
									const moved = await owner.waitForPending(
										await owner.automations.update(automation.id, {
											revision: paused.revision,
											environment_id: replacement.id,
										}),
									)
									await review(updated.name, updated.version)
									await click("Archive environment")
									await see("Archived")
									expect(archiveRequests).toEqual([
										{ version: String(environment.version), status: 409 },
										{ version: String(updated.version), status: 409 },
										{ version: String(updated.version), status: 200 },
									])
									const archived = await owner.environments.retrieve(environment.id)
									expect(archived.archived_at).not.toBeNull()
									expect(archived.version).toBe(updated.version)
									expect(await owner.sessions.retrieve(oldSession.id)).toEqual(oldSession)
									expect(await owner.automations.retrieve(automation.id)).toEqual(moved)
									expect(moved).toMatchObject({ environment_id: replacement.id, status: "paused" })
									expect(
										await evaluate<boolean>(
											`[...document.querySelectorAll('main a')].some(link => link.textContent.trim() === 'Start session')`,
										),
									).toBe(false)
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
