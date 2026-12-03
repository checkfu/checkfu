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
	"opens a memory saved in Chrome and requires a deliberate overwrite after a stale edit",
	{
		timeout: 100_000,
		tags: [
			"acceptance",
			"browser-memory-create",
			"browser-memory-conflict",
			"browser-memory-folders",
		],
	},
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to the Chrome executable for this verification.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const name = "Browser memory review"
						const description = "Stores reading notes."
						const notePath = "/notes/guide.md"
						const original = "Original café notes.\n"
						const newer = "A teammate's saved revision.\n"
						const draft = "My browser draft.\n"
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (tab, browser) => {
								const { evaluate, send } = tab
								const field = "document.querySelector('textarea[aria-label=\"Content\"]')"
								const hasText = (value: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.body?.innerText.includes(${JSON.stringify(value)})`,
											),
										value,
									)
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(
												`Array.from(document.querySelectorAll('button')).some(button => {
													if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false
													button.click()
													return true
												})`,
											),
										label,
									)
								const contentIs = (value: string) =>
									until(
										() => evaluate<boolean>(`${field}?.value === ${JSON.stringify(value)}`),
										"the expected editor content",
									)
								const fill = async (id: string, text: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const field = document.getElementById(${JSON.stringify(id)})
												if (!field || field.disabled) return false
												field.focus()
												return document.activeElement === field
											})()`),
										id,
									)
									await send("Input.insertText", { text })
								}
								await send("Page.navigate", { url: origin + "/memory-stores/new" })
								await enterDashboardKey(tab, TEST_API_KEY)
								await click("Sign in")
								await fill("resource-name", name)
								await fill("resource-description", description)
								await click("Create store")
								await fill("memory-path", "notes/guide.md")
								await fill("memory-content", original)
								await hasText("Start the path with /, for example /notes/reading.md.")
								expect(
									await evaluate<boolean>(`
										document.getElementById("memory-path")?.getAttribute("aria-invalid") === "true" &&
										[...document.querySelectorAll("button")].some(button =>
											button.textContent.trim() === "Add memory" && button.disabled)
									`),
								).toBe(true)
								expect(
									apiRequests.filter(
										({ method, url }) =>
											method === "POST" && new URL(url).pathname.endsWith("/memories"),
									),
								).toHaveLength(0)
								await evaluate('document.getElementById("memory-path").select()')
								await fill("memory-path", notePath)
								await click("Add memory")
								await until(
									() =>
										evaluate<boolean>(
											String.raw`/^\/memory-stores\/[^/]+\/memories\/[^/]+$/.test(location.pathname)`,
										),
									"the saved memory to open",
								)
								await contentIs(original)
								const stores = await client.memoryStores.list()
								const [store] = stores.data
								expect(stores.data).toHaveLength(1)
								assert.ok(store)
								expect(store).toMatchObject({ name, description })
								const notes = await client.memoryStores.memories.list(store.id)
								const [note] = notes.data
								expect(notes.data).toHaveLength(1)
								assert.ok(note)
								const retrieve = () => client.memoryStores.memories.retrieve(store.id, note.id)
								const memory = await retrieve()
								expect(memory).toMatchObject({ path: notePath, version: 1, content: original })
								const path = `/memory-stores/${store.id}/memories/${memory.id}`
								expect(await evaluate<string>("location.pathname")).toBe(path)
								await evaluate(`${field}.select()`)
								await send("Input.insertText", { text: draft })
								await contentIs(draft)
								const updated = await client.waitForPending(
									await client.memoryStores.memories.update(store.id, memory.id, {
										content: newer,
										precondition: { type: "content_sha256", content_sha256: memory.content_sha256 },
									}),
								)
								expect(updated).toMatchObject({ id: memory.id, version: 2, content: newer })

								await click("Save")
								await hasText("This memory was saved as v2 while you were editing v1.")
								await contentIs(draft)
								expect(await retrieve()).toMatchObject({
									id: memory.id,
									version: 2,
									content: newer,
									content_sha256: updated.content_sha256,
								})
								await click("Keep my text and replace v2")
								await click("Save")
								await until(async () => {
									const current = await retrieve()
									return current.version === 3 && current.content === draft
								}, "the explicitly saved third revision")
								await send("Page.navigate", { url: origin + path })
								await contentIs(draft)
								const saved = await retrieve()
								expect(saved).toMatchObject({ id: memory.id, path: memory.path, version: 3 })
								expect(saved.content_sha256).not.toBe(updated.content_sha256)
								const writeNote = async (path: string) => {
									await client.waitForPending(
										await client.memoryStores.memories.create(store.id, { path, content: path }),
									)
								}
								for (let start = 0; start < 100; start += 10) {
									await Promise.all(
										Array.from({ length: 10 }, (_, index) =>
											writeNote(`/archive/${String(start + index).padStart(3, "0")}.md`),
										),
									)
								}
								await writeNote("/notes/topics/references.md")
								await writeNote("/notes-old/archived.md")
								await until(async () => {
									const first = await client.memoryStores.memories.list(store.id, { limit: 100 })
									return (
										first.data.length === 100 &&
										first.data.every(({ path }) => path.startsWith("/archive/")) &&
										first.next_page !== null
									)
								}, "the guide to be beyond the first page")
								const follow = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`Array.from(document.querySelectorAll('main a')).some((link) => {
										if (link.textContent.trim() !== ${JSON.stringify(label)}) return false;
										link.click(); return true;
									})`),
										label,
									)
								await follow(name)
								await hasText("/archive/000.md")
								expect(await evaluate<string>("document.body.innerText")).not.toContain(notePath)
								await fill("memory-path", "/notes/draft.md")
								await fill("memory-content", "Unsaved working notes")
								await fill("memory-folder", "../notes")
								await hasText("Enter a folder inside this store")
								expect(
									await evaluate<boolean>(
										`[...document.querySelectorAll('button')].some(button => button.textContent.trim() === "Filter" && button.disabled)`,
									),
								).toBe(true)
								const folderReads = () =>
									apiRequests.flatMap(({ url, method }) => {
										const params = new URL(url).searchParams
										const prefix = params.get("path_prefix")
										return method === "GET" && prefix !== null ? [prefix] : []
									})
								expect(folderReads()).toEqual([])
								await evaluate('document.getElementById("memory-folder").select()')
								await fill("memory-folder", "notes")
								await click("Filter")
								await hasText(notePath)
								await hasText("/notes/topics/references.md")
								expect(
									await evaluate<Array<string>>(
										"Array.from(document.querySelectorAll('table tbody a'), link => link.textContent)",
									),
								).toEqual([notePath, "/notes/topics/references.md"])
								expect(folderReads()).toContain("/notes/")
								expect(await evaluate<string>('document.getElementById("memory-path").value')).toBe(
									"/notes/draft.md",
								)
								expect(
									await evaluate<string>('document.getElementById("memory-content").value'),
								).toBe("Unsaved working notes")
								await follow(notePath)
								await contentIs(draft)
								await follow(name)
								await hasText("/notes/topics/references.md")
								expect(
									new URLSearchParams(await evaluate<string>("location.search")).get("folder"),
								).toBe("/notes/")
								await click("Show all folders")
								await hasText("/archive/000.md")
								expect(await evaluate<string>("document.body.innerText")).not.toContain(notePath)
								await click("Load more")
								await hasText(notePath)
								expect(
									(
										await client.memoryStores.memories.list(store.id, { path_prefix: "/notes/" })
									).data.map(({ path }) => path),
								).toEqual([notePath, "/notes/topics/references.md"])
								process.stdout.write(
									JSON.stringify({ browser, memoryId: saved.id, version: saved.version }) + "\n",
								)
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
