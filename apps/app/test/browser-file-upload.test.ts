import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Checkfu } from "@checkfu/sdk"
import { FileId } from "@checkfu/sdk/Schemas"
import { shortId } from "@checkfu/ui/format"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openSessionContext, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const decodeUploaded = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))

const pressEnter = async (send: Parameters<typeof enterDashboardKey>[0]["send"]) => {
	const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
	await send("Input.dispatchKeyEvent", { ...key, type: "keyDown", text: "\r" })
	await send("Input.dispatchKeyEvent", { ...key, type: "keyUp" })
}

const focusAttachmentSignIn = async (
	evaluate: Parameters<typeof enterDashboardKey>[0]["evaluate"],
) => {
	await until(
		() => evaluate<boolean>('!!document.getElementById("attachment-upload-sign-in-key")'),
		"the attachment sign-in prompt",
	)
	await until(
		() => evaluate<boolean>('document.activeElement?.id === "attachment-upload-sign-in-key"'),
		"focus on the attachment sign-in field",
	)
	expect(
		await evaluate<boolean>('document.activeElement.form?.parentElement.closest("form") === null'),
	).toBe(true)
}

const renewAttachmentSignIn = async ({
	evaluate,
	send,
}: Parameters<typeof enterDashboardKey>[0]) => {
	await focusAttachmentSignIn(evaluate)
	await send("Input.insertText", { text: TEST_API_KEY })
	await pressEnter(send)
	await until(
		() => evaluate<boolean>('document.activeElement?.textContent.trim() === "Retry attachment"'),
		"focus returned to Retry attachment",
	)
}

const interruptedWorkspaceReads = (forward: typeof fetch) => {
	const statuses = new Map<string, number>()
	let expired = false
	return {
		expire(agentId: string, environmentId: string) {
			statuses.set(`/v1/agents/${agentId}`, 0)
			statuses.set(`/v1/environments/${environmentId}`, 0)
			expired = true
		},
		renew() {
			expired = false
		},
		saw(status: number) {
			return statuses.size === 2 && [...statuses.values()].every((value) => value === status)
		},
		async fetch(request: Request) {
			const pathname = new URL(request.url).pathname
			if (request.method !== "GET" || !statuses.has(pathname)) {
				return forward(request)
			}
			if (expired) {
				request.headers.delete("authorization")
			}
			const response = await forward(request)
			statuses.set(pathname, response.status)
			return response
		},
	}
}

it.skipIf(!required && !chrome)(
	"keeps new and edited Automation drafts through attachment sign-in",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const directory = await mkdtemp(join(tmpdir(), "automation-attachment-"))
		const filename = "reading-list.txt"
		const path = join(directory, filename)
		const bytes = Buffer.from("Bring the next title to the reading group. Café.\n")
		const followUp = "follow-up.txt"
		const followUpPath = join(directory, followUp)
		const followUpBytes = Buffer.from("Discuss the two shortlisted titles.\n")
		try {
			await writeFile(path, bytes)
			await writeFile(followUpPath, followUpBytes)
			await Effect.runPromise(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const uploads: Array<{ key: string | null; status: number }> = []
						const workspaceReads = interruptedWorkspaceReads(apiFetch)
						const forward: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const pathname = new URL(request.url).pathname
							const response = await workspaceReads.fetch(request)
							if (request.method === "POST" && pathname === "/v1/files") {
								uploads.push({
									key: request.headers.get("idempotency-key"),
									status: response.status,
								})
							}
							return response
						}
						try {
							const reviewer = await owner.agents.create({
								name: "Notes reviewer",
								model: "fixture",
							})
							const readingGroup = await owner.environments.create({ name: "Reading group" })
							const name = "Review reading list"
							const task = "Summarize the attached reading list.\nKeep the titles in order."
							await withDashboard(forward, (origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: true,
									})
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll("main button")].some(button => {
													if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false;
													button.click(); return true
												})`),
											label,
										)
									const pickAttachment = async (filePath: string) => {
										await until(
											() => evaluate<boolean>('!!document.querySelector("main input[type=file]")'),
											"the Automation attachment picker",
										)
										const document = await send("DOM.getDocument")
										assert.ok(document?.root)
										const picker = await send("DOM.querySelector", {
											nodeId: document.root.nodeId,
											selector: "main input[type=file]",
										})
										assert.ok(picker?.nodeId)
										await send("DOM.setFileInputFiles", {
											nodeId: picker.nodeId,
											files: [filePath],
										})
									}
									await send("Page.navigate", { url: origin + "/automations/new" })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									for (const [label, value] of [
										["Name", name],
										["Message", task],
									] as const) {
										await until(
											() =>
												evaluate<boolean>(`(() => {
													const field = [...document.querySelectorAll("label")].find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control;
													if (!field || field.disabled) return false;
													field.focus();
													return document.activeElement === field
												})()`),
											label,
										)
										await send("Input.insertText", { text: value })
									}
									await click("On demand")
									await click("Resources and credentials")
									const documentStartedAt = await evaluate<number>("performance.timeOrigin")
									await send("Network.clearBrowserCookies")
									await pickAttachment(path)
									await focusAttachmentSignIn(evaluate)
									expect(
										await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
									).toBe(true)
									await click("Back to draft")
									await until(
										() =>
											evaluate<boolean>(
												'document.activeElement?.textContent.trim() === "Sign in to retry attachment"',
											),
										"focus on the attachment sign-in action after returning to the draft",
									)
									expect(
										await evaluate<string>('document.getElementById("automation-message").value'),
									).toBe(task)
									expect(uploads.map(({ status }) => status)).toEqual([401])
									await pressEnter(send)
									await renewAttachmentSignIn(browser)
									expect(await evaluate<string>("location.pathname")).toBe("/automations/new")
									expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStartedAt)
									expect(
										await evaluate<string>('document.getElementById("automation-message").value'),
									).toBe(task)
									expect(uploads.map(({ status }) => status)).toEqual([401])
									expect((await owner.files.list()).data).toEqual([])
									expect((await owner.automations.list()).data).toEqual([])
									await pressEnter(send)
									await until(
										() =>
											evaluate<boolean>(
												`document.body.innerText.includes(${JSON.stringify(filename + " · read-only")})`,
											),
										"the original File attached to the Automation",
									)
									expect(uploads.map(({ status }) => status)).toEqual([401, 201])
									expect(uploads[0]?.key).toBeTruthy()
									expect(uploads[1]?.key).toBe(uploads[0]?.key)
									await click("Create automation")
									const automation = await until(
										async () =>
											(await owner.automations.list()).data.find((item) => item.name === name),
										"the Automation created from the recovered draft",
									)
									const saved = await owner.automations.retrieve(automation.id)
									const files = (await owner.files.list()).data
									expect(files).toHaveLength(1)
									expect(saved.resources).toEqual([
										expect.objectContaining({ type: "file", file_id: files[0]?.id }),
									])
									expect(saved.initial_events).toEqual([
										expect.objectContaining({
											type: "user.message",
											content: [{ type: "text", text: task }],
										}),
									])
									assert.ok(files[0])
									expect(Buffer.from(await owner.files.bytes(files[0].id))).toEqual(bytes)

									const location = `/automations/${saved.id}`
									await until(
										() => evaluate<boolean>(`location.pathname === ${JSON.stringify(location)}`),
										"the saved Automation opened in the dashboard",
									)
									workspaceReads.expire(reviewer.id, readingGroup.id)
									await click("Edit")
									await until(
										() => workspaceReads.saw(401),
										"the saved Agent and Environment reads are refused while signed out",
									)
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const field = document.getElementById("automation-message")
												if (!field || field.disabled) return false
												field.focus()
												field.select()
												return document.activeElement === field
											})()`),
										"the existing Automation task editor",
									)
									const editedTask = "Summarize both files for the next reading group."
									await send("Input.insertText", { text: editedTask })
									await send("Network.clearBrowserCookies")
									await pickAttachment(followUpPath)
									workspaceReads.renew()
									await renewAttachmentSignIn(browser)
									expect(await evaluate<string>("location.pathname")).toBe(location)
									expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStartedAt)
									expect(
										await evaluate<string>('document.getElementById("automation-message").value'),
									).toBe(editedTask)
									expect(uploads.map(({ status }) => status)).toEqual([401, 201, 401])
									expect((await owner.automations.retrieve(saved.id)).revision).toBe(saved.revision)
									await pressEnter(send)
									await until(
										() =>
											evaluate<boolean>(
												`document.body.innerText.includes(${JSON.stringify(followUp + " · read-only")})`,
											),
										"the additional File in the edited Automation",
									)
									await until(
										() => workspaceReads.saw(200),
										"the saved Agent and Environment are rechecked after sign-in",
									)
									await click("Save")
									const updated = await until(async () => {
										const candidate = await owner.automations.retrieve(saved.id)
										return candidate.revision > saved.revision ? candidate : undefined
									}, "the edited Automation saved at a new revision")
									const available = (await owner.files.list()).data
									const second = available.find(({ filename }) => filename === followUp)
									assert.ok(second)
									expect(available).toHaveLength(2)
									expect(updated.resources).toEqual(
										expect.arrayContaining([
											expect.objectContaining({ type: "file", file_id: files[0].id }),
											expect.objectContaining({ type: "file", file_id: second.id }),
										]),
									)
									expect(updated.resources).toHaveLength(2)
									expect(updated.initial_events).toEqual([
										expect.objectContaining({
											type: "user.message",
											content: [{ type: "text", text: editedTask }],
										}),
									])
									expect(Buffer.from(await owner.files.bytes(second.id))).toEqual(followUpBytes)
									expect(uploads.map(({ status }) => status)).toEqual([401, 201, 401, 201])
									expect(uploads[3]?.key).toBe(uploads[2]?.key)
									expect(uploads[2]?.key).not.toBe(uploads[0]?.key)
								}),
							)
						} finally {
							await owner.close()
						}
					})
				}).pipe(Effect.scoped),
			)
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	},
)

