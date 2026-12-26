import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const decodeUploaded = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))
const decodeStore = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))

it.skipIf(!required && !chrome)(
	"opens the exact named Automation resources and surfaces a store that became unavailable",
	{ timeout: 85_000, tags: ["acceptance"] },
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
						const agent = await owner.agents.create({
							name: "Reading assistant",
							model: "gpt-4o-mini",
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const store = await owner.memoryStores.create({ name: "Reading group notes" })
						const bytes = new TextEncoder().encode("Field notes.")
						const upload = await apiFetch("https://api.test/v1/files?filename=field-notes.txt", {
							method: "POST",
							headers: {
								authorization: `Bearer ${TEST_API_KEY}`,
								"content-type": "text/plain",
								"content-length": String(bytes.length),
							},
							body: bytes,
						})
						expect(upload.status).toBe(201)
						const file = decodeUploaded(await upload.json())
						const artifact = await owner.artifacts.create({
							name: "Reading archive",
							files: [{ path: "notes.md", content: "The first version." }],
						})
						await owner.artifacts.versions.create(artifact.id, {
							version: 1,
							files: [{ path: "notes.md", content: "The current version." }],
						})
						const skill = await owner.artifacts.create({
							name: "Review instructions",
							files: [
								{
									path: "SKILL.md",
									content:
										"---\nname: reading-review\ndescription: Review a reading list.\n---\nCheck the saved titles.\n",
								},
							],
						})
						const automation = await owner.automations.create(
							{
								name: "Review the reading list",
								agent: agent.id,
								environment_id: environment.id,
								initial_events: [
									{
										type: "user.message",
										content: [{ type: "text", text: "Review the reading list." }],
									},
								],
								resources: [
									{ type: "memory_store", memory_store_id: store.id, access: "read_only" },
									{ type: "file", file_id: file.id },
									{ type: "artifact", artifact_id: artifact.id, version: 1 },
									{ type: "skill", artifact_id: skill.id, version: 1 },
								],
							},
							{ idempotencyKey: "automation-inputs-review" },
						)
						const memoryPath = `/memory-stores/${store.id}`
						const filePath = `/files?file=${file.id}`
						const artifactPath = `/artifacts/${artifact.id}?version=1`
						const expectedLinks = [
							["Reading group notes", memoryPath],
							["field-notes.txt", filePath],
							["Reading archive", artifactPath],
							["reading-review", `/artifacts/${skill.id}?version=1`],
						]
						const resourceReads: Array<string> = []
						let skillLookupUnavailable = true
						let storeArchived = false
						const dashboardFetch: typeof fetch = (input, init) => {
							const request = new Request(input, init)
							const { pathname } = new URL(request.url)
							if (
								request.method === "GET" &&
								/^\/v1\/(?:files|artifacts|memory_stores)\//u.test(pathname)
							) {
								resourceReads.push(pathname)
								if (skillLookupUnavailable && pathname === `/v1/artifacts/${skill.id}/skill`) {
									return Promise.resolve(new Response(null, { status: 503 }))
								}
							}
							const response = apiFetch(request)
							// The API keeps a store while an Automation names it. One archived before that rule is
							// still named, so the read answers as it does for such a store.
							return storeArchived && pathname === `/v1/memory_stores/${store.id}`
								? response.then(async (read) =>
										Response.json({
											...decodeStore(await read.json()),
											archived_at: "2026-12-01T00:00:00.000Z",
										}),
									)
								: response
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const disclosure = '[aria-label="Run context"]'
								const overview = `/automations/${automation.id}`
								const onPage = (title: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector('main h1')?.textContent.trim() === ${JSON.stringify(title)}`,
											),
										title,
									)
								const openInputs = () =>
									evaluate<boolean>(`(() => {
									const details = document.querySelector('${disclosure}')
									if (!details) return false
									if (!details.open) details.querySelector('summary').click()
									return true
								})()`)
								const openLink = (path: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('${disclosure}[open] a')]
										.some(link => {
											if (link.getAttribute('href') !== ${JSON.stringify(path)}) return false
											link.click()
											return true
										})`),
										path,
									)
								await send("Page.navigate", { url: origin + overview })
								await enterDashboardKey(browser, TEST_API_KEY)
								await evaluate("document.querySelector('button[type=submit]').click()")
								await onPage(automation.name)
								await evaluate(
									"new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
								)
								expect(
									await evaluate<boolean>(`document.querySelector('${disclosure}')?.open`),
								).toBe(false)
								expect(resourceReads).toEqual([])
								await until(openInputs, "the Session inputs disclosure")
								const retry = `[...document.querySelectorAll('${disclosure}[open] button')]
									.find(button => button.textContent.trim() === "Try again")`
								await until(
									() => evaluate<boolean>(`Boolean(${retry})`),
									"unavailable name recovery",
								)
								skillLookupUnavailable = false
								await evaluate(`(${retry}).click()`)
								await until(
									() =>
										evaluate<boolean>(`JSON.stringify([...document.querySelectorAll('${disclosure}[open] a')]
									.map(link => [link.textContent.trim(), link.getAttribute('href')])) === JSON.stringify(${JSON.stringify(expectedLinks)})`),
									"resource names and their exact links",
								)
								expect(resourceReads).toContain(`/v1/memory_stores/${store.id}`)
								expect(resourceReads).toContain(`/v1/files/${file.id}`)
								await openLink(artifactPath)
								await onPage(artifact.name)
								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Artifact file paths"] a')]
											.some(link => {
												if (link.textContent.trim() !== "notes.md") return false
												link.click()
												return true
											})`),
									"the pinned Artifact file",
								)
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('[aria-label="File preview"] pre')?.textContent === "The first version."`,
										),
									"the pinned version's exact File preview",
								)
								await send("Page.navigate", { url: origin + overview })
								await onPage(automation.name)
								await until(openInputs, "the Session inputs disclosure")
								await openLink(memoryPath)
								await onPage(store.name)
								storeArchived = true
								await evaluate("history.back()")
								await onPage(automation.name)
								await until(openInputs, "the Session inputs disclosure")
								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('${disclosure}[open] li')]
											.some(row => row.querySelector('a')?.getAttribute('href') === ${JSON.stringify(memoryPath)} &&
												row.querySelector('a').textContent.trim() === ${JSON.stringify(store.name)} &&
										row.textContent.includes("unavailable"))`),
									"the archived store shown as unavailable",
								)
								await openLink(filePath)
								await until(
									() =>
										evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(filePath)} &&
											document.querySelector('[aria-label="File details"] h2')?.textContent.trim() === "field-notes.txt" &&
											document.querySelector('[aria-label="File details"] pre')?.textContent === "Field notes."`),
									"the exact File preview",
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
