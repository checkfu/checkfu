import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import {
	enterDashboardKey,
	reserveVerticalScrollGutter,
	until,
	withChrome,
} from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"authors a Skill in the dashboard, recovers one save, and starts a Session with its pinned version",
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
					try {
						await owner.agents.create({ name: "Reading helper", model: "gpt-4o-mini" })
						await owner.environments.create({ name: "Reading room" })
						const name = "reading-review"
						const description = 'Review: use the "reading list" and keep # tags.'
						const instructions = "## Instructions\n\nKeep the original reading order."
						const draft = { name, description, instructions }
						const keys: Array<string | null> = []
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/artifacts") {
								return apiFetch(request)
							}
							keys.push(request.headers.get("idempotency-key"))
							if (keys.length === 1) {
								const response = await apiFetch(request)
								expect(response.status).toBe(201)
								await response.body?.cancel()
								return Response.json(
									{
										error: {
											type: "upstream_error",
											message: "The Skill save could not be confirmed.",
										},
									},
									{ status: 503 },
								)
							}
							if (keys.length === 2) {
								return new Response(null, { status: 401 })
							}
							return apiFetch(request)
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, fill, text } = connectionControls(browser)
								const reviewExit = async () => {
									await click("Artifacts", "main a")
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector('dialog:modal')?.textContent.includes('Leave without saving?') === true`,
											),
										"the Skill draft discard warning",
										5000,
									)
								}
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: origin + "/artifacts" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("New skill", "a")
								await text("Create skill")
								await fill("#skill-instructions", "This draft should be discarded.")
								await reviewExit()
								await click("Discard and leave")
								await click("New skill", "a")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('#skill-instructions')?.value === ''`,
										),
									"a fresh Skill editor after discarding the first draft",
								)
								const visibleLines = await until(
									() =>
										evaluate<number | undefined>(`(() => {
										const field = document.querySelector('#skill-instructions');
										if (!field) return;
										const style = getComputedStyle(field);
										return (field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / parseFloat(style.lineHeight);
									})()`),
									"the rendered instruction editor",
								)
								expect(visibleLines).toBeGreaterThanOrEqual(8)
								await fill("#skill-name", "Bad name--")
								await fill("#skill-description", description)
								await fill("#skill-instructions", instructions)
								await text("Use lowercase letters, numbers, and single hyphens.")
								expect(
									await evaluate<boolean>(
										"document.querySelector('main button[type=submit]')?.disabled",
									),
								).toBe(true)
								expect(keys).toEqual([])
								await fill("#skill-name", name)
								await reviewExit()
								await click("Keep editing")
								expect(
									await evaluate(`Object.fromEntries(['name', 'description', 'instructions'].map(
									field => [field, document.querySelector('#skill-' + field)?.value],
								))`),
								).toEqual(draft)
								expect((await owner.artifacts.list()).data).toEqual([])
								await click("Create skill")
								await text("The Skill save could not be confirmed.")
								expect(
									(await owner.artifacts.list()).data.map((artifact) => artifact.name),
								).toEqual([name])
								await click("Create skill")
								await fill("#skill-sign-in-key", TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const draft = ${JSON.stringify(draft)}
										return Object.entries(draft).every(([field, value]) =>
											document.querySelector("#skill-" + field)?.value === value
										) && document.activeElement?.textContent.trim() === "Create skill"
									})()`),
									"the intact Skill draft and save focus after renewing sign-in",
								)
								await click("Create skill")
								await text(name + " (v1)")
								await text("Keep the original reading order.")
								const {
									data: [artifact, ...duplicates],
								} = await owner.artifacts.list()
								assert.ok(artifact)
								expect(duplicates).toEqual([])
								expect(artifact).toMatchObject({ name, version: 1, publication: null })
								const file = await owner.artifacts.versions.file(artifact.id, 1, {
									file: "SKILL.md",
								})
								expect(file).toMatchObject({ content_type: "text/markdown" })
								expect(file.content).toBe(
									`---\nname: "reading-review"\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions}`,
								)
								const viewport = await reserveVerticalScrollGutter(browser)
								expect(viewport.scroll).toBeLessThanOrEqual(viewport.client)
								expect(
									await owner.artifacts.inspectSkill(artifact.id, { version: 1 }),
								).toMatchObject({
									ok: true,
									name,
									description,
									version: 1,
								})
								expect(keys).toHaveLength(3)
								expect(keys[0]).toBeTruthy()
								expect([...new Set(keys)]).toEqual([keys[0]])
								await click("Use as skill in a new session", "a")
								await until(
									() =>
										evaluate<boolean>(`location.pathname === "/sessions/new" &&
										[...document.querySelectorAll('main select')].some(select =>
											select.value === ${JSON.stringify(artifact.id)} &&
											select.selectedOptions[0]?.textContent.includes('(v1)'))`),
									"the new Skill pinned in the Session draft",
								)
								const task = "Review the reading list."
								await fill("#session-task", task)
								await click("Start session")
								const admitted = await until(
									async () => (await owner.sessions.list()).data[0],
									"the saved Session",
								)
								expect((await owner.sessions.retrieve(admitted.id)).resources).toEqual([
									expect.objectContaining({ type: "skill", artifact_id: artifact.id, version: 1 }),
								])
								await until(
									() =>
										evaluate<boolean>(`location.pathname === ${JSON.stringify("/sessions/" + admitted.id)} &&
										document.querySelector('[aria-label="Session transcript"]')?.innerText.includes(${JSON.stringify("Echo: " + task)})`),
									"the reply in the Session using the authored Skill",
								)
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