it.skipIf(!required && !chrome)(
	"confirms and recovers deleting the reviewed File without removing a same-name File or Artifact copy",
	{ timeout: 75_000, tags: ["acceptance"] },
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
						const filename = "June notes.txt"
						const original = "Notes from the first meeting."
						const newer = "Notes from the second meeting."
						const upload = async (text: string) => {
							const body = Buffer.from(text)
							const response = await apiFetch(
								`https://api.test/v1/files?${new URLSearchParams({ filename })}`,
								{
									method: "POST",
									headers: {
										authorization: `Bearer ${TEST_API_KEY}`,
										"content-type": "text/plain",
										"content-length": String(body.length),
									},
									body,
								},
							)
							expect(response.status).toBe(201)
							return decodeUploaded(await response.json())
						}
						const selected = await upload(original)
						const sibling = await upload(newer)
						const copy = await owner.artifacts.create({
							name: "Meeting archive",
							files: [{ path: filename, file_id: FileId.make(selected.id) }],
						})
						const writes: Array<{ path: string; status: number }> = []
						const dropReply: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const path = new URL(request.url).pathname
							const response = await apiFetch(request)
							if (request.method !== "DELETE" || !path.startsWith("/v1/files/")) {
								return response
							}
							writes.push({ path, status: response.status })
							if (writes.length !== 1 || !response.ok) {
								return response
							}
							await response.body?.cancel()
							return new Response(null, { status: 503 })
						}
						const filter = `/files?${new URLSearchParams({ filename: "June notes" })}`
						const location = (id: string) => `${filter}&file=${encodeURIComponent(id)}`
						const path = `/v1/files/${selected.id}`
						await withDashboard(dropReply, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: true,
								})
								const click = (name: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll("main button")].some(button => {
											if (button.disabled || button.textContent.trim() !== ${JSON.stringify(name)}) return false
											button.click()
											return true
										})`),
										name,
									)
								const shows = (value: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector("main")?.innerText.includes(${JSON.stringify(value)})`,
											),
										value,
									)
								const fileLink = (id: string) =>
									`[...document.querySelectorAll('main a[href]')].find(a => a.getAttribute('href') === ${JSON.stringify(location(id))})`
								const openFile = (id: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const link = ${fileLink(id)}
											if (!link) return false
											link.click()
											return true
										})()`),
										"the exact File row",
									)
								await send("Page.navigate", { url: origin + location(selected.id) })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await shows(original)
								await click("Delete")
								await shows("Existing Artifact copies keep their files.")
								expect(
									await evaluate<boolean>("document.documentElement.scrollWidth === innerWidth"),
								).toBe(true)
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.textContent.trim() === "Cancel"`),
									"focus on the safe action",
								)
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: "Escape",
									code: "Escape",
									windowsVirtualKeyCode: 27,
								})
								await send("Input.dispatchKeyEvent", {
									type: "keyUp",
									key: "Escape",
									code: "Escape",
									windowsVirtualKeyCode: 27,
								})
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.textContent.trim() === "Delete" && location.search.includes(${JSON.stringify(selected.id)})`,
										),
									"the Delete trigger regains focus while the selected File stays open",
								)
								expect(writes).toEqual([])
								expect(await owner.files.bytes(selected.id)).toEqual(
									new TextEncoder().encode(original),
								)
								await click("Delete")
								await openFile(sibling.id)
								await shows(newer)
								expect(
									await evaluate<boolean>(
										`document.getElementById("file-delete-confirmation") === null`,
									),
								).toBe(true)
								expect(writes).toEqual([])
								await openFile(selected.id)
								await shows(original)
								await click("Delete")
								await click("Delete file")
								await shows("The deletion may have completed.")
								await expect(owner.files.retrieve(selected.id)).rejects.toMatchObject({
									status: 404,
								})
								await click("Retry delete")
								await until(
									() =>
										evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(filter)}
										&& document.activeElement?.id === "file-library-search"
										&& (${fileLink(selected.id)}) === undefined
										&& (${fileLink(sibling.id)}) !== undefined`),
									"the same filtered library, with only the reviewed File removed",
								)
								await shows(`Deleted ${filename}.`)
								expect(writes).toEqual([
									{ path, status: 200 },
									{ path, status: 200 },
								])
								await send("Page.navigate", { url: origin + location(selected.id) })
								await shows("This File is no longer available.")
								expect(
									await evaluate<boolean>(
										`!document.querySelector('[aria-label="File details"]')?.innerText.includes(${JSON.stringify(original)})`,
									),
								).toBe(true)
							}),
						)
						await expect(owner.files.retrieve(selected.id)).rejects.toMatchObject({ status: 404 })
						await expect(owner.files.bytes(selected.id)).rejects.toMatchObject({ status: 404 })
						expect(await owner.files.bytes(sibling.id)).toEqual(new TextEncoder().encode(newer))
						expect(
							(await owner.artifacts.versions.file(copy.id, 1, { file: filename })).content,
						).toBe(original)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"lets a Session author preview one of two same-name Files before mounting it",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const filename = "meeting-notes.txt"
					const task = "Summarize the minutes."
					const original = "Move the meeting to Monday."
					const other = "Move the meeting to Friday."
					try {
						await owner.agents.create({ name: "Meeting assistant", model: "fixture" })
						await owner.environments.create({ name: "Workspace" })
						const upload = async (body: string) => {
							const response = await apiFetch(
								`https://api.test/v1/files?${new URLSearchParams({ filename, content_type: "text/plain" })}`,
								{
									method: "POST",
									headers: {
										authorization: `Bearer ${TEST_API_KEY}`,
										"content-length": String(Buffer.byteLength(body)),
									},
									body,
								},
							)
							expect(response.status).toBe(201)
							return decodeUploaded(await response.json()).id
						}
						expect(Buffer.byteLength(original)).toBe(Buffer.byteLength(other))
						const first = await upload(original)
						await delay(1100)
						const second = await upload(other)
						expect(first).not.toBe(second)
						const saved = (
							await Promise.all([owner.files.retrieve(first), owner.files.retrieve(second)])
						).map(({ id, filename, size, created_at }) => ({ id, filename, size, created_at }))
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, fill, choose, text } = connectionControls(browser)
								const { evaluate, send } = browser
								await send("Page.navigate", { url: origin + "/sessions/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await fill("#session-task", task)
								await openSessionContext(evaluate)
								await click("Choose a saved File")
								await choose("workspace-saved-file", second)
								const options = await evaluate<Record<string, string>>(`Object.fromEntries(
									Array.from(document.getElementById("workspace-saved-file").options, (option) => [
										option.value,
										option.textContent,
									]),
								)`)
								const expected = await evaluate<Record<string, string>>(`Object.fromEntries(
									${JSON.stringify(saved)}.map(({ id, filename, size, created_at }) => [
										id,
										filename + " · " + size + " bytes · Upload · Saved " +
											new Date(created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" }),
									]),
								)`)
								expect(new Set(Object.values(expected)).size).toBe(2)
								expect(options).toMatchObject(expected)
								await choose("workspace-saved-file", first)
								await click(`Preview selected ${filename} (new tab)`, "a")

								const preview = await browser.waitForTab(
									origin + `/files?${new URLSearchParams({ file: first })}`,
								)
								await until(
									() =>
										preview.evaluate<boolean>(
											`document.querySelector('[aria-label="File details"] pre')?.textContent === ${JSON.stringify(original)}`,
										),
									"the exact bytes of the selected File",
								)
								await send("Page.bringToFront")
								expect(await evaluate<string>("location.pathname")).toBe("/sessions/new")
								expect(
									await evaluate<string>('document.getElementById("session-task")?.value'),
								).toBe(task)
								expect(
									await evaluate<string>('document.getElementById("workspace-saved-file")?.value'),
								).toBe(first)
								expect(await evaluate<string>("document.body.innerText")).not.toContain(
									`${filename} · read-only`,
								)
								expect((await owner.sessions.list()).data).toEqual([])

								await until(
									() =>
										evaluate<boolean>(`Array.from(document.querySelectorAll('button')).some(button => {
											if (button.textContent.trim() !== 'Use file' || button.disabled) return false
											button.focus()
											return document.activeElement === button
										})`),
									"keyboard focus on Use file",
								)
								await pressEnter(send)
								await text(`${filename} · read-only`)
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.matches('button[aria-expanded="false"]') === true &&
												document.activeElement.textContent.trim() === 'Choose a saved File'`,
										),
									"focus returned to the saved-file control",
								)
								await click("Start session")
								const session = await until(
									async () => (await owner.sessions.list()).data[0],
									"the Session using the reviewed File",
								)
								expect((await owner.sessions.retrieve(session.id)).resources).toEqual([
									expect.objectContaining({ type: "file", file_id: first }),
								])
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

it.skipIf(!required && !chrome)(
	"finds an older File in setup and Files, previews and downloads it, and reuses its identity",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to the Chrome executable for this verification.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const bytes = Buffer.from("original,verified\n1,café\n")
					try {
						await owner.agents.create({ name: "Report reviewer", model: "fixture" })
						await owner.environments.create({ name: "Workspace" })
						const upload = async (filename: string, content = bytes) => {
							const response = await apiFetch(
								`https://api.test/v1/files?${new URLSearchParams({ filename })}`,
								{
									method: "POST",
									headers: {
										authorization: `Bearer ${TEST_API_KEY}`,
										"content-type": "text/csv",
										"content-length": String(content.length),
									},
									body: content,
								},
							)
							expect(response.status).toBe(201)
							return decodeUploaded(await response.json())
						}
						const target = await upload("Café %_!.csv")
						const created = Date.parse((await owner.files.retrieve(target.id)).created_at)
						expect(Number.isFinite(created)).toBe(true)
						await until(() => Date.now() > created, "a later creation time for the decoy Files")
						for (let index = 0; index < 25; index++) {
							await upload(`Café ${index}AB!.csv`)
						}
						await until(
							async () => (await owner.files.list({ limit: 50 })).data.length === 26,
							"all seeded Files to appear in the listing projection",
						)
						const page = await owner.files.list({ order: "desc", limit: 25 })
						// The distinction matters only when the intended File is absent from the picker’s first page.
						expect(page.data).toHaveLength(25)
						expect(page.data.map(({ id }) => id)).not.toContain(target.id)
						expect(page.data.every((file) => Date.parse(file.created_at) > created)).toBe(true)
						const contentReads: Array<string> = []
						const downloadReads: Array<string> = []
						const downloadChecks: Array<{ path: string; status: number }> = []
						const observe: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const path = new URL(request.url).pathname
							const response = await apiFetch(request)
							if (/^\/v1\/files\/[^/]+\/content$/u.test(path)) {
								if (request.method === "GET") {
									contentReads.push(path)
									if (!request.headers.has("range")) {
										downloadReads.push(path)
									}
								}
								if (request.method === "HEAD") {
									downloadChecks.push({ path, status: response.status })
								}
							}
							return response
						}
						await withDashboard(observe, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate, onDownloadProgress } = browser
								const contains = (value: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.body.innerText.includes(${JSON.stringify(value)})`,
											),
										value,
									)
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`Array.from(document.querySelectorAll('button')).some(button => {
											if (button.textContent.trim() !== ${JSON.stringify(label)} || button.disabled) return false;
											button.click();
											return true;
										})`),
										label,
									)
								const search = async (query: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const input = document.querySelector('#file-library-search, [aria-label="Search saved Files"]');
											if (!input) return false;
											input.focus();
											return true;
										})()`),
										"saved File search field",
									)
									await send("Input.insertText", { text: query })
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
									})
								}
								const clearSearch = async () => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const clear = [...document.querySelectorAll('main button')]
												.find(button => button.textContent.trim() === 'Clear' && button.getClientRects().length > 0);
											if (!clear) return false;
											clear.focus();
											return document.activeElement === clear;
										})()`),
										"keyboard focus on Clear",
									)
									const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
									await send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" })
									await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" })
									await until(
										() =>
											evaluate<boolean>(`document.activeElement?.matches('#file-library-search, [aria-label="Search saved Files"]') === true &&
											document.activeElement.value === ''`),
										"focus returned to the cleared filename search",
									)
								}
								const attach = async () => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const select = document.querySelector('#workspace-saved-file');
												const option = Array.from(select?.options ?? []).find(option =>
													option.value === ${JSON.stringify(target.id)});
												if (!option) return false;
												select.value = option.value;
												select.dispatchEvent(new Event("change", {bubbles: true}));
												return true;
											})()`),
										"the older matching File",
									)
									await click("Use file")
									await contains("Café %_!.csv · read-only")
									await until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.matches('button[aria-expanded="false"]') === true &&
													document.activeElement.textContent.trim() === 'Choose a saved File'`,
											),
										"focus returned to the saved-file control",
									)
								}
								await send("Page.navigate", { url: origin + "/sessions/new" })
								await enterDashboardKey({ evaluate, send }, TEST_API_KEY)
								await click("Sign in")
								await openSessionContext(evaluate)
								await click("Choose a saved File")
								await contains("Load more Files")
								await search("missing report")
								await contains("No saved Files match your search.")
								await clearSearch()
								await contains("Load more Files")
								await search("cafe\u0301 %_!")
								const options = () =>
									evaluate<Array<{ value: string; label: string }>>(
										`Array.from(document.querySelectorAll('#workspace-saved-file option'))
											.filter(option => option.value).map(option => ({value: option.value, label: option.textContent}))`,
									)
								await until(
									async () => (await options()).some(({ value }) => value === target.id),
									"the older matching File",
								)
								expect(await options()).toEqual([
									{ value: target.id, label: `Café %_!.csv · ${bytes.length} bytes · Upload` },
								])
								expect((await owner.sessions.list()).data).toEqual([])
								await attach()
								await click("Start session")
								const session = await until(
									async () => (await owner.sessions.list()).data[0],
									"the Session using the selected File",
								)
								expect((await owner.sessions.retrieve(session.id)).resources).toEqual([
									expect.objectContaining({ type: "file", file_id: target.id }),
								])
								await until(
									() =>
										evaluate<boolean>(`location.pathname === ${JSON.stringify("/sessions/" + session.id)} &&
										document.querySelector('[aria-label="Session transcript"]') !== null`),
									"the opened Session after the File was attached",
								)
								await send("Page.navigate", { url: origin + "/automations/new" })
								for (const [label, value] of [
									["Name", "Review saved report"],
									["Message", "Summarize the attached report."],
								] as const) {
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const label = Array.from(document.querySelectorAll('label')).find(
													label => label.textContent.trim() === ${JSON.stringify(label)});
												if (!label?.control) return false;
												label.control.focus();
												return true;
											})()`),
										label,
									)
									await send("Input.insertText", { text: value })
								}
								await click("On demand")
								await click("Resources and credentials")
								await click("Choose a saved File")
								await search("café %_!")
								expect((await owner.automations.list()).data).toEqual([])
								await attach()
								await click("Create automation")
								const automation = await until(
									async () => (await owner.automations.list()).data[0],
									"the Automation using the saved File",
								)
								expect((await owner.automations.retrieve(automation.id)).resources).toEqual([
									expect.objectContaining({ type: "file", file_id: target.id }),
								])
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/automations/" + automation.id)}`,
										),
									"the saved Automation in the dashboard",
								)
								const follow = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`Array.from(document.querySelectorAll('a')).some((link) => {
										if (link.textContent.trim() !== ${JSON.stringify(label)}) return false;
										link.click(); return true;
									})`),
										label,
									)
								await follow("Files")
								await contains("Load more Files")
								expect(await evaluate<string>("document.body.innerText")).not.toContain(
									"Café %_!.csv",
								)
								await search("missing report")
								await contains("No saved Files match your search.")
								await clearSearch()
								await contains("Load more Files")
								expect(await evaluate<string>("location.search")).toBe("")
								await search("cafe\u0301 %_!")
								expect(contentReads).toEqual([])
								await follow("Café %_!.csv")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('pre')?.textContent === ${JSON.stringify(bytes.toString())}`,
										),
									"the exact saved File content",
								)
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement === document.querySelector('[aria-label="File details"] h2')`,
										),
									"keyboard focus on the selected File",
								)
								expect(await evaluate<string>("document.title")).toBe("Café %_!.csv · Checkfu")
								const previewPlacement = () =>
									evaluate<{
										tableTop: number
										tableRight: number
										detailsLeft: number
										detailsBottom: number
									}>(`(() => {
									const table = document.querySelector('main table').getBoundingClientRect();
									const details = document.querySelector('[aria-label="File details"]').getBoundingClientRect();
									return { tableTop: table.top, tableRight: table.right, detailsLeft: details.left, detailsBottom: details.bottom };
								})()`)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 1280,
									height: 900,
									deviceScaleFactor: 1,
									mobile: false,
								})
								const expectFilenameSearch = async () => {
									expect(await send("Accessibility.getFullAXTree")).toMatchObject({
										nodes: expect.arrayContaining([
											expect.objectContaining({
												ignored: false,
												role: expect.objectContaining({ value: "searchbox" }),
												name: expect.objectContaining({ value: "Filename" }),
											}),
										]),
									})
								}
								await expectFilenameSearch()
								const wide = await previewPlacement()
								expect(wide.detailsLeft).toBeGreaterThanOrEqual(wide.tableRight)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 640,
									height: 800,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await expectFilenameSearch()
								const narrow = await previewPlacement()
								expect(narrow.detailsBottom).toBeLessThanOrEqual(narrow.tableTop)
								await send("Emulation.clearDeviceMetricsOverride")
								const contentPath = `/v1/files/${target.id}/content`
								expect(contentReads).toEqual([contentPath])
								const downloads = await mkdtemp(join(tmpdir(), "files-library-"))
								let downloaded = false
								const stopDownload = onDownloadProgress(({ state }) => {
									downloaded ||= state === "completed"
								})
								try {
									await send("Browser.setDownloadBehavior", {
										behavior: "allow",
										downloadPath: downloads,
										eventsEnabled: true,
									})
									const download = () =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('[aria-label="File details"] button, [aria-label="File details"] a')].some(control => {
												if (control.textContent.trim() !== 'Download' || control.disabled) return false;
												control.click(); return true;
											})`),
											"the selected File’s download control",
										)
									const selectedUrl = await evaluate<string>("location.href")
									const documentStart = await evaluate<number>("performance.timeOrigin")
									expect(
										await evaluate<number>(
											'fetch("/auth/sign-out", { method: "POST" }).then(response => response.status)',
										),
									).toBe(204)
									await download()
									await contains("Sign in again to download saved files.")
									expect(downloaded).toBe(false)
									expect(contentReads).toEqual([contentPath])
									expect(downloadReads).toEqual([])
									expect(downloadChecks).toEqual([{ path: contentPath, status: 401 }])

									await until(
										() =>
											evaluate<boolean>(`(() => {
											const link = [...document.querySelectorAll('[aria-label="File details"] a')].find(link => link.textContent.trim() === 'Sign in (new tab)');
											if (!link || link.target !== '_blank') return false;
											link.focus(); return document.activeElement === link;
										})()`),
										"sign-in from the File details",
									)
									await pressEnter(send)
									const login = await browser.waitForTab(origin + "/sign-in")
									await enterDashboardKey(login, TEST_API_KEY)
									await connectionControls(login).click("Sign in")
									await until(
										() => login.evaluate<boolean>('location.pathname === "/sessions"'),
										"the restored dashboard sign-in",
									)
									await send("Page.bringToFront")
									expect(await evaluate<string>("location.href")).toBe(selectedUrl)
									expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
									await download()
									await until(() => downloaded, "the File download")
									expect(await readFile(join(downloads, "Café %_!.csv"))).toEqual(bytes)
									expect(downloadChecks).toEqual([
										{ path: contentPath, status: 401 },
										{ path: contentPath, status: 200 },
									])
								} finally {
									stopDownload()
									await rm(downloads, { recursive: true, force: true })
								}
								expect(downloadReads).toEqual([contentPath])
								expect(contentReads.every((path) => path === contentPath)).toBe(true)
								await follow("Use in new session")
								await contains("Café %_!.csv · read-only")
								expect(
									await evaluate<string>("new URL(location.href).searchParams.get('file')"),
								).toBe(target.id)
								await evaluate("history.back()")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('pre')?.textContent === ${JSON.stringify(bytes.toString())}`,
										),
									"the same File preview after Back",
								)
								const restored = await evaluate<string>("location.search")
								expect(new URLSearchParams(restored).get("filename")).toBe("cafe\u0301 %_!")
								expect(new URLSearchParams(restored).get("file")).toBe(target.id)
								await follow("Use in new session")
								await contains("Café %_!.csv · read-only")
								await click("Start session")
								const again = await until(
									async () =>
										(await owner.sessions.list()).data.find(({ id }) => id !== session.id),
									"the Session from Files",
								)
								expect((await owner.sessions.retrieve(again.id)).resources).toEqual([
									expect.objectContaining({ type: "file", file_id: target.id }),
								])
								expect(Buffer.from(await owner.files.bytes(target.id))).toEqual(bytes)
								expect((await owner.files.list()).data).toHaveLength(26)

								const decoyBytes = Buffer.from("revision,verified\n2,café\n")
								const decoy = await upload("Café %_!.csv", decoyBytes)
								expect(decoy.id).not.toBe(target.id)
								expect(Buffer.from(await owner.files.bytes(decoy.id))).toEqual(decoyBytes)
								const [mounted] = (await owner.sessions.retrieve(again.id)).resources
								assert.ok(mounted?.type === "file")
								const resourcePanel = `Array.from(document.querySelectorAll('[aria-label="Session activity and settings"] summary'))
									.find(summary => summary.textContent.trim() === 'Resources (1)')`
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/sessions/" + again.id)} && !!(${resourcePanel})`,
										),
									"the mounted resource panel on the new Session",
								)
								await evaluate(`(${resourcePanel}).click()`)
								const beforeMountPreview = contentReads.length
								await until(
									() =>
										evaluate<boolean>(`Array.from((${resourcePanel}).closest('details').querySelectorAll('a')).some(link => {
										if (link.textContent.trim() !== ${JSON.stringify(mounted.mount_path)} || !link.getClientRects().length) return false
										link.click()
										return true
									})`),
									"the mounted File link in Session resources",
									10_000,
								)
								await until(
									() =>
										evaluate<boolean>(`location.pathname === '/files' && new URL(location.href).searchParams.get('file') === ${JSON.stringify(target.id)} &&
										document.querySelector('[aria-label="File details"] pre')?.textContent === ${JSON.stringify(bytes.toString())}`),
									"the original mounted File preview despite a newer File with the same name",
								)
								expect(contentReads.slice(beforeMountPreview)).toEqual([contentPath])

								const press = async (key: string, windowsVirtualKeyCode: number) => {
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key,
										code: key,
										windowsVirtualKeyCode,
									})
									await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key })
								}
								const rows = "[...document.querySelectorAll('table tbody a')]"
								const rowFor = (id: string) =>
									`${rows}.find(link => new URL(link.href).searchParams.get('file') === ${JSON.stringify(id)})`
								await contains("Load more Files")
								expect(
									await evaluate<boolean>(`!!(${rowFor(decoy.id)}) && !(${rowFor(target.id)})`),
								).toBe(true)
								await press("Tab", 9)
								expect(await evaluate<string>("document.activeElement?.textContent.trim()")).toBe(
									"Close details",
								)
								await press("Enter", 13)
								await until(
									() =>
										evaluate<boolean>(`!new URLSearchParams(location.search).has('file') &&
											document.activeElement?.id === 'file-library-search'`),
									"closing an unloaded File to return focus to the Filename search",
									8000,
								)
								expect(contentReads.slice(beforeMountPreview)).toEqual([contentPath])

								const filter = "cafe\u0301 %_!"
								await search(filter)
								await until(
									() =>
										evaluate<boolean>(
											`${rows}.length === 2 && !!(${rowFor(target.id)}) && !!(${rowFor(decoy.id)})`,
										),
									"both same-name Files in the filtered results",
								)
								const [older, newer] = await Promise.all([
									owner.files.retrieve(target.id),
									owner.files.retrieve(decoy.id),
								])
								expect(older.size).toBe(newer.size)
								const expectedRows = [newer, older].map(({ id, created_at }) => ({
									label: shortId(id),
									id,
									saved: created_at,
								}))
								expect(
									await evaluate(`(${rows}).map(link => {
									const idLabel = document.getElementById(link.getAttribute('aria-describedby'));
									return { label: idLabel?.innerText, id: idLabel?.title, saved: link.closest('tr').querySelector('time')?.dateTime };
								})`),
								).toEqual(expectedRows)
								await evaluate(`(${rows}).find(link => {
									const idLabel = document.getElementById(link.getAttribute('aria-describedby'));
									return idLabel?.innerText === ${JSON.stringify(shortId(target.id))};
								}).focus()`)
								await press("Enter", 13)
								await until(
									() =>
										evaluate<boolean>(`document.activeElement === document.querySelector('[aria-label="File details"] h2') &&
										document.querySelector('[aria-label="File details"] pre')?.textContent === ${JSON.stringify(bytes.toString())}`),
									"the original File opens with focus in its preview",
								)
								expect(
									await evaluate<string>(
										`Array.from(document.querySelectorAll('[aria-label="File details"] dt')).find(term => term.textContent === 'Saved')?.nextElementSibling?.querySelector('time')?.dateTime`,
									),
								).toBe(older.created_at)
								await send("Browser.grantPermissions", {
									origin,
									permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
								})
								await connectionControls(browser).click("Copy file ID")
								await until(
									() =>
										evaluate<boolean>(
											`navigator.clipboard.readText().then(text => text === ${JSON.stringify(target.id)})`,
										),
									"the exact File ID copied to the clipboard",
								)
								await press("Escape", 27)
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const query = new URLSearchParams(location.search);
										return !query.has('file') && query.get('filename') === ${JSON.stringify(filter)} &&
												document.activeElement === (${rowFor(target.id)});
									})()`),
									"Escape to return focus to the original File in the unchanged results",
									8000,
								)
								expect(await evaluate<string>("document.title")).toBe("Files · Checkfu")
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

it.skipIf(!required && !chrome)(
	"drops one File, recovers its lost reply through sign-in, and mounts the original File in a Session",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the Files library upload.")
		const directory = await mkdtemp(join(tmpdir(), "library-upload-"))
		try {
			const filename = `reading-room-${"catalog-index-revision-".repeat(5)}notes.txt`
			const bytes = Buffer.from("Reading group · Thursday\nBring two questions.\n")
			const path = join(directory, filename)
			const otherPath = join(directory, "additional-notes.txt")
			await Promise.all([writeFile(path, bytes), writeFile(otherPath, "A second file.")])
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const { apiFetch } = yield* makeTestServer
						yield* Effect.promise(async () => {
							const owner = new Checkfu({
								dangerouslyAllowBrowser: true,
								baseURL: "https://api.test",
								apiKey: TEST_API_KEY,
								fetch: apiFetch,
							})
							const uploads: Array<{
								key: string | null
								status: number
								lifetime: string | null
							}> = []
							const firstReply = Promise.withResolvers<void>()
							const oneDay = 86_400
							let refusedListRead = false
							let recoveredListRead = false
							const loseFirstReply: typeof fetch = async (input, init) => {
								const request = new Request(input, init)
								const response = await apiFetch(request)
								const url = new URL(request.url)
								if (url.pathname !== "/v1/files") {
									return response
								}
								if (request.method !== "POST") {
									refusedListRead ||= response.status === 401
									recoveredListRead ||= refusedListRead && response.ok
									return response
								}
								uploads.push({
									key: request.headers.get("idempotency-key"),
									status: response.status,
									lifetime: url.searchParams.get("expires_in_seconds"),
								})
								if (uploads.length !== 1) {
									return response
								}
								expect(response.status).toBe(201)
								await firstReply.promise
								return Response.json({ message: "The upload reply was lost." }, { status: 503 })
							}
							try {
								await owner.agents.create({
									name: "Meeting notes reviewer",
									model: "gpt-4o-mini",
								})
								await owner.environments.create({ name: "Reading workspace" })
								await withDashboard(loseFirstReply, (origin) =>
									withChrome(chrome, async (browser) => {
										const { evaluate, send } = browser
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: true,
										})
										const click = (label: string) =>
											until(
												() =>
													evaluate<boolean>(`[...document.querySelectorAll("button")].some(button => {
										if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false
										button.click()
										return true
									})`),
												label,
											)
										await send("Page.navigate", { url: origin + "/files" })
										await enterDashboardKey({ evaluate, send }, TEST_API_KEY)
										await click("Sign in")
										const uploadToggle = `document.querySelector('button[aria-controls="file-library-upload"]')`
										const browserIsBrowsing = () =>
											evaluate<boolean>(`
											${uploadToggle}?.getAttribute("aria-expanded") === "false" &&
											document.querySelector("#file-library-upload")?.hidden === true &&
											document.querySelector("#file-library-search")?.getClientRects().length > 0
										`)
										await until(browserIsBrowsing, "the Files list with upload closed")
										await click("Upload file")
										const retention = `document.querySelector(
											'[aria-label="Upload file"] select[id="workspace-upload-retention"]'
										)`
										await until(
											() =>
												evaluate<boolean>(
													`${retention}?.selectedOptions[0].textContent === "Until deleted"`,
												),
											"the default file retention",
										)
										await evaluate(`(() => {
											const select = ${retention};
											select.value = ${JSON.stringify(String(oneDay))};
											select.dispatchEvent(new Event("change", { bubbles: true }));
										})()`)
										const dropFiles = async (files: ReadonlyArray<string>) => {
											const point = await until(
												() =>
													evaluate<{ x: number; y: number } | null>(`(() => {
													const upload = document.querySelector('[aria-label="Upload file"] > div')
													if (!upload) return null
													const { left, top } = upload.getBoundingClientRect()
													return { x: left + 16, y: top + 8 }
												})()`),
												"the Files library upload target",
											)
											const drag = { ...point, data: { items: [], files, dragOperationsMask: 1 } }
											await send("Input.dispatchDragEvent", { ...drag, type: "dragEnter" })
											await send("Input.dispatchDragEvent", { ...drag, type: "dragOver" })
											await send("Input.dispatchDragEvent", { ...drag, type: "drop" })
										}
										const uploadState = () =>
											evaluate<{
												status: string | null
												pickerVisible: boolean
												cancelFits: boolean
												pageFits: boolean
											}>(`(() => {
												const upload = document.querySelector('[aria-label="Upload file"]')
												const cancel = [...upload.querySelectorAll('button')].find(button => button.textContent === 'Cancel upload')
												const frame = upload.getBoundingClientRect()
												const button = cancel?.getBoundingClientRect()
												return {
													status: upload.querySelector('[role="status"]')?.textContent.trim() ?? null,
													pickerVisible: !!upload.querySelector('input[type="file"]')?.getClientRects().length,
													cancelFits: !!button?.width && !cancel.disabled && button.left >= frame.left && button.right <= frame.right,
													pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
												}
											})()`)
										try {
											await dropFiles([path, otherPath])
											await until(
												() =>
													evaluate<boolean>(`document.querySelector('[aria-label="Upload file"] [role="alert"]')
													?.textContent.includes("Drop one file at a time.") === true`),
												"the explanation when dropping more than one File",
											)
											expect(uploads).toHaveLength(0)
											await dropFiles([path])
											await until(
												() => uploads.length === 1,
												"the committed upload with its reply held",
											)
											expect(await evaluate<boolean>(`${retention}.disabled`)).toBe(true)
											expect(await evaluate<boolean>(`${uploadToggle}.disabled`)).toBe(true)
											await dropFiles([otherPath])
											expect(await uploadState()).toEqual({
												status: `Uploading ${filename}…`,
												pickerVisible: false,
												cancelFits: true,
												pageFits: true,
											})
										} finally {
											firstReply.resolve()
										}
										await until(
											() =>
												evaluate<boolean>(
													`document.body.innerText.includes("The file could not be uploaded (503)")`,
												),
											"the upload recovery message",
										)
										expect(await uploadState()).toEqual({
											status: filename,
											pickerVisible: true,
											cancelFits: true,
											pageFits: true,
										})
										const saved = await until(
											async () => (await owner.files.list({ filename })).data[0],
											"the File committed before the reply was lost",
										)
										assert.ok(saved.expires_at)
										expect(Date.parse(saved.expires_at) - Date.parse(saved.created_at)).toBe(
											oneDay * 1000,
										)
										const documentStartedAt = await evaluate<number>("performance.timeOrigin")
										await send("Network.clearBrowserCookies")
										const authStatus = () =>
											evaluate<number>('fetch("/auth/session").then(response => response.status)')
										expect(await authStatus()).toBe(401)
										await click("Retry upload")
										await until(
											() =>
												evaluate<boolean>(
													`!!document.querySelector('#file-upload-sign-in-key, [aria-label="Upload file"] a[href="/sign-in"]')`,
												),
											"the upload recovery prompt after the refused retry",
										)
										expect(
											await evaluate<boolean>(
												'!!document.getElementById("file-upload-sign-in-key")',
											),
										).toBe(true)
										await until(
											() =>
												evaluate<boolean>(
													'document.activeElement?.id === "file-upload-sign-in-key"',
												),
											"keyboard focus on the upload sign-in field",
										)
										expect(uploads[1]).toEqual({
											key: uploads[0]?.key,
											status: 401,
											lifetime: String(oneDay),
										})
										await until(async () => refusedListRead, "the signed-out file list read")
										await evaluate<void>(`(() => {
											for (const value of ["hidden", "visible"]) {
												Object.defineProperty(document, "visibilityState", { configurable: true, value })
												document.dispatchEvent(new Event("visibilitychange"))
											}
											Reflect.deleteProperty(document, "visibilityState")
										})()`)
										const signIn = async (key: string) => {
											expect(await evaluate<string>("document.activeElement?.id")).toBe(
												"file-upload-sign-in-key",
											)
											await evaluate<void>(`document.activeElement.select()`)
											await send("Input.insertText", { text: key })
											await click("Sign in")
										}
										await signIn("fixture-rejected-key")
										await until(
											() =>
												evaluate<boolean>(
													`document.activeElement?.id === "file-upload-sign-in-key" &&
													document.querySelector('[aria-label="Upload file"]').innerText.includes("That key was not accepted.")`,
												),
											"focus on the key field after a refused sign-in",
										)
										expect(uploads).toHaveLength(2)
										await signIn(TEST_API_KEY)
										await until(() => recoveredListRead, "the authenticated File list read")
										await until(
											() =>
												evaluate<boolean>(`document.activeElement?.textContent === "Retry upload"`),
											"keyboard focus back on the upload retry",
										)
										expect((await uploadState()).status).toBe(filename)
										expect(
											await evaluate<boolean>(`${retention}.disabled &&
											${retention}.selectedOptions[0].textContent === "1 day"`),
										).toBe(true)
										expect(await evaluate<string>("location.pathname")).toBe("/files")
										expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStartedAt)
										expect(uploads).toHaveLength(2)
										const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
										await send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" })
										await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" })
										await until(
											() => uploads[2],
											"the explicit upload replay after keyboard activation",
										)
										await until(
											() =>
												evaluate<boolean>(`new URLSearchParams(location.search).get("file") ===
										${JSON.stringify(saved.id)} &&
										document.querySelector('[aria-label="File details"] pre')?.textContent === ${JSON.stringify(bytes.toString())} &&
										Array.from(document.querySelectorAll('[aria-label="File details"] dt')).find(term => term.textContent === 'Expires')?.nextElementSibling?.querySelector('time')?.dateTime === ${JSON.stringify(saved.expires_at)}`),
											"the originally saved File with its exact preview and expiration",
										)
										expect(uploads).toHaveLength(3)
										expect(uploads[0]?.key).toBeTruthy()
										expect(uploads[2]?.key).toBe(uploads[0]?.key)
										expect(uploads.map(({ lifetime }) => lifetime)).toEqual([
											String(oneDay),
											String(oneDay),
											String(oneDay),
										])
										await until(browserIsBrowsing, "the saved File details with upload closed")
										await click("Upload file")
										expect(
											await evaluate<boolean>(`!${retention}.disabled &&
											${retention}.selectedOptions[0].textContent === "Until deleted"`),
										).toBe(true)
										await click("Close upload")
										await until(browserIsBrowsing, "the Files list after closing the upload form")
										expect((await owner.files.list({ filename })).data.map(({ id }) => id)).toEqual(
											[saved.id],
										)
										expect(Buffer.from(await owner.files.bytes(saved.id))).toEqual(bytes)
										expect((await owner.files.retrieve(saved.id)).expires_at).toBe(saved.expires_at)
										expect(
											(await owner.files.list({ filename: "additional-notes.txt" })).data,
										).toEqual([])
										const rowLink = `[...document.querySelectorAll('table tbody a')].find(
											link => new URL(link.href).searchParams.get('file') === ${JSON.stringify(saved.id)})`
										const layout = await until(
											() =>
												evaluate<{
													name: string
													source: string
													size: string
													viewportWidth: number
													contentWidth: number
													cellsFit: boolean
												} | null>(`(() => {
													const link = ${rowLink};
													if (!link) return null;
													const row = link.closest('tr');
													const viewport = link.closest('table').parentElement;
													const bounds = viewport.getBoundingClientRect();
													return {
														name: link.textContent,
														source: row.cells[1].textContent,
														size: row.cells[2].textContent,
														viewportWidth: viewport.clientWidth,
														contentWidth: viewport.scrollWidth,
														cellsFit: [...link.getClientRects(), ...row.cells[1].getClientRects(), ...row.cells[2].getClientRects()]
															.every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1),
													};
												})()`),
											"the saved File row in the phone-width list",
										)
										expect(layout.name).toBe(filename)
										expect(layout.source).toBe("Upload")
										expect(layout.size).toBe(`${saved.size} B`)
										expect(layout.contentWidth).toBe(layout.viewportWidth)
										expect(layout.cellsFit).toBe(true)
										await send("Emulation.clearDeviceMetricsOverride")
										await until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll("a")].some(link => {
												if (link.textContent !== "Use in new session") return false
												link.click()
												return true
											})`),
											"the Session action for the uploaded File",
										)
										await until(
											() =>
												evaluate<boolean>(`location.pathname === "/sessions/new" &&
												new URLSearchParams(location.search).get("file") === ${JSON.stringify(saved.id)} &&
												document.querySelector("main")?.innerText.includes(${JSON.stringify(filename + " · read-only")})`),
											"the uploaded File selected in Session setup",
										)
										await click("Start session")
										const sessionId = await until(
											() =>
												evaluate<string | null>(
													`location.pathname.match(/^\\/sessions\\/(sess_[^/]+)$/)?.[1] ?? null`,
												),
											"the Session started from the Files library",
										)
										expect((await owner.sessions.retrieve(sessionId)).resources).toEqual([
											expect.objectContaining({ type: "file", file_id: saved.id }),
										])
									}),
								)
							} finally {
								await owner.close()
							}
						})
					}),
				),
			)
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	},
)

