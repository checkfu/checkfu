import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"attaches and detaches saved files on the same Session and keeps a conflicting draft",
	{ tags: ["acceptance"], timeout: 75_000 },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const model = "fixture-model"
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === model),
				)
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await client.agents.create({ name: "Reading room assistant", model })
						const environment = await client.environments.create({ name: "Reading room" })
						const session = await client.sessions.create({
							agent: agent.id,
							environment_id: environment.id,
							title: "Reading room handoff",
						})
						const upload = async (filename: string, bytes: Uint8Array<ArrayBuffer>) => {
							const response = await apiFetch(
								`https://api.test/v1/files?${new URLSearchParams({ filename })}`,
								{
									method: "POST",
									headers: {
										authorization: `Bearer ${TEST_API_KEY}`,
										"content-type": "text/plain",
										"content-length": String(bytes.byteLength),
									},
									body: bytes,
								},
							)
							expect(response.status).toBe(201)
							const { id } = (await response.json()) as { readonly id: string }
							return until(
								async () =>
									(await client.files.list({ filename })).data.find((saved) => saved.id === id),
								`the projected File ${filename}`,
							)
						}
						const bytes = new TextEncoder().encode("Return the signed checkout form.\n")
						const notes = await upload("Checkout notes.txt", bytes)
						const schedule = await upload(
							"Evening schedule.txt",
							new TextEncoder().encode("Close at six.\n"),
						)
						const mount = "/mnt/session/uploads/handoff/notes.txt"
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { choose, click, fill, text } = connectionControls(browser)
								const path = `/sessions/${session.id}`
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: origin + path })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Resources (0)", "summary")
								await click("Attach file")
								await until(
									() =>
										evaluate<boolean>(
											"document.activeElement?.id === 'session-attach-file-search'",
										),
									"keyboard focus entering the file picker",
								)
								await fill("#session-attach-file-search", "Checkout")
								await choose("session-attach-file", notes.id)
								await fill("#session-attach-file-path", "handoff/notes.txt")
								await click("Attach file")
								await text("Attached Checkout notes.txt.")
								await text(mount)
								const [attached] = (await client.sessions.resources.list(session.id)).data
								expect(attached).toMatchObject({ file_id: notes.id, mount_path: mount })

								await click("Attach file")
								await fill("#session-attach-file-search", "Evening")
								await choose("session-attach-file", schedule.id)
								await fill("#session-attach-file-path", "handoff/notes.txt")
								await click("Attach file")
								await until(
									() =>
										evaluate<boolean>(
											`Boolean(document.querySelector('[aria-label="Session resources"] [role="alert"]'))`,
										),
									"the duplicate mount refusal in the attachment form",
								)
								expect(
									await evaluate<string>("document.querySelector('#session-attach-file')?.value"),
								).toBe(schedule.id)
								expect((await client.sessions.resources.list(session.id)).data).toEqual([attached])

								await fill("#session-attach-file-path", "handoff/evening.txt")
								await click("Attach file")
								await text("Attached Evening schedule.txt.")
								await click(`Detach ${mount}`)
								await text(`Detached ${mount}. The file is still in Files.`)
								await text("Resources (1)")
								expect(
									await evaluate<boolean>(
										"document.documentElement.scrollWidth <= window.innerWidth",
									),
								).toBe(true)
								expect((await client.sessions.resources.list(session.id)).data).toEqual([
									expect.objectContaining({
										file_id: schedule.id,
										mount_path: "/mnt/session/uploads/handoff/evening.txt",
									}),
								])
								expect(await client.files.bytes(notes.id)).toEqual(bytes)
								expect(await evaluate<string>("location.pathname")).toBe(path)
								expect((await client.sessions.list()).data.map(({ id }) => id)).toEqual([
									session.id,
								])
							}),
						)
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
