import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { expect, it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import {
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	TEST_API_KEY as SESSION_API_KEY,
	TEST_RUNTIME,
} from "../../api/test/helpers/ApiHarness.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openSessionOptions, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

const sessionApiFetch = Effect.gen(function* () {
	const api = yield* makeApiHandler
	const runWithApi = Effect.runPromiseWith(yield* Effect.context<never>())
	const fetch: typeof globalThis.fetch = (input, init) => {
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
	return fetch
})

it.skipIf(!required && !chrome)(
	"protects Memory edits through navigation and sign-in and requires a deliberate overwrite of newer content",
	{
		timeout: 100_000,
		tags: ["acceptance"],
	},
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to the Chrome executable for this verification.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const name = "Browser memory review"
						const description = "Stores reading notes."
						const notePath = "/notes/guide.md"
						const referencesPath = `/notes/topics/${"river-map-cross-reference-index-".repeat(4)}.md`
						const original = "Original café notes.\n"
						const newer = "A teammate's saved revision.\n"
						const draft = "My browser draft.\n"
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (tab, browser) => {
								const { evaluate, send } = tab
								const field = "document.querySelector('textarea[aria-label=\"Content\"]')"
								const creates = () =>
									apiRequests.filter(
										({ method, url }) =>
											method === "POST" && new URL(url).pathname.endsWith("/memories"),
									)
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
								const expireSignIn = async () => {
									const document = await evaluate<[string, number]>(
										"[location.pathname + location.search, performance.timeOrigin]",
									)
									expect(
										await evaluate<number>(
											'fetch("/auth/sign-out", { method: "POST" }).then(reply => reply.status)',
										),
									).toBe(204)
									return document
								}
								const recover = async (document: [string, number]) => {
									await until(
										() =>
											evaluate<boolean>(`document.activeElement?.getAttribute("name") === "key" ||
											location.pathname + location.search !== ${JSON.stringify(document[0])}`),
										"focus in the renewed sign-in form",
									)
									expect(
										await evaluate("[location.pathname + location.search, performance.timeOrigin]"),
									).toEqual(document)
									await send("Input.insertText", { text: TEST_API_KEY })
									await click("Sign in")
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
								expect(creates()).toHaveLength(0)
								await evaluate('document.getElementById("memory-path").select()')
								await fill("memory-path", notePath)
								const addDocument = await expireSignIn()
								await click("Add memory")
								await recover(addDocument)
								await until(
									() => evaluate<boolean>('document.activeElement?.id === "memory-path"'),
									"focus returned to the new Memory path",
								)
								expect(
									await evaluate<[string, string]>(
										'[document.getElementById("memory-path").value, document.getElementById("memory-content").value]',
									),
								).toEqual([notePath, original])
								expect(creates().map(({ headers }) => headers.has("authorization"))).toEqual([
									false,
								])
								await click("Add memory")
								await until(
									() =>
										evaluate<boolean>(
											String.raw`/^\/memory-stores\/[^/]+\/memories\/[^/]+$/.test(location.pathname)`,
										),
									"the saved memory to open",
								)
								await contentIs(original)
								expect(creates().map(({ headers }) => headers.has("authorization"))).toEqual([
									false,
									true,
								])
								const stores = await client.memoryStores.list()
								const [store] = stores.data
								expect(stores.data).toHaveLength(1)
								assert.ok(store)
								expect(store).toMatchObject({ name, description })
								const notes = await client.memoryStores.memories.list(store.id)
								const [note] = notes.data
								expect(notes.data).toHaveLength(1)
								assert.ok(note)
								const retrieve = () =>
									client.memoryStores.memories.retrieve(note.id, { memory_store_id: store.id })
								const memory = await retrieve()
								expect(memory).toMatchObject({ path: notePath, version: 1, content: original })
								const path = `/memory-stores/${store.id}/memories/${memory.id}`
								expect(await evaluate<string>("location.pathname")).toBe(path)
								await evaluate(`${field}.select()`)
								await send("Input.insertText", { text: draft })
								await contentIs(draft)
								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('main a')].some(link => {
										if (link.pathname !== ${JSON.stringify(`/memory-stores/${store.id}`)}) return false
										link.click()
										return true
									})`),
									"the link back to the store",
								)
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname !== ${JSON.stringify(path)} || document.querySelector('dialog:modal') !== null`,
										),
									"the dashboard to handle leaving the Memory editor",
								)
								expect(await evaluate<string>("location.pathname")).toBe(path)
								await click("Keep editing")
								await contentIs(draft)
								expect(await retrieve()).toMatchObject({ version: 1, content: original })
								const editDocument = await expireSignIn()
								await click("Save")
								await hasText("Sign in to continue")
								const updated = await client.memoryStores.memories.update(memory.id, {
									memory_store_id: store.id,
									content: newer,
									precondition: { type: "content_sha256", content_sha256: memory.content_sha256 },
								})
								expect(updated).toMatchObject({ id: memory.id, version: 2, content: newer })
								await recover(editDocument)
								await hasText("This memory was saved as v2 while you were editing v1.")
								await contentIs(draft)
								expect(await evaluate<boolean>(`document.activeElement === ${field}`)).toBe(true)
								expect(
									await evaluate("[location.pathname + location.search, performance.timeOrigin]"),
								).toEqual(editDocument)
								expect(
									await evaluate<boolean>(`[...document.querySelectorAll("button")].some(button =>
										button.textContent.trim() === "Save" && button.disabled)`),
								).toBe(true)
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
								await hasText("v3")
								await send("Page.navigate", { url: origin + path })
								await contentIs(draft)
								const saved = await retrieve()
								expect(saved).toMatchObject({ id: memory.id, path: memory.path, version: 3 })
								expect(saved.content_sha256).not.toBe(updated.content_sha256)
								const updates = apiRequests.filter(
									({ method, url }) =>
										method === "POST" &&
										new URL(url).pathname === `/v1/memory_stores/${store.id}/memories/${memory.id}`,
								)
								expect(updates.map(({ headers }) => headers.has("authorization"))).toEqual([
									false,
									true,
									true,
								])
								expect(await Promise.all(updates.map((request) => request.clone().json()))).toEqual(
									[
										{
											content: draft,
											precondition: {
												type: "content_sha256",
												content_sha256: memory.content_sha256,
											},
										},
										{
											content: newer,
											precondition: {
												type: "content_sha256",
												content_sha256: memory.content_sha256,
											},
										},
										{
											content: draft,
											precondition: {
												type: "content_sha256",
												content_sha256: updated.content_sha256,
											},
										},
									],
								)
								const writeNote = async (path: string) => {
									await client.memoryStores.memories.create(store.id, { path, content: path })
								}
								for (let start = 0; start < 100; start += 10) {
									await Promise.all(
										Array.from({ length: 10 }, (_, index) =>
											writeNote(`/archive/${String(start + index).padStart(3, "0")}.md`),
										),
									)
								}
								await writeNote(referencesPath)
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
								await click("New memory")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const input = document.getElementById('memory-path');
										if (!input || document.activeElement !== input) return false;
										const bounds = input.getBoundingClientRect();
										return bounds.top >= 0 && bounds.bottom <= innerHeight;
									})()`),
									"New memory to focus the editor below the results",
								)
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
								await hasText(referencesPath)
								expect(
									await evaluate<Array<string>>(
										"Array.from(document.querySelectorAll('table tbody a'), link => link.textContent)",
									),
								).toEqual([notePath, referencesPath])
								const savedReference = (
									await client.memoryStores.memories.list(store.id, { path_prefix: "/notes/" })
								).data.find(({ path }) => path === referencesPath)
								assert.ok(savedReference)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: true,
								})
								const layout = await evaluate<{
									href: string
									size: string
									updated: string
									viewportWidth: number
									contentWidth: number
									cellsFit: boolean
								}>(`(() => {
										const link = [...document.querySelectorAll('tbody a')].find(
											link => link.textContent === ${JSON.stringify(referencesPath)},
										);
										const row = link.closest('tr');
										const viewport = link.closest('table').parentElement;
										const bounds = viewport.getBoundingClientRect();
										return {
											href: link.pathname,
											size: row.cells[1].textContent,
											updated: row.cells[2].textContent,
											viewportWidth: viewport.clientWidth,
											contentWidth: viewport.scrollWidth,
											cellsFit: [...link.getClientRects(), ...row.cells[1].getClientRects(), ...row.cells[2].getClientRects()]
												.every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1),
										};
									})()`)
								expect(layout.href).toBe(`/memory-stores/${store.id}/memories/${savedReference.id}`)
								expect(layout.size).toBe(`${savedReference.content_size_bytes} B`)
								expect(layout.updated).not.toBe("")
								expect(layout.contentWidth).toBe(layout.viewportWidth)
								expect(layout.cellsFit).toBe(true)
								await send("Emulation.clearDeviceMetricsOverride")
								expect(folderReads()).toContain("/notes/")
								expect(await evaluate<string>('document.getElementById("memory-path").value')).toBe(
									"/notes/draft.md",
								)
								expect(
									await evaluate<string>('document.getElementById("memory-content").value'),
								).toBe("Unsaved working notes")
								const beforeLeavingDraft = creates().length
								const reviewExit = () =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector('dialog:modal')?.textContent.includes('Leave without saving?') === true`,
											),
										"confirmation before discarding the Memory draft",
									)
								await follow(notePath)
								await reviewExit()
								await click("Keep editing")
								expect(await evaluate<string>('document.getElementById("memory-path").value')).toBe(
									"/notes/draft.md",
								)
								expect(
									await evaluate<string>('document.getElementById("memory-content").value'),
								).toBe("Unsaved working notes")
								await follow(notePath)
								await reviewExit()
								await click("Discard and leave")
								expect(creates()).toHaveLength(beforeLeavingDraft)
								await contentIs(draft)
								await evaluate(`${field}.select()`)
								await send("Input.insertText", { text: "Discard this draft.\n" })
								await contentIs("Discard this draft.\n")
								await follow(name)
								await reviewExit()
								await click("Discard and leave")
								await hasText(referencesPath)
								expect(await retrieve()).toEqual(saved)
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
								).toEqual([notePath, referencesPath])

								const folder = "/notes/topics/"
								const addedPath = `${folder}agenda.md`
								const contents = "Bring the river maps to the reading group."
								await fill("memory-folder", "notes/topics")
								await click("Filter")
								await until(
									() =>
										evaluate<boolean>(`new URLSearchParams(location.search).get('folder') === ${JSON.stringify(folder)} &&
											document.querySelector('tbody')?.textContent.includes(${JSON.stringify(referencesPath)}) === true`),
									"the selected nested folder",
								)
								expect(await evaluate<string>('document.getElementById("memory-path").value')).toBe(
									folder,
								)
								expect(
									await evaluate<boolean>(`document.getElementById('memory-path').getAttribute('aria-invalid') !== 'true' &&
									[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Add memory' && button.disabled)`),
								).toBe(true)
								await click("New memory")
								await until(
									() => evaluate<boolean>("document.activeElement?.id === 'memory-path'"),
									"focus on the path in the selected folder",
								)
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: "End",
									code: "End",
									windowsVirtualKeyCode: 35,
								})
								await send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End" })
								await fill("memory-path", "agenda.md")
								await fill("memory-content", contents)
								await click("Add memory")
								await contentIs(contents)
								const { id: addedId } = await until(async () => {
									const { data } = await client.memoryStores.memories.list(store.id, {
										path_prefix: folder,
									})
									return data.find(({ path }) => path === addedPath)
								}, "the new memory listed in the selected folder")
								const added = await client.memoryStores.memories.retrieve(addedId, {
									memory_store_id: store.id,
								})
								expect(added).toMatchObject({
									path: addedPath,
									content: contents,
									version: 1,
								})
								expect(await evaluate<string>("location.pathname")).toBe(
									`/memory-stores/${store.id}/memories/${addedId}`,
								)
								await follow(name)
								await hasText(addedPath)
								expect(
									new URLSearchParams(await evaluate<string>("location.search")).get("folder"),
								).toBe(folder)
								await client.memoryStores.memories.delete(store.id, addedId, {
									expected_content_sha256: added.content_sha256,
								})
								await expect(
									client.memoryStores.memories.retrieve(addedId, { memory_store_id: store.id }),
								).rejects.toMatchObject({ status: 404 })
								const folderSearch = new URLSearchParams({ folder })
								await send("Page.navigate", {
									url: `${origin}/memory-stores/${store.id}/memories/${addedId}?${folderSearch}`,
								})
								await hasText("Memory entry unavailable")
								expect(await evaluate<string>("document.title")).toBe(
									"Memory entry unavailable · Checkfu",
								)
								await follow("Back to store")
								await hasText(referencesPath)
								expect(await evaluate<string>("location.pathname + location.search")).toBe(
									`/memory-stores/${store.id}?${folderSearch}`,
								)
								expect(
									await evaluate<string>("document.querySelector('tbody')?.textContent"),
								).not.toContain(addedPath)
								const retrieveReference = () =>
									client.memoryStores.memories.retrieve(savedReference.id, {
										memory_store_id: store.id,
									})
								const referenceBeforeArchive = await retrieveReference()
								const archives = () =>
									apiRequests.filter(
										({ method, url }) =>
											method === "POST" &&
											new URL(url).pathname === `/v1/memory_stores/${store.id}/archive`,
									)
								await click("Archive")
								const archiveStep = await until(async () => {
									if (archives().length > 0) {
										return "request sent"
									}
									const reviewOpen = await evaluate<boolean>(`(() => {
										const review = document.querySelector('#memory-archive-confirmation[role="group"]');
										return review?.contains(document.activeElement) &&
											document.activeElement?.textContent.trim() === 'Cancel' &&
											review.textContent.includes(${JSON.stringify(name)}) && review.textContent.includes('read-only');
									})()`)
									return reviewOpen ? "review open" : undefined
								}, "the Memory Store archive review with focus on Cancel")
								expect(archiveStep).toBe("review open")
								expect(archives()).toHaveLength(0)
								expect((await client.memoryStores.retrieve(store.id)).archived_at).toBeNull()
								const escape = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }
								await send("Input.dispatchKeyEvent", { type: "keyDown", ...escape })
								await send("Input.dispatchKeyEvent", { type: "keyUp", ...escape })
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.textContent.trim() === 'Archive' &&
										document.activeElement.getAttribute('aria-expanded') === 'false' && !document.getElementById('memory-archive-confirmation')`),
									"focus to return to the Archive button after canceling",
								)
								expect(archives()).toHaveLength(0)
								await click("Archive")
								const archiveDocument = await expireSignIn()
								await click("Archive store")
								await recover(archiveDocument)
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('#memory-archive-confirmation')?.contains(document.activeElement) && document.activeElement?.textContent.trim() === 'Cancel'`,
										),
									"the same archive review after signing in again",
								)
								expect(archives().map(({ headers }) => headers.has("authorization"))).toEqual([
									false,
								])
								expect((await client.memoryStores.retrieve(store.id)).archived_at).toBeNull()
								await click("Archive store")
								await hasText("An archived store is read-only")
								expect(archives().map(({ headers }) => headers.has("authorization"))).toEqual([
									false,
									true,
								])
								expect((await client.memoryStores.retrieve(store.id)).archived_at).not.toBeNull()
								expect(await retrieveReference()).toEqual(referenceBeforeArchive)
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