it.skipIf(!required && !chrome)(
	"renews sign-in for a Session attachment and starts the task with both original File identities",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to the Chrome executable for this verification.")
		const directory = await mkdtemp(join(tmpdir(), "session-input-"))
		const inputs = [
			{
				folder: "first",
				name: "sum.ts",
				mount: "sum.ts",
				bytes: Buffer.from("export const sum = (a: number, b: number) => a + b\n// café\n"),
			},
			{
				folder: "second",
				name: "sum.ts",
				mount: "incoming/sum.ts",
				bytes: Buffer.from([0, 1, 255, 128, 10]),
			},
		]
		try {
			for (const input of inputs) {
				await mkdir(join(directory, input.folder))
				await writeFile(join(directory, input.folder, input.name), input.bytes)
			}
			await Effect.runPromise(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					yield* Effect.promise(async () => {
						const uploadKeys: Array<string | null> = []
						const uploadStatuses: Array<number> = []
						const sessionKeys: Array<string | null> = []
						const uploadedIds: Array<string> = []
						const workspaceReads = interruptedWorkspaceReads(apiFetch)
						let loseReply = true
						let loseSessionReply = true
						const interrupted: typeof globalThis.fetch = async (input, init) => {
							const request = new Request(input, init)
							const upload =
								request.method === "POST" && new URL(request.url).pathname === "/v1/files"
							const createSession =
								request.method === "POST" && new URL(request.url).pathname === "/v1/sessions"
							if (upload) {
								uploadKeys.push(request.headers.get("idempotency-key"))
							}
							if (createSession) {
								sessionKeys.push(request.headers.get("idempotency-key"))
							}
							const response = await workspaceReads.fetch(request)
							if (upload) {
								uploadStatuses.push(response.status)
								if (response.ok) {
									uploadedIds.push(decodeUploaded(await response.clone().json()).id)
								}
							}
							if (upload && loseReply) {
								loseReply = false
								await response.body?.cancel()
								return new Response(null, { status: 503 })
							}
							if (createSession && loseSessionReply) {
								expect(response.status).toBe(201)
								loseSessionReply = false
								await response.body?.cancel()
								return new Response(null, { status: 503 })
							}
							return response
						}
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const reviewer = await owner.agents.create({
								name: "Code reviewer",
								model: "fixture",
							})
							const environment = await owner.environments.create({ name: "Workspace" })
							workspaceReads.expire(reviewer.id, environment.id)
							await withDashboard(interrupted, (origin) =>
								withChrome(chrome, async ({ send, evaluate, onEvent }) => {
									const contains = (value: string) =>
										until(
											() =>
												evaluate<boolean>(
													`(document.body?.innerText ?? "").includes(${JSON.stringify(value)})`,
												),
											value,
										)
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(
													`Array.from(document.querySelectorAll('button')).some(button => { if (button.textContent.trim() !== ${JSON.stringify(label)} || button.disabled) return false; button.click(); return true })`,
												),
											label,
										)
									await send("Page.navigate", {
										url: origin + "/sessions/new?environment=" + environment.id,
									})
									await enterDashboardKey({ evaluate, send }, TEST_API_KEY)
									await click("Sign in")
									await contains("New session")
									await openSessionContext(evaluate)
									await until(
										() => evaluate<boolean>("document.querySelector('input[type=file]') !== null"),
										"file attachment control",
									)
									const task = "Review sum.ts.\n  Keep both attached files unchanged. Café 🧪\n"
									await evaluate("document.querySelector('textarea').focus()")
									await send("Input.insertText", { text: task })
									const pressKey = async (
										key: string,
										code: string,
										windowsVirtualKeyCode: number,
									) => {
										const event = { key, code, windowsVirtualKeyCode }
										await send("Input.dispatchKeyEvent", { ...event, type: "keyDown" })
										await send("Input.dispatchKeyEvent", { ...event, type: "keyUp" })
									}
									let opened: number | undefined
									onEvent("Page.fileChooserOpened", (event) => {
										if (
											typeof event === "object" &&
											event !== null &&
											"mode" in event &&
											event.mode === "selectSingle" &&
											"backendNodeId" in event &&
											typeof event.backendNodeId === "number"
										) {
											opened = event.backendNodeId
										}
									})
									await send("Page.setInterceptFileChooserDialog", { enabled: true })
									for (const input of inputs) {
										await until(async () => {
											if (
												await evaluate<boolean>(
													`document.activeElement?.matches('input[type="file"]:focus-visible')`,
												)
											) {
												return true
											}
											await pressKey("Tab", "Tab", 9)
											return false
										}, "keyboard focus on the attachment chooser")
										expect(
											await evaluate<number>(
												`parseFloat(getComputedStyle(document.activeElement).outlineWidth)`,
											),
										).toBeGreaterThan(0)
										opened = undefined
										await pressKey(" ", "Space", 32)
										const backendNodeId = await until(
											() => opened,
											"the native single-file chooser",
										)
										await send("DOM.setFileInputFiles", {
											backendNodeId,
											files: [join(directory, input.folder, input.name)],
										})
										if (input === inputs[0]) {
											await contains("The file could not be uploaded")
											await evaluate(`document.querySelector('#session-context > summary').click()`)
											await until(
												() =>
													evaluate<boolean>(
														"document.getElementById('session-context')?.open === false",
													),
												"the resource group collapsed during attachment recovery",
											)
											await click("Review attachment")
											await until(
												() =>
													evaluate<boolean>(`document.getElementById('session-context')?.open === true &&
													document.activeElement?.id === 'session-attachment'`),
												"the attachment recovery visible and focused",
											)
											expect(
												await evaluate<boolean>(
													"Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === 'Start session').disabled",
												),
											).toBe(true)
											await contains(input.name)
											const documentStartedAt = await evaluate<number>("performance.timeOrigin")
											await send("Network.clearBrowserCookies")
											expect(
												await evaluate<number>(
													'fetch("/auth/session").then(reply => reply.status)',
												),
											).toBe(401)
											await click("Retry attachment")
											await until(
												() => workspaceReads.saw(401),
												"the selected Session Agent and Environment reads are refused while signed out",
											)
											workspaceReads.renew()
											await renewAttachmentSignIn({ evaluate, send })
											expect(await evaluate<string>("location.pathname")).toBe("/sessions/new")
											expect(await evaluate<number>("performance.timeOrigin")).toBe(
												documentStartedAt,
											)
											expect(
												await evaluate<string>("document.querySelector('textarea').value"),
											).toBe(task)
											expect(uploadStatuses).toEqual([201, 401])
											expect(sessionKeys).toEqual([])
											await pressEnter(send)
										}
										await contains(input.name + " · read-only")
										if (input === inputs[0]) {
											await until(
												() => workspaceReads.saw(200),
												"the selected Session Agent and Environment are rechecked after sign-in",
											)
										}
									}
									await send("Page.setInterceptFileChooserDialog", { enabled: false })
									await contains("Choose File paths that are neither equal nor inside one another.")
									expect(
										await evaluate<boolean>(
											"Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === 'Start session').disabled",
										),
									).toBe(true)
									await evaluate(
										"Array.from(document.querySelectorAll('label')).filter(label => label.textContent.trim() === 'File mount path')[1].control.focus()",
									)
									await send("Input.insertText", { text: inputs[1]!.mount })
									await click("Start session")
									await until(
										() => evaluate<boolean>("document.querySelector('[role=alert]') !== null"),
										"the failed session response",
									)
									expect(await evaluate<string>("document.querySelector('textarea').value")).toBe(
										task,
									)
									await click("Start session")
									const session = await until(
										async () => (await owner.sessions.list()).data[0],
										"the session created from uploads",
									)
									await until(
										() =>
											evaluate<boolean>(
												`location.pathname === ${JSON.stringify("/sessions/" + session.id)}`,
											),
										"session navigation",
									)
									const saved = await owner.sessions.retrieve(session.id)
									expect((await owner.sessions.list()).data).toHaveLength(1)
									const messages = await owner.sessions.events.list(session.id, {
										types: ["user.message"],
									})
									expect(messages.data).toHaveLength(1)
									expect(messages.data[0]).toMatchObject({
										content: [{ type: "text", text: task }],
									})
									expect(sessionKeys).toHaveLength(2)
									expect(sessionKeys[0]).toBeTruthy()
									expect(sessionKeys[1]).toBe(sessionKeys[0])
									expect(saved.resources).toHaveLength(inputs.length)
									const files = (await owner.files.list()).data
									expect(files).toHaveLength(inputs.length)
									expect(uploadStatuses).toEqual([201, 401, 201, 201])
									expect(uploadKeys).toHaveLength(4)
									expect(uploadKeys[0]).toBeTruthy()
									expect(uploadKeys[1]).toBe(uploadKeys[0])
									expect(uploadKeys[2]).toBe(uploadKeys[0])
									expect(uploadKeys[3]).not.toBe(uploadKeys[0])
									expect(uploadedIds).toHaveLength(3)
									expect(uploadedIds[1]).toBe(uploadedIds[0])
									expect(uploadedIds[2]).not.toBe(uploadedIds[0])
									for (const input of inputs) {
										const resource = saved.resources.find(
											(value) =>
												value.type === "file" &&
												value.mount_path === "/mnt/session/uploads/" + input.mount,
										)
										assert.ok(resource?.type === "file")
										const file = files.find((value) => value.id === resource.file_id)
										assert.ok(file)
										expect(file.filename).toBe(input.name)
										expect(Buffer.from(await owner.files.bytes(file.id))).toEqual(input.bytes)
									}
									await send("Page.navigate", { url: origin + "/sessions/new" })
									await contains("New session")
									await openSessionContext(evaluate)
									await until(
										() => evaluate<boolean>("document.querySelector('input[type=file]') !== null"),
										"file attachment control",
									)
									const document = await send("DOM.getDocument")
									assert.ok(document?.root)
									const field = await send("DOM.querySelector", {
										nodeId: document.root.nodeId,
										selector: "input[type=file]",
									})
									assert.ok(field?.nodeId)
									await send("DOM.setFileInputFiles", {
										nodeId: field.nodeId,
										files: [join(directory, "first", "sum.ts")],
									})
									await contains("sum.ts · read-only")
									const removed = (await owner.files.list()).data.find(
										(file) => !files.some((original) => original.id === file.id),
									)
									assert.ok(removed)
									await owner.files.delete(removed.id)
									await click("Start session")
									await contains("This saved file is no longer available.")
									expect(
										await evaluate<boolean>(
											"Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === 'Start session').disabled",
										),
									).toBe(true)
									expect((await owner.sessions.list()).data.map((value) => value.id)).toEqual([
										session.id,
									])
								}),
							)
						} finally {
							await owner.close()
						}
					})
				}).pipe(Effect.scoped),
			)
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	},
)
