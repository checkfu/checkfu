import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const decodeFile = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))

it.skipIf(!required && !chrome)(
	"returns from a Session draft and saved Session to the exact filtered File preview",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the File and Session journey.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						await owner.agents.create({ name: "Reading room reviewer", model: "fixture" })
						await owner.environments.create({ name: "Reading room" })
						const filename = "Café %_!.csv"
						const filter = "cafe\u0301 %_!"
						const contents = "title,status\nField Notes,reading\n"
						const uploaded = await apiFetch(
							`https://api.test/v1/files?${new URLSearchParams({ filename, content_type: "text/plain" })}`,
							{
								method: "POST",
								headers: {
									authorization: `Bearer ${TEST_API_KEY}`,
									"content-length": String(Buffer.byteLength(contents)),
								},
								body: contents,
							},
						)
						assert.equal(uploaded.status, 201)
						const file = decodeFile(await uploaded.json())
						const from = "/files?" + new URLSearchParams({ filename: filter, file: file.id })
						const draft = "/sessions/new?" + new URLSearchParams({ file: file.id, from })
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const controls = connectionControls(browser)
								await send("Page.navigate", { url: origin + "/files" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await controls.click("Sign in")
								const search = "#file-library-search"
								await controls.fill(search, filter)
								await controls.click("Search", "main button")
								await openDashboardLink(evaluate, from)
								const preview = () =>
									until(
										() =>
											evaluate<boolean>(`location.href === ${JSON.stringify(origin + from)} &&
												document.querySelector(${JSON.stringify(search)})?.value === ${JSON.stringify(filter)} &&
												document.querySelector('[aria-label="File details"] pre')?.textContent === ${JSON.stringify(contents)}`),
										"the exact selected File and filename search",
									)
								const backToFile = () =>
									controls.click("Files", 'main nav[aria-label="Breadcrumb"] a')
								await preview()
								await openDashboardLink(evaluate, draft)
								await controls.text(filename + " · read-only")
								await backToFile()
								await preview()
								await openDashboardLink(evaluate, draft)
								await controls.text(filename + " · read-only")
								await controls.click("Start session")
								const session = await until(
									async () => (await owner.sessions.list()).data[0],
									"the saved Session",
								)
								expect((await owner.sessions.retrieve(session.id)).resources).toEqual([
									expect.objectContaining({ type: "file", file_id: file.id }),
								])
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/sessions/" + session.id)} && !!document.querySelector('[aria-label="Session transcript"]')`,
										),
									"the saved Session transcript",
								)
								await backToFile()
								await preview()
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