it.skipIf(!required && !chrome)(
	"uses the exact Memory store read-only in a Session and its Automation, and refuses an archived store",
	{ timeout: 100_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const world = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, extractLastUserText(context), 4, 2),
		)
		await Effect.runPromise(
			Effect.gen(function* () {
				const apiFetch = yield* sessionApiFetch
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: SESSION_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await owner.agents.create({
							name: "Reading assistant",
							model: "gpt-4o-mini",
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const name = "Reading notes"
						const store = await owner.memoryStores.create({ name })
						const later = await owner.memoryStores.create({ name: "Reading notes for later" })
						const note = await owner.memoryStores.memories.create(store.id, {
							path: "/reading.md",
							content: "Keep the original reading list.\n",
						})
						const title = "Reading group review"
						const task = "Prepare a review of this week's reading notes."
						const expected = {
							type: "memory_store",
							memory_store_id: store.id,
							access: "read_only",
						}
						let archiveDuringSubmit = false
						const submitStatuses: Array<number> = []
						const forward: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (
								!archiveDuringSubmit ||
								request.method !== "POST" ||
								new URL(request.url).pathname !== "/v1/sessions"
							) {
								return apiFetch(request)
							}
							archiveDuringSubmit = false
							await owner.memoryStores.archive(later.id)
							const refusal = await apiFetch(request)
							submitStatuses.push(refusal.status)
							return refusal
						}
						await withDashboard(
							forward,
							(origin) =>
								withChrome(chrome, async ({ evaluate, send, onEvent, reload }) => {
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('main button, main a')].some(control => {
											if ((control.getAttribute('aria-label') ?? control.textContent.trim()) !== ${JSON.stringify(label)} ||
												control.disabled || !control.getClientRects().length) return false
											control.click()
											return true
										})`),
											label,
										)
									const control = (label: string) =>
										`[...document.querySelectorAll('main label')].find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control`
									const fill = async (label: string, text: string) => {
										await until(
											() =>
												evaluate<boolean>(`(() => {
										const field = ${control(label)}
										if (!field || field.disabled) return false
										field.focus()
										return document.activeElement === field
									})()`),
											label,
										)
										await send("Input.insertText", { text })
									}
									const openStore = (id: string) =>
										send("Page.navigate", { url: `${origin}/memory-stores/${id}` })
									const reviewedStore = (id: string) =>
										until(
											() =>
												evaluate<boolean>(`(${control("Store")})?.value === ${JSON.stringify(id)} &&
										(${control("Access")})?.value === "read_only"`),
											"the selected store and read-only access",
										)
									const view = (path: string) =>
										until(
											() => evaluate<boolean>(`location.pathname === ${JSON.stringify(path)}`),
											path,
										)
									await openStore(store.id)
									await enterDashboardKey({ evaluate, send }, SESSION_API_KEY)
									await click("Sign in")
									await click("Use in new session")
									await view("/sessions/new")
									await reviewedStore(store.id)
									await openSessionOptions(evaluate)
									await fill("Title", title)
									await fill("Task", task)
									await click("Start session")
									const session = await until(
										async () => (await owner.sessions.list()).data[0],
										"the saved Session",
									)
									await view(`/sessions/${session.id}`)
									expect(await owner.sessions.retrieve(session.id)).toMatchObject({
										title,
										agent: { id: agent.id, version: agent.version },
										environment_id: environment.id,
										resources: [expected],
									})

									await click("Schedule this session")
									await click("On demand")
									await click("Resources and credentials")
									await reviewedStore(store.id)
									await click("Create automation")
									const automation = await until(
										async () => (await owner.automations.list()).data[0],
										"the saved Automation",
									)
									await view(`/automations/${automation.id}`)
									expect(await owner.automations.retrieve(automation.id)).toMatchObject({
										agent: { id: agent.id, version: agent.version },
										environment_id: environment.id,
										schedule: null,
										resources: [expected],
										initial_events: [
											{ type: "user.message", content: [{ type: "text", text: task }] },
										],
									})
									await click("Run now")
									const run = await until(async () => {
										const [latest] = (await owner.automations.runs.list(automation.id)).data
										return latest?.session_id === null ? undefined : latest
									}, "the Automation run's Session")
									assert.ok(run.session_id)
									const opened = await owner.sessions.retrieve(run.session_id)
									expect(opened.resources).toMatchObject([expected])
									const [mount] = opened.resources
									assert.ok(mount?.type === "memory_store")
									const memoryPath = mount.mount_path + note.path
									const mounted = world.memoryFiles(opened.id)
									expect(await mounted.read(memoryPath)).toBe(note.content)
									await expect(
										mounted.write(memoryPath, "Replace these notes."),
									).rejects.toMatchObject({
										code: "EROFS",
									})
									expect(
										await owner.memoryStores.memories.retrieve(note.id, {
											memory_store_id: store.id,
										}),
									).toMatchObject({
										content_sha256: note.content_sha256,
										version: note.version,
									})

									await openStore(later.id)
									await click("Use in new session")
									await view("/sessions/new")
									await reviewedStore(later.id)
									await fill("Task", task)
									archiveDuringSubmit = true
									await click("Start session")
									const archivedNotice = `[...document.querySelectorAll('main [role="alert"]')]
										.some(alert => /archived|no longer available/i.test(alert.textContent))`
									await until(() => evaluate<boolean>(archivedNotice), "the archived store refusal")
									expect(submitStatuses).toEqual([409])
									await view("/sessions/new")
									expect(await evaluate<string>(`(${control("Task")})?.value`)).toBe(task)
									expect((await owner.sessions.list()).data.map(({ id }) => id).sort()).toEqual(
										[session.id, run.session_id].sort(),
									)
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('main button')]
										.some(button => button.textContent.trim() === "Start session" && button.disabled)`),
										"the refused store to disable Session creation",
									)
									const originalDocument = await evaluate<number>("performance.timeOrigin")
									let beforeUnload: unknown
									onEvent("Page.javascriptDialogOpening", (event) => {
										beforeUnload = event
									})
									const reloading = reload()
									expect(
										await until(() => beforeUnload, "the unsaved Session warning"),
									).toMatchObject({
										type: "beforeunload",
									})
									await send("Page.handleJavaScriptDialog", { accept: true })
									await reloading
									await until(
										() =>
											evaluate<boolean>(`performance.timeOrigin !== ${originalDocument} && (${archivedNotice}) &&
											[...document.querySelectorAll('main button')].some(button => button.textContent.trim() === 'Start session' && button.disabled)`),
										"the archived store to block a fresh draft before submission",
									)
								}),
							SESSION_API_KEY,
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	},
)

it.skipIf(!required && !chrome)(
	"starts an Automation from a Memory store and keeps a draft after a concurrent archive",
	{ timeout: 100_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const world = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, extractLastUserText(context), 4, 2),
		)
		await Effect.runPromise(
			Effect.gen(function* () {
				const apiFetch = yield* sessionApiFetch
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: SESSION_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await owner.agents.create({
							name: "Reading assistant",
							model: "gpt-4o-mini",
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const store = await owner.memoryStores.create({ name: "Reference notes" })
						const note = await owner.memoryStores.memories.create(store.id, {
							path: "/reading.md",
							content: "Keep the reference notes.\n",
						})
						const temporary = await owner.memoryStores.create({ name: "Temporary notes" })
						let archiveOnSave = false
						const refusals: Array<{ status: number; code?: string }> = []
						const forward: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (
								!archiveOnSave ||
								request.method !== "POST" ||
								new URL(request.url).pathname !== "/v1/automations"
							) {
								return apiFetch(request)
							}
							archiveOnSave = false
							await owner.memoryStores.archive(temporary.id)
							const response = await apiFetch(request)
							const body = (await response.clone().json()) as { error: { code?: string } }
							refusals.push({
								status: response.status,
								...(body.error.code === undefined ? {} : { code: body.error.code }),
							})
							return response
						}
						const task = "Review the reading notes."
						const draftName = "Reading review"
						const expected = {
							type: "memory_store",
							memory_store_id: store.id,
							access: "read_only",
						}
						await withDashboard(
							forward,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const { click, fill, choose, text, link } = connectionControls(browser)
									const readOnlyMount = (id: string) =>
										until(
											() =>
												evaluate<boolean>(`document.querySelector('select[id$="-store"]')?.value === ${JSON.stringify(id)} &&
										document.querySelector('select[id$="-access"]')?.value === "read_only"`),
											"the exact read-only Memory mount",
										)
									const storePath = (id: string) => origin + "/memory-stores/" + id
									const createFromStore = async (id: string, name: string) => {
										expect(await link("Use in new automation")).toBe(
											`${origin}/automations/new?memory_store=${id}`,
										)
										expect(
											await evaluate<number>("document.documentElement.scrollWidth"),
										).toBeLessThanOrEqual(390)
										await click("Use in new automation", "a")
										await readOnlyMount(id)
										await fill("#automation-name", name)
										await fill("#automation-message", task)
									}
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: false,
									})
									await send("Page.navigate", { url: storePath(store.id) })
									await enterDashboardKey(browser, SESSION_API_KEY)
									await click("Sign in")
									await createFromStore(store.id, draftName)
									expect(
										await evaluate<number>("document.documentElement.scrollWidth"),
									).toBeLessThanOrEqual(390)
									expect((await owner.sessions.list()).data).toEqual([])
									await click("Create automation")
									const automation = await until(
										async () =>
											(await owner.automations.list()).data.find(({ name }) => name === draftName),
										"the saved Automation",
									)
									expect(await owner.automations.retrieve(automation.id)).toMatchObject({
										agent: { id: agent.id, version: agent.version },
										environment_id: environment.id,
										schedule: null,
										resources: [expected],
										initial_events: [
											{ type: "user.message", content: [{ type: "text", text: task }] },
										],
									})
									await click("Run now")
									const run = await until(async () => {
										const [latest] = (await owner.automations.runs.list(automation.id)).data
										return latest?.session_id === null ? undefined : latest
									}, "the Automation run's Session")
									assert.ok(run.session_id)
									const session = await owner.sessions.retrieve(run.session_id)
									expect(session.resources).toMatchObject([expected])
									const mount = session.resources[0]
									assert.ok(mount?.type === "memory_store")
									const path = mount.mount_path + note.path
									const files = world.memoryFiles(session.id)
									expect(await files.read(path)).toBe(note.content)
									await expect(files.write(path, "Replace these notes.")).rejects.toMatchObject({
										code: "EROFS",
									})
									expect(
										await owner.memoryStores.memories.retrieve(note.id, {
											memory_store_id: store.id,
										}),
									).toMatchObject({
										content_sha256: note.content_sha256,
										version: note.version,
									})

									await send("Page.navigate", { url: storePath(temporary.id) })
									await createFromStore(temporary.id, "Unpublished review")
									archiveOnSave = true
									await click("Create automation")
									await text("The store you chose is no longer available.")
									expect(refusals).toEqual([
										{ status: 409, code: ERROR_CODES.automationMemoryStoreArchived },
									])
									expect(
										await evaluate<string>("document.querySelector('#automation-message').value"),
									).toBe(task)
									expect(
										await evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button =>
									button.textContent.trim() === 'Create automation' && button.disabled)`),
									).toBe(true)
									expect((await owner.automations.list()).data.map(({ id }) => id)).toEqual([
										automation.id,
									])
									await choose("-store", store.id)
									await readOnlyMount(store.id)
									await click("Create automation")
									const recovered = await until(
										async () =>
											(await owner.automations.list()).data.find(
												({ name }) => name === "Unpublished review",
											),
										"the repaired Automation draft",
									)
									expect(await owner.automations.retrieve(recovered.id)).toMatchObject({
										resources: [expected],
										initial_events: [
											{ type: "user.message", content: [{ type: "text", text: task }] },
										],
									})
								}),
							SESSION_API_KEY,
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	},
)
