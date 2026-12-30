import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { startToolPauseFixture, toolPauseExample } from "../../api/test/workerd/ToolPauseFixture.ts"
import { TEST_API_KEY as WORKERD_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openSessionOptions, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"adds an Artifact version from saved Files without overwriting a competing revision",
	{ timeout: 80_000, tags: ["acceptance"] },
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
						const notes = "Read chapter one before the meeting."
						const other = { path: "SKILL.MD", content: "Keep this separate." }
						const newerNotes = "The reading group moved to Thursday."
						const instructions =
							"---\nname: reading-review\ndescription: Review a reading list.\n---\n\nPreserve the reading order.\n"
						const replacement = instructions.replace("Preserve", "Discuss")
						const artifact = await owner.artifacts.create({
							name: "Reading review",
							files: [
								{ path: "SKILL.md", content: instructions },
								{ path: "notes.txt", content: notes, content_type: "text/markdown" },
							],
						})
						const upload = async (filename: string, content: string) => {
							const body = new TextEncoder().encode(content)
							const uploaded = await apiFetch(
								`https://api.test/v1/files?${new URLSearchParams({ filename })}`,
								{
									method: "POST",
									headers: {
										authorization: `Bearer ${TEST_API_KEY}`,
										"content-type": "text/plain",
										"content-length": String(body.byteLength),
									},
									body,
								},
							)
							expect(uploaded.status).toBe(201)
							return (await uploaded.json()) as { readonly id: string }
						}
						const skill = await upload("SKILL.md", replacement)
						const appendix = await upload("appendix.txt", "Read the appendix as well.")
						let archived = true
						const attempts: Array<{ body: unknown; status: number }> = []
						const proxy: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (
								request.method !== "POST" ||
								new URL(request.url).pathname !== `/v1/artifacts/${artifact.id}/versions`
							) {
								return apiFetch(request)
							}
							const body: unknown = await request.clone().json()
							if (archived && attempts.length === 1) {
								archived = false
								return Response.json(
									{
										error: {
											type: "conflict_error",
											code: "resource_archived",
											message: "Restore the archived workspace.",
										},
									},
									{ status: 409 },
								)
							}
							const result = await apiFetch(request)
							attempts.push({ body, status: result.status })
							if (attempts.length !== 2 || !result.ok) {
								return result
							}
							await result.body?.cancel()
							return new Response(null, { status: 503 })
						}
						const read = (version: number, path: string) =>
							owner.artifacts.versions.file(artifact.id, version, { file: path })
						await withDashboard(proxy, (origin) =>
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
												if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false
												button.click()
												return true
											})`),
										label,
									)
								const shows = (label: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector("main")?.innerText.includes(${JSON.stringify(label)})`,
											),
										label,
									)
								const choose = (fileId: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
												const picker = document.getElementById("workspace-saved-file")
												const id = ${JSON.stringify(fileId)}
												if (!picker || ![...picker.options].some(option => option.value === id)) return false
												picker.value = id
												picker.dispatchEvent(new Event("change", { bubbles: true }))
												return true
											})()`),
										"the saved File in the version draft",
									)
								await send("Page.navigate", {
									url: origin + `/artifacts/${artifact.id}?path=SKILL.md`,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await shows("Viewing v1")
								await click("New version")
								await shows("Saved files · v1")
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.id === "new-artifact-version" && document.documentElement.scrollWidth === innerWidth`,
										),
									"the focused draft heading without horizontal scrolling at phone width",
								)
								await choose(skill.id)
								await click("Use file")
								await click("Replace in draft")
								const kept = await read(1, "SKILL.md")
								await owner.artifacts.versions.create(artifact.id, {
									version: 1,
									files: [
										other,
										{ path: "SKILL.md", sha256: kept.sha256, content_type: kept.content_type },
										{ path: "notes.txt", content: newerNotes, content_type: "text/markdown" },
									],
								})
								await click("Save v2")
								await shows("Another version was saved")
								await shows("Replacement")
								expect((await read(2, "SKILL.md")).content).toBe(instructions)
								expect(attempts.map(({ status }) => status)).toEqual([409])
								await click("Discard draft and reload")
								await shows("Viewing v2")
								await click("New version")
								await choose(skill.id)
								await click("Use file")
								await click("Replace in draft")
								await click("Choose another file")
								await choose(appendix.id)
								await click("Use file")
								await click("Add to draft")
								await click("Save v3")
								await shows("Restore the archived workspace.")
								await shows("Replacement")
								expect((await owner.artifacts.retrieve(artifact.id)).version).toBe(2)
								await click("Save v3")
								await shows("Check the save by retrying the same version.")
								expect((await owner.artifacts.retrieve(artifact.id)).version).toBe(3)
								await click("Retry save")
								await shows("Viewing v3")
								await shows("Discuss the reading order.")
							}),
						)
						const v2Other = await read(2, other.path)
						expect((await read(3, other.path)).content).toBe(other.content)
						const v2Notes = await read(2, "notes.txt")
						expect(v2Notes.content).toBe(newerNotes)
						expect(await read(3, "notes.txt")).toEqual(v2Notes)
						expect((await read(3, "SKILL.md")).content).toBe(replacement)
						expect((await read(3, "appendix.txt")).content).toBe("Read the appendix as well.")
						expect((await read(1, "notes.txt")).content).toBe(notes)
						expect(await owner.artifacts.retrieve(artifact.id)).toMatchObject({
							version: 3,
						})
						expect(attempts).toHaveLength(3)
						expect(attempts[1]?.body).toEqual(attempts[2]?.body)
						expect(attempts[2]?.body).toEqual({
							version: 2,
							files: [
								{ path: other.path, sha256: v2Other.sha256, content_type: v2Other.content_type },
								{ path: "notes.txt", sha256: v2Notes.sha256, content_type: v2Notes.content_type },
								{ path: "SKILL.md", file_id: skill.id },
								{ path: "appendix.txt", file_id: appendix.id },
							],
						})
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"cancels Artifact removal with the keyboard and confirms its full scope from an older version",
	{ timeout: 80_000, tags: ["acceptance"] },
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
						const artifact = await owner.artifacts.create({
							name: "Reading group notes",
							files: [{ path: "notes.txt", content: "The original reading list." }],
						})
						await owner.artifacts.versions.create(artifact.id, {
							version: 1,
							files: [{ path: "notes.txt", content: "The revised reading list." }],
						})
						const page = `/artifacts/${artifact.id}?version=1&path=notes.txt`
						const writes: Array<{ path: string; status: number }> = []
						await withDashboard(
							async (input, init) => {
								const request = new Request(input, init)
								const { pathname, search } = new URL(request.url)
								if (
									request.method !== "DELETE" ||
									!pathname.startsWith(`/v1/artifacts/${artifact.id}`)
								) {
									return apiFetch(request)
								}
								const oldServer = writes.length === 0 && pathname.endsWith("/delete_if_version")
								const response = oldServer
									? Response.json(
											{
												type: "error",
												error: { type: "not_found_error", message: "Unknown route." },
											},
											{ status: 404 },
										)
									: await apiFetch(request)
								writes.push({ path: pathname + search, status: response.status })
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
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button => {
											if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false
											button.click()
											return true
										})`),
											label,
										)
									const review = (text: string) =>
										until(
											() =>
												evaluate<boolean>(
													`[...document.querySelectorAll('main [role=group]')].some(panel => panel.textContent.includes(${JSON.stringify(text)}))`,
												),
											text,
										)
									const focus = (label: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.activeElement?.tagName === 'BUTTON' && document.activeElement.textContent.trim() === ${JSON.stringify(label)}`,
												),
											`focus on ${label}`,
										)
									const cancelWithEscape = async (trigger: string) => {
										await focus("Cancel")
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
										await focus(trigger)
										assert.equal(
											await evaluate<string>("location.pathname + location.search"),
											page,
										)
										expect(writes).toEqual([])
									}
									await send("Page.navigate", { url: origin + page })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector('[aria-label="File preview"] pre')?.textContent === 'The original reading list.'`,
											),
										"the older version preview",
									)

									await click("Delete")
									await review("every version of its files")
									await cancelWithEscape("Delete")
									expect((await owner.artifacts.retrieve(artifact.id)).version).toBe(2)

									await click("Delete")
									await review("The latest version is v2.")
									await click("Delete artifact")
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector("main").innerText.includes("Unknown route.")`,
											),
										"surface a missing guarded route without retrying unconditionally",
									)
									expect((await owner.artifacts.retrieve(artifact.id)).version).toBe(2)
									await owner.artifacts.versions.create(artifact.id, {
										version: 2,
										files: [{ path: "notes.txt", content: "A third revision." }],
									})
									await click("Delete artifact")
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector("main").innerText.includes("version 3") && ![...document.querySelectorAll("main button")].some(button=>button.textContent.trim()==="Delete artifact")`,
											),
										"refresh and require confirmation of the new version",
									)
									expect((await owner.artifacts.retrieve(artifact.id)).version).toBe(3)
									await click("Delete")
									await review("The latest version is v3.")
									await click("Delete artifact")
									await until(
										() =>
											evaluate<boolean>(
												`location.pathname === '/artifacts' && document.querySelector('main h1')?.textContent === 'Artifacts'`,
											),
										"return to Artifacts",
									)
									expect(writes).toEqual([
										{
											path: `/v1/artifacts/${artifact.id}/delete_if_version?expected_version=2`,
											status: 404,
										},
										{
											path: `/v1/artifacts/${artifact.id}/delete_if_version?expected_version=2`,
											status: 409,
										},
										{
											path: `/v1/artifacts/${artifact.id}/delete_if_version?expected_version=3`,
											status: 200,
										},
									])
									for (const version of [1, 2, 3]) {
										await expect(
											owner.artifacts.versions.file(artifact.id, version, { file: "notes.txt" }),
										).rejects.toMatchObject({ status: 404 })
									}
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
	"keeps the first File in Artifact setup through renewed sign-in and copies the same bytes after retry",
	{ timeout: 80_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const directory = await mkdtemp(join(tmpdir(), "artifact-first-upload-"))
		const filename = "reading-list.txt"
		const content = "River Maps and Field Notes are on this week's reading list.\n"
		const file = join(directory, filename)
		try {
			await writeFile(file, content)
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
						const uploads: Array<{ key: string | null; content: string; status: number }> = []
						const creates: Array<unknown> = []
						const dropUploadReply: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const { pathname } = new URL(request.url)
							if (request.method !== "POST") {
								return apiFetch(request)
							}
							if (pathname === "/v1/artifacts") {
								creates.push(await request.clone().json())
							}
							if (pathname !== "/v1/files") {
								return apiFetch(request)
							}
							const key = request.headers.get("idempotency-key")
							const content = await request.clone().text()
							const response = await apiFetch(request)
							uploads.push({ key, content, status: response.status })
							if (uploads.length !== 1) {
								return response
							}
							expect(response.status).toBe(201)
							await response.body?.cancel()
							return new Response(null, { status: 503 })
						}
						try {
							await withDashboard(dropUploadReply, (origin) =>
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
												evaluate<boolean>(`[...document.querySelectorAll("main a, main button")].some(item => {
									if (item.disabled || item.textContent.trim() !== ${JSON.stringify(label)}) return false
									item.click()
									return true
								})`),
											label,
										)
									await send("Page.navigate", { url: origin + "/artifacts" })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Create from a file")
									await until(
										() =>
											evaluate<boolean>(`location.pathname === "/artifacts/new" &&
									document.querySelector('main input[type="file"]') !== null`),
										"the upload control inside Artifact setup",
									)
									const root = (await send("DOM.getDocument"))?.root?.nodeId
									assert.ok(root)
									const input = (
										await send("DOM.querySelector", {
											nodeId: root,
											selector: 'main input[type="file"]',
										})
									)?.nodeId
									assert.ok(input)
									await send("DOM.setFileInputFiles", { nodeId: input, files: [file] })
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector('main [role="alert"]')?.textContent.includes("503") === true`,
											),
										"the failed upload is recoverable in the form",
									)
									expect(await evaluate<string>("location.pathname")).toBe("/artifacts/new")
									expect(creates).toEqual([])
									const saved = await until(
										async () =>
											(await owner.files.list()).data.find((item) => item.filename === filename),
										"the first committed upload",
									)
									const documentStartedAt = await evaluate<number>("performance.timeOrigin")
									await send("Network.clearBrowserCookies")
									expect(
										await evaluate<number>('fetch("/auth/session").then(reply => reply.status)'),
									).toBe(401)
									await click("Retry upload")
									await until(
										() =>
											evaluate<boolean>(
												'!!document.querySelector(\'#file-upload-sign-in-key, main a[href="/sign-in"][target="_blank"]\')',
											),
										"the upload sign-in prompt",
									)
									expect(
										await evaluate<boolean>('!!document.getElementById("file-upload-sign-in-key")'),
									).toBe(true)
									await until(
										() =>
											evaluate<boolean>('document.activeElement?.id === "file-upload-sign-in-key"'),
										"focus on sign-in within Artifact setup",
									)
									expect(
										await evaluate<boolean>('document.querySelector("main form form") === null'),
									).toBe(true)
									expect(
										await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
									).toBe(true)
									const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
									await send("Input.insertText", { text: TEST_API_KEY })
									await send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" })
									await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" })
									await until(
										() =>
											evaluate<boolean>(
												'document.activeElement?.textContent.trim() === "Retry upload"',
											),
										"focus returned to the original upload retry",
									)
									expect(await evaluate<string>("location.pathname")).toBe("/artifacts/new")
									expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStartedAt)
									expect(uploads.map(({ status }) => status)).toEqual([201, 401])
									expect(creates).toEqual([])
									await send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" })
									await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" })
									await until(
										() =>
											evaluate<boolean>(`location.pathname === "/artifacts/new" &&
											document.getElementById("artifact-create-path")?.value === ${JSON.stringify(filename)} &&
											document.activeElement?.id === "artifact-create-name"`),
										"the exact upload selected within the form",
									)
									expect(uploads[0]?.key).toBeTruthy()
									expect(uploads).toEqual([
										{ key: uploads[0]?.key, content, status: 201 },
										{ key: uploads[0]?.key, content, status: 401 },
										{ key: uploads[0]?.key, content, status: 201 },
									])
									await click("Create artifact")
									const artifact = await until(
										async () =>
											(await owner.artifacts.list()).data.find((item) => item.name === filename),
										"the private Artifact",
									)
									await until(
										() =>
											evaluate<boolean>(`location.pathname === ${JSON.stringify("/artifacts/" + artifact.id)} &&
									document.querySelector('[aria-label="File preview"] pre')?.textContent === ${JSON.stringify(content)}`),
										"the new Artifact opens its exact File preview",
									)
									expect(creates).toEqual([
										{ name: filename, files: [{ path: filename, file_id: saved.id }] },
									])
									expect((await owner.files.list()).data.map(({ id }) => id)).toEqual([saved.id])
									expect(await owner.artifacts.retrieve(artifact.id)).toMatchObject({
										version: 1,
									})
									const version = await owner.artifacts.versions.file(artifact.id, 1, {
										file: filename,
									})
									expect(Buffer.from(version.content, version.encoding).toString()).toBe(content)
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
	"uses the Artifact or Skill version on screen in Sessions and Automations",
	{
		timeout: 420_000,
		tags: ["acceptance"],
	},
	async ({ signal }) => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* Effect.acquireRelease(
						Effect.promise(() => startToolPauseFixture(signal)),
						(value) => Effect.promise(value.close),
					)
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: fixture.baseUrl,
							apiKey: WORKERD_API_KEY,
						})
						try {
							const historicalNotes = "Bring two questions about the first chapter."
							const currentNotes = "The second chapter is ready to discuss."
							const appendix = "Reading list and references for next week."
							const artifact = await owner.artifacts.create({
								name: "Reading group notes",
								files: [{ path: "notes.txt", content: historicalNotes }],
							})
							await owner.artifacts.versions.create(artifact.id, {
								version: 1,
								files: [
									{ path: "notes.txt", content: currentNotes },
									{ path: "appendix.txt", content: appendix },
								],
							})
							const instructions =
								"---\nname: reading-review\ndescription: Review a reading list.\n---\n\nPreserve the reading order.\n"
							const skill = await owner.artifacts.create({
								name: "Reading review instructions",
								files: [
									{ path: "SKILL.md", content: instructions },
									{ path: "notes.txt", content: "The reading order starts with chapter one." },
								],
							})
							await owner.artifacts.versions.create(skill.id, {
								version: 1,
								files: [
									{ path: "SKILL.md", content: "The new version is missing its frontmatter." },
								],
							})
							await owner.artifacts.versions.create(skill.id, {
								version: 2,
								files: [{ path: "examples/SKILL.md", content: instructions }],
							})
							const task = toolPauseExample.setup
							const title = "Review the first reading notes"
							const location = `/artifacts/${artifact.id}?version=1&path=notes.txt`
							const draftLink = `/sessions/new?artifact=${artifact.id}&artifact_version=1`
							let creates = 0
							let automationCreates = 0
							const skillReads: Array<string | null> = []
							const expireSkillRead = Promise.withResolvers<void>()
							const countStarts: typeof fetch = (input, init) => {
								const request = new Request(input, init)
								const { pathname, search, searchParams } = new URL(request.url)
								if (request.method === "POST" && pathname === "/v1/sessions") {
									creates += 1
								}
								if (request.method === "POST" && pathname === "/v1/automations") {
									automationCreates += 1
								}
								if (request.method === "GET" && pathname === `/v1/artifacts/${skill.id}/skill`) {
									const version = searchParams.get("version")
									const firstPinnedRead = version === "1" && !skillReads.includes(version)
									skillReads.push(version)
									if (firstPinnedRead) {
										return expireSkillRead.promise.then(() => new Response(null, { status: 401 }))
									}
								}
								return fetch(new Request(fixture.baseUrl + pathname + search, request))
							}
							const dashboard = (run: (origin: string) => Promise<void>) =>
								withDashboard(countStarts, run, WORKERD_API_KEY)
							await dashboard((origin) =>
								withChrome(chrome, async ({ send, evaluate }) => {
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll("main a, main button")].some(control => {
										if (control.disabled || control.textContent.trim() !== ${JSON.stringify(label)}) return false
										control.click()
										return true
									})`),
											label,
										)
									const byLabel = (label: string) =>
										`[...document.querySelectorAll("main label")].find(element => element.textContent.trim() === ${JSON.stringify(label)})?.control`
									const fill = async (label: string, value: string) => {
										await until(
											() =>
												evaluate<boolean>(`(() => {
										const field = ${byLabel(label)}
										if (!field || field.disabled) return false
										field.focus()
										field.select()
										return document.activeElement === field
									})()`),
											label,
										)
										await send("Input.insertText", { text: value })
									}
									const contains = (value: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.querySelector("main")?.innerText.includes(${JSON.stringify(value)})`,
												),
											value,
										)
									const startIsDisabled = () =>
										evaluate<boolean>(`[...document.querySelectorAll("main button")]
								.find(button => button.textContent === "Start session")?.disabled === true`)

									await send("Page.navigate", { url: origin + location })
									await enterDashboardKey({ send, evaluate }, WORKERD_API_KEY)
									await click("Sign in")
									await contains(historicalNotes)
									const versionShown = (version: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll("main dt")].some(term =>
													term.textContent === "Version" && term.nextElementSibling?.textContent === ${JSON.stringify(version)})`),
											`the displayed Artifact version ${version}`,
										)
									await versionShown("v1")
									expect(await evaluate<string>("document.title")).toBe(
										"Reading group notes (v1) · Checkfu",
									)
									await contains(`1 file · ${Buffer.byteLength(historicalNotes)} B`)
									await click("Follow latest (v2)")
									await versionShown("v2")
									expect(await evaluate<string>("document.title")).toBe(
										"Reading group notes (v2) · Checkfu",
									)
									await contains(currentNotes)
									await contains(`2 files · ${Buffer.byteLength(currentNotes + appendix)} B`)
									await fill("Version", "1")
									await click("Go")
									await versionShown("v1")
									await contains(historicalNotes)
									await click("Use in new session")
									await until(
										() =>
											evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(draftLink)} &&
									(${byLabel("Artifact")})?.selectedOptions[0]?.textContent.includes("Reading group notes (v1)") === true &&
									(${byLabel("Version")})?.value === "1"`),
										"the exact historical Artifact in the Session draft",
									)
									await openSessionOptions(evaluate)
									await fill("Title", title)
									await fill("Task", task)
									await fill("Version", "999")
									await contains("Artifact version 999 is unavailable.")
									expect(await startIsDisabled()).toBe(true)
									expect((await owner.sessions.list()).data).toEqual([])
									expect(creates).toBe(0)
									await fill("Version", "1")
									expect(await evaluate<string>(`(${byLabel("Task")})?.value`)).toBe(task)
									await click("Start session")
									await contains(title)
									const session = await until(
										async () => (await owner.sessions.list()).data[0],
										"the Session started from the Artifact",
									)
									expect(await owner.sessions.retrieve(session.id)).toMatchObject({
										title,
										resources: [{ type: "artifact", artifact_id: artifact.id, version: 1 }],
									})
									const taskEvents = await owner.sessions.events.list(session.id, {
										types: ["user.message"],
									})
									expect(taskEvents.data).toEqual([
										expect.objectContaining({ content: [{ type: "text", text: task }] }),
									])
									expect(creates).toBe(1)
									const original = await owner.artifacts.versions.file(artifact.id, 1, {
										file: "notes.txt",
									})
									expect(original.content).toBe(historicalNotes)
									await click("Schedule this session")
									await click("On demand")
									await click("Resources and credentials")
									await until(
										() =>
											evaluate<boolean>(`(${byLabel("Artifact")})?.selectedOptions[0]?.textContent.includes("Reading group notes (v1)") === true &&
											(${byLabel("Version")})?.value === "1"`),
										"the same pinned Artifact in the Automation draft",
									)
									await click("Create automation")
									const automation = await until(
										async () => (await owner.automations.list()).data[0],
										"the Automation created from the Session",
									)
									expect(await owner.automations.retrieve(automation.id)).toMatchObject({
										initial_events: [
											{ type: "user.message", content: [{ type: "text", text: task }] },
										],
										resources: [{ type: "artifact", artifact_id: artifact.id, version: 1 }],
									})
									await until(
										() =>
											evaluate<boolean>(
												`location.pathname === ${JSON.stringify(`/automations/${automation.id}`)}`,
											),
										"the dashboard on the saved Automation",
									)
									await send("Page.navigate", { url: origin + draftLink.replace(/=1$/u, "=0") })
									await contains("Choose an Artifact and a positive version number.")
									expect(
										await evaluate<boolean>(`document.getElementById("create-session") === null`),
									).toBe(true)
									await click("Open session setup")
									await until(
										() =>
											evaluate<boolean>(`location.pathname === "/sessions/new" &&
											location.search === "" && document.getElementById("create-session") !== null`),
										"an explicit recovery from an invalid Artifact link",
									)
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: true,
									})
									await send("Page.navigate", { url: `${origin}/artifacts/${skill.id}` })
									await contains("examples/SKILL.md")
									expect(
										await evaluate(
											"document.querySelector('section[aria-label=\"Skill\"]') === null",
										),
									).toBe(true)
									expect(skillReads).toEqual([])
									await fill("Version", "2")
									await click("Go")
									await contains("SKILL.md must start with YAML frontmatter")
									expect(
										await evaluate<boolean>(`[...document.querySelectorAll('main a')].some(link =>
										['Use as skill in a new session', 'Use as skill in a new automation'].includes(link.textContent.trim()))`),
									).toBe(false)
									await fill("Version", "1")
									await click("Go")
									try {
										await until(() => skillReads.includes("1"), "the held pinned Skill check")
										expect(
											await evaluate<number>(
												"fetch('/auth/sign-out', { method: 'POST' }).then(reply => reply.status)",
											),
										).toBe(204)
									} finally {
										expireSkillRead.resolve()
									}
									await until(
										() =>
											evaluate<boolean>(`location.pathname === '/sign-in' &&
													new URLSearchParams(location.search).get('redirect') ===
														${JSON.stringify(`/artifacts/${skill.id}?version=1`)}`),
										"the exact Skill version retained for sign-in",
									)
									await enterDashboardKey({ send, evaluate }, WORKERD_API_KEY)
									await click("Sign in")
									const skillPanel = `document.querySelector('section[aria-label="Skill"]')`
									await until(
										() =>
											evaluate<boolean>(`(() => {
													const skill = ${skillPanel};
													return location.search === '?version=1' &&
														skill?.innerText.includes('reading-review (v1)') &&
														[...skill.querySelectorAll('a')].some(link =>
															link.textContent.trim() === 'Use as skill in a new session' &&
															new URL(link.href).searchParams.get('artifact_version') === '1') &&
														document.querySelector('[aria-label="File preview"]')?.innerText
															.includes('Select a file to preview it.') &&
														document.documentElement.scrollWidth <= innerWidth;
												})()`),
										"the valid Skill and its pinned action before selecting a file",
									)
									await click("SKILL.md")
									await contains("Preserve the reading order.")
									await click("notes.txt")
									await contains("The reading order starts with chapter one.")
									expect(
										await evaluate<boolean>(
											`${skillPanel}?.innerText.includes("reading-review (v1)")`,
										),
									).toBe(true)
									expect(skillReads).toEqual(["2", "1", "1"])
									await click("Use as skill in a new session")
									await until(
										() =>
											evaluate<boolean>(`location.pathname === '/sessions/new' &&
											(${byLabel("Skill")})?.selectedOptions[0]?.textContent.includes('reading-review (v1)') === true &&
											(${byLabel("Version")})?.value === '1'`),
										"the exact inspected Skill already selected in Session setup",
									)
									const skillTitle = "Use the first reading skill"
									await openSessionOptions(evaluate)
									await fill("Title", skillTitle)
									await click("Start session")
									const skillSession = await until(
										async () =>
											(await owner.sessions.list()).data.find((item) => item.title === skillTitle),
										"the saved Session created from the Skill preview",
									)
									expect((await owner.sessions.retrieve(skillSession.id)).resources).toEqual([
										expect.objectContaining({ type: "skill", artifact_id: skill.id, version: 1 }),
									])
									expect(creates).toBe(2)
									for (const choice of [
										{
											type: "artifact",
											label: "Artifact",
											artifact_id: artifact.id,
											path: location,
											action: "Use in new automation",
											name: "Review pinned notes",
										},
										{
											type: "skill",
											label: "Skill",
											artifact_id: skill.id,
											path: `/artifacts/${skill.id}?version=1`,
											action: "Use as skill in a new automation",
											name: "Run pinned reading review",
										},
									] as const) {
										await send("Page.navigate", { url: origin + choice.path })
										await click(choice.action)
										const selectedMount = () =>
											until(
												() =>
													evaluate<boolean>(`location.pathname === '/automations/new' &&
												(${byLabel(choice.label)})?.value === ${JSON.stringify(choice.artifact_id)} &&
												(${byLabel("Version")})?.value === '1'`),
												"the exact resource visible in the new Automation draft",
											)
										await selectedMount()
										if (choice.type === "skill") {
											const draftUrl = await evaluate<string>("location.href")
											expect(
												await evaluate<number>(
													"fetch('/auth/sign-out', { method: 'POST' }).then(reply => reply.status)",
												),
											).toBe(204)
											await send("Page.navigate", { url: draftUrl })
											await enterDashboardKey({ send, evaluate }, WORKERD_API_KEY)
											await click("Sign in")
											await selectedMount()
										}
										const before = await owner.sessions.list()
										await fill("Name", choice.name)
										await fill("Message", task)
										await click("Create automation")
										const saved = await until(
											async () =>
												(await owner.automations.list()).data.find(
													({ name }) => name === choice.name,
												),
											"the Automation saved from the resource page",
										)
										const mount = {
											type: choice.type,
											artifact_id: choice.artifact_id,
											version: 1,
										}
										expect(await owner.automations.retrieve(saved.id)).toMatchObject({
											resources: [mount],
											initial_events: [
												{ type: "user.message", content: [{ type: "text", text: task }] },
											],
										})
										expect((await owner.sessions.list()).data.map(({ id }) => id)).toEqual(
											before.data.map(({ id }) => id),
										)
										await click("Run now")
										const runSession = await until(
											async () => (await owner.automations.runs.list(saved.id)).data[0]?.session_id,
											"the Session opened by the user-requested run",
										)
										expect((await owner.sessions.retrieve(runSession)).resources).toMatchObject([
											mount,
										])
									}
									await send("Page.navigate", {
										url: `${origin}/automations/new?artifact=${artifact.id}&artifact_version=0`,
									})
									await contains("Choose an Artifact and a positive version number.")
									expect(
										await evaluate<boolean>(`[...document.querySelectorAll('main button')].some(
										(button) => button.textContent === 'Create automation' && !button.disabled
									)`),
									).toBe(false)
									await send("Page.navigate", {
										url: `${origin}/automations/new?artifact=${skill.id}&artifact_version=2&artifact_use=skill`,
									})
									await contains(
										"Version 2 cannot be mounted. SKILL.md must start with YAML frontmatter",
									)
									await fill("Name", "Reject the invalid reading skill")
									await fill("Message", task)
									expect(
										await evaluate<boolean>(`[...document.querySelectorAll('main button')].some(
										(button) => button.textContent === 'Create automation' && button.disabled
									)`),
									).toBe(true)
									expect(automationCreates).toBe(3)
									expect((await owner.automations.list()).data).toHaveLength(3)
								}),
							)
						} finally {
							await owner.close()
						}
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"recovers the original private Artifact after a lost reply and expired sign-in",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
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
						const filename = "Café notes.txt"
						const content = "Reviewed the reading list.\n"
						const bytes = Buffer.from(content)
						const shareName = "Reading group notes"
						const artifactFile = "reports/notes.txt"
						const writes: Array<{ key: string | null; authenticated: boolean; payload: unknown }> =
							[]
						const dropFirstResponse: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/artifacts") {
								return apiFetch(request)
							}
							writes.push({
								key: request.headers.get("idempotency-key"),
								authenticated: request.headers.has("authorization"),
								payload: await request.clone().json(),
							})
							const response = await apiFetch(request)
							if (writes.length !== 1) {
								return response
							}
							expect(response.status).toBe(201)
							return Response.json(
								{ error: { type: "upstream_error", message: "The create reply was lost." } },
								{ status: 503 },
							)
						}
						try {
							const upload = async (filename: string, contents: Uint8Array<ArrayBuffer>) => {
								const reply = await apiFetch(
									`https://api.test/v1/files?${new URLSearchParams({ filename })}`,
									{
										method: "POST",
										headers: {
											authorization: `Bearer ${TEST_API_KEY}`,
											"content-type": "text/plain",
											"content-length": String(contents.length),
										},
										body: contents,
									},
								)
								expect(reply.status).toBe(201)
								return (await reply.json()) as { readonly id: string }
							}
							const earlier = await upload("Earlier notes.txt", Buffer.from("Before the review.\n"))
							const saved = await upload(filename, bytes)
							await withDashboard(dropFirstResponse, (origin) =>
								withChrome(chrome, async ({ send, evaluate }) => {
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll("main a, main button")].some(control => {
									if (control.disabled || control.textContent.trim() !== ${JSON.stringify(label)}) return false
									control.click()
									return true
								})`),
											label,
										)
									const fill = async (id: string, value: string) => {
										await until(
											() =>
												evaluate<boolean>(`(() => {
										const field = document.getElementById(${JSON.stringify(id)})
										if (!field || field.disabled) return false
										field.focus()
										field.select()
										return document.activeElement === field
									})()`),
											id,
										)
										await send("Input.insertText", { text: value })
									}
									await send("Page.navigate", { url: origin + "/artifacts" })
									await enterDashboardKey({ send, evaluate }, TEST_API_KEY)
									await click("Sign in")
									await click("Create from a file")
									const pickFile = async (id: string) => {
										await until(
											() =>
												evaluate<boolean>(`(() => {
									const picker = document.getElementById("workspace-saved-file")
												const id = ${JSON.stringify(id)}
									if (![...(picker?.options ?? [])].some(option => option.value === id)) return false
									picker.value = id
									picker.dispatchEvent(new Event("change", { bubbles: true }))
									return true
								})()`),
											"the uploaded File in the Artifact form",
										)
										await click("Use file")
									}
									await pickFile(earlier.id)
									await until(
										() =>
											evaluate<boolean>('document.activeElement?.id === "artifact-create-name"'),
										"focus on the Artifact name after the selected File loads",
									)
									await fill("artifact-create-name", shareName)
									await fill("artifact-create-path", "../outside.txt")
									await until(
										() =>
											evaluate<boolean>(`document.querySelector("#artifact-create-path")?.getAttribute("aria-invalid") === "true" &&
									document.querySelector('main button[type="submit"]')?.disabled === true`),
										"the invalid Artifact path to block creation",
									)
									expect(writes).toEqual([])
									await fill("artifact-create-path", artifactFile)
									await click("Change file")
									await pickFile(saved.id)
									await until(
										() =>
											evaluate<boolean>(`document.querySelector("main")?.innerText.includes(${JSON.stringify(filename)}) &&
											document.getElementById("artifact-create-name")?.value === ${JSON.stringify(shareName)} &&
											document.getElementById("artifact-create-path")?.value === ${JSON.stringify(artifactFile)}`),
										"the replacement File and unchanged Artifact draft",
									)
									await click("Create artifact")
									await until(
										() =>
											evaluate<boolean>(`document.querySelector("main")?.innerText.includes("The create reply was lost.") &&
									document.getElementById("artifact-create-name")?.value === ${JSON.stringify(shareName)} &&
									document.getElementById("artifact-create-path")?.value === ${JSON.stringify(artifactFile)}`),
										"the retained Artifact draft after the lost reply",
									)
									const created = await until(
										async () =>
											(await owner.artifacts.list()).data.find(
												(artifact) => artifact.name === shareName,
											),
										"the one Artifact committed before the reply was lost",
									)
									const page = await evaluate<[string, number]>(
										"[location.pathname + location.search, performance.timeOrigin]",
									)
									expect(
										await evaluate<number>(
											'fetch("/auth/sign-out", { method: "POST" }).then(reply => reply.status)',
										),
									).toBe(204)
									await click("Create artifact")
									await until(
										() =>
											evaluate<boolean>(`document.activeElement?.id === "artifact-sign-in-key" ||
												document.querySelector('main a[href="/sign-in"][target="_blank"]') !== null`),
										"the dashboard sign-in response",
									)
									expect(await evaluate<string>("document.activeElement?.id")).toBe(
										"artifact-sign-in-key",
									)
									await send("Input.insertText", { text: TEST_API_KEY })
									await click("Sign in")
									await until(
										() =>
											evaluate<boolean>(`document.activeElement?.textContent.trim() === "Create artifact" &&
												document.getElementById("artifact-create-name")?.value === ${JSON.stringify(shareName)} &&
												document.getElementById("artifact-create-path")?.value === ${JSON.stringify(artifactFile)}`),
										"the original draft and focused Create artifact action",
									)
									expect(
										await evaluate("[location.pathname + location.search, performance.timeOrigin]"),
									).toEqual(page)
									expect(writes.map(({ authenticated }) => authenticated)).toEqual([true, false])
									await click("Create artifact")
									await until(
										() =>
											evaluate<boolean>(`location.pathname === ${JSON.stringify("/artifacts/" + created.id)} &&
									new URLSearchParams(location.search).get("version") === "1" &&
									new URLSearchParams(location.search).get("path") === ${JSON.stringify(artifactFile)} &&
									document.querySelector('[aria-label="File preview"]')?.innerText.includes(${JSON.stringify(content.trim())})`),
										"the original Artifact version and its File preview",
									)
									const body = {
										name: shareName,
										files: [{ path: artifactFile, file_id: saved.id }],
									}
									expect(writes[0]?.key).toBeTruthy()
									expect(writes).toEqual([
										{ key: writes[0]?.key, authenticated: true, payload: body },
										{ key: writes[0]?.key, authenticated: false, payload: body },
										{ key: writes[0]?.key, authenticated: true, payload: body },
									])
									expect((await owner.artifacts.list()).data.map(({ id }) => id)).toEqual([
										created.id,
									])
									expect(await owner.artifacts.retrieve(created.id)).toMatchObject({
										name: shareName,
										version: 1,
									})
									await click("Artifacts")
									await until(
										() =>
											evaluate<boolean>(`location.pathname === "/artifacts" &&
												[...document.querySelectorAll("main a")].some(link => link.textContent === ${JSON.stringify(shareName)} &&
													link.getAttribute("href") === ${JSON.stringify("/artifacts/" + created.id)})`),
										"the newly created Artifact in the catalog",
									)
									await send("Page.navigate", { url: origin + "/files?file=" + saved.id })
									await click("Create artifact")
									await until(
										() =>
											evaluate<boolean>(`location.pathname === "/artifacts/new" &&
									new URLSearchParams(location.search).get("file") === ${JSON.stringify(saved.id)} &&
									document.getElementById("artifact-create-path")?.value === ${JSON.stringify(filename)}`),
										"the exact File preselected when starting from Files",
									)
									await owner.files.delete(saved.id)
									const versionFile = await owner.artifacts.versions.file(created.id, 1, {
										file: artifactFile,
									})
									expect(Buffer.from(versionFile.content, versionFile.encoding)).toEqual(bytes)
								}),
							)
						} finally {
							await owner.close()
						}
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"filters a large Artifact, previews the selected file beside the list and keeps the pinned revision",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const filename = "review/Café summary.txt"
					const first = `Draft summary\nTotal: 24\nReference: ${"1234567890".repeat(16)}\n`
					const last = "Approved summary\nTotal: 37\n"
					const files = Array.from({ length: 32 }, (_, index) => ({
						path: `drafts/iteration-${index}/Café summary.txt`,
						content: "Working notes.",
					}))
					const artifact = await owner.artifacts.create({
						name: "Weekly reports",
						files: [...files, { path: filename, content: first }],
					})
					try {
						await owner.artifacts.versions.create(artifact.id, {
							version: 1,
							files: [...files, { path: filename, content: last }],
						})
						const reads = () =>
							apiRequests
								.map(({ url }) => new URL(url))
								.filter(
									({ pathname }) =>
										pathname.startsWith(`/v1/artifacts/${artifact.id}/versions/`) &&
										pathname.endsWith("/file"),
								)
						const path = `/artifacts/${artifact.id}`
						const pinned = `${path}?${new URLSearchParams({ version: "1", path: filename })}`
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate, onDownloadProgress, reload } = browser
								const viewport = (width: number) =>
									send("Emulation.setDeviceMetricsOverride", {
										width,
										height: 900,
										deviceScaleFactor: 1,
										mobile: false,
									})
								const click = (selector: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const control = document.querySelector(${JSON.stringify(selector)});
											if (!control || control.disabled) return false;
											control.click();
											return true;
										})()`),
										selector,
									)
								const fill = async (selector: string, value: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const field = document.querySelector(${JSON.stringify(selector)});
											if (!field) return false;
											field.focus();
											field.select();
											return true;
										})()`),
										selector,
									)
									await send("Input.insertText", { text: value })
								}
								const preview = '[aria-label="File preview"]'
								const navigator = '[aria-label="Artifact file paths"]'
								const filter = '[aria-label="Filter files by path"]'
								const versions = '[aria-label="Artifact versions"]'
								const location = () =>
									evaluate<{ path: string; version: string | null; file: string | null }>(`(() => {
										const url = new URL(window.location.href);
										return { path: url.pathname, version: url.searchParams.get("version"),
											file: url.searchParams.get("path") };
									})()`)
								const readPreview = (expected: string) =>
									until(
										() =>
											evaluate<boolean>(`
											document.querySelector(${JSON.stringify(preview)})?.querySelector("pre")
												?.textContent === ${JSON.stringify(expected)}
										`),
										"the saved File bytes in the preview",
									)
								await viewport(1280)
								await send("Page.navigate", { url: origin + "/artifacts" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click('button[type="submit"]')
								await click(`a[href="${path}"]`)
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const list = document.querySelector(${JSON.stringify(navigator)});
										return list?.querySelectorAll("a").length === 33;
									})()`),
									"the complete Artifact version file list",
								)
								expect(
									await evaluate<boolean>(`(() => {
									const list = document.querySelector(${JSON.stringify(navigator)});
									return list.scrollHeight > list.clientHeight;
								})()`),
								).toBe(true)
								await fill(filter, "review/Cafe\u0301")
								const links = () =>
									evaluate<Array<string>>(`Array.from(
									document.querySelectorAll(${JSON.stringify(navigator + " a")}),
									(link) => link.getAttribute("href"))
								`)
								const selected = `${path}?${new URLSearchParams({ path: filename })}`
								await until(async () => {
									const paths = await links()
									return paths.length === 1 && paths[0] === selected
								}, "only the matching path in the selected version")
								expect(reads()).toHaveLength(0)
								await click(`a[href="${selected}"]`)
								await readPreview(last)
								expect(await links()).toEqual([selected])
								const layout = () =>
									evaluate<{
										listRight: number
										listBottom: number
										previewLeft: number
										previewTop: number
										fits: boolean
									}>(`(() => {
										const list = document.querySelector(${JSON.stringify(navigator)}).getBoundingClientRect();
										const preview = document.querySelector(${JSON.stringify(preview)}).getBoundingClientRect();
										return { listRight: list.right, listBottom: list.bottom, previewLeft: preview.left,
											previewTop: preview.top, fits: document.documentElement.scrollWidth <= innerWidth };
									})()`)
								const wide = await layout()
								expect(wide.previewLeft).toBeGreaterThanOrEqual(wide.listRight)
								expect(wide.previewTop).toBeLessThan(wide.listBottom)
								expect(wide.fits).toBe(true)
								const versionLinks = () =>
									evaluate<
										Array<string>
									>(`[...document.querySelectorAll(${JSON.stringify(versions + " a")})]
										.map(link => link.textContent.trim())`)
								expect(await versionLinks()).toEqual(["Previous (v1)", "Follow latest (v2)"])
								const previous = `${versions} a[href="${pinned}"]`
								await evaluate(`document.querySelector(${JSON.stringify(previous)}).focus()`)
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: "Enter",
									code: "Enter",
									windowsVirtualKeyCode: 13,
								})
								await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" })
								await readPreview(first)
								expect(await evaluate<string>("document.activeElement?.id")).toBe(
									"artifact-version",
								)
								expect(await links()).toEqual([pinned])
								expect(await location()).toEqual({ path, version: "1", file: filename })
								expect(
									reads().map((url) => [
										url.pathname.split("/").at(-2),
										url.searchParams.get("file"),
									]),
								).toEqual([
									["2", filename],
									["1", filename],
								])
								await evaluate("history.back()")
								await readPreview(last)
								expect(await links()).toEqual([selected])
								await evaluate("history.forward()")
								await readPreview(first)
								await fill(filter, "no matching path")
								await until(
									() =>
										evaluate<boolean>(
											"document.body.innerText.includes('No files match this path.')",
										),
									"the empty search state",
								)
								await readPreview(first)
								await fill(filter, "review/")
								await until(async () => (await links())[0] === pinned, "the matching file again")
								await viewport(390)
								const narrow = await layout()
								expect(narrow.previewTop).toBeGreaterThanOrEqual(narrow.listBottom)
								expect(narrow.fits).toBe(true)
								const controls = await evaluate<{
									visible: boolean
									scrolls: boolean
									x: number
									y: number
								}>(`(() => {
									const pane = document.querySelector(${JSON.stringify(preview)});
									const link = pane.querySelector('a[download]');
									const text = pane.querySelector('pre');
									link.scrollIntoView({ block: 'center', inline: 'nearest' });
									text.scrollLeft = text.scrollWidth;
									const bounds = link.getBoundingClientRect();
									const x = (bounds.left + bounds.right) / 2;
									const y = (bounds.top + bounds.bottom) / 2;
									return {
										visible: bounds.left >= 0 && bounds.right <= innerWidth &&
											link.contains(document.elementFromPoint(x, y)),
										scrolls: text.scrollLeft > 0 && text.getBoundingClientRect().right <= innerWidth,
										x, y,
									};
								})()`)
								expect(controls.visible, "the full Download control is reachable").toBe(true)
								expect(controls.scrolls, "the long line scrolls inside the preview").toBe(true)
								const downloads = await mkdtemp(join(tmpdir(), "artifact-preview-download-"))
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
									const { x, y } = controls
									const pointer = { x, y, button: "left", clickCount: 1 }
									await send("Input.dispatchMouseEvent", { type: "mousePressed", ...pointer })
									await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...pointer })
									await until(() => downloaded, "the pinned version downloaded in Chrome")
									expect(await readFile(join(downloads, "Café summary.txt"), "utf8")).toBe(first)
								} finally {
									stopDownload()
									await rm(downloads, { recursive: true, force: true })
								}
								await reload()
								await readPreview(first)
								expect(await location()).toEqual({ path, version: "1", file: filename })
								const saved = await owner.artifacts.versions.file(artifact.id, 1, {
									file: filename,
								})
								expect(saved.content).toBe(first)
								expect(await versionLinks()).toEqual(["Next (v2)", "Follow latest (v2)"])
								const pinnedSecond = `${path}?${new URLSearchParams({ version: "2", path: filename })}`
								await click(`${versions} a[href="${pinnedSecond}"]`)
								await readPreview(last)
								expect(await location()).toEqual({ path, version: "2", file: filename })
								const revised = "Published summary\nTotal: 46\n"
								await owner.artifacts.versions.create(artifact.id, {
									version: 2,
									files: [{ path: filename, content: revised }],
								})
								await reload()
								await until(
									async () => (await versionLinks()).includes("Follow latest (v3)"),
									"the newer available version",
								)
								await readPreview(last)
								expect(await location()).toEqual({ path, version: "2", file: filename })
								await click(`${versions} a[href="${selected}"]`)
								await readPreview(revised)
								expect(await location()).toEqual({ path, version: null, file: filename })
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
	"browses Artifact history by page and opens the exact saved file",
	{ timeout: 80_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const reporter = (version: number) => [
							{ path: "report.txt", content: `Saved report v${version}` },
						]
						const artifact = await owner.artifacts.create({
							name: "Reading reports",
							files: reporter(1),
						})
						for (let version = 1; version <= 10; version++) {
							await owner.artifacts.versions.create(artifact.id, {
								version,
								files: reporter(version + 1),
							})
						}
						const preserved = await owner.artifacts.versions.file(artifact.id, 1, {
							file: "report.txt",
						})
						const historyReads = () =>
							apiRequests.filter(
								(request) =>
									request.method === "GET" &&
									new URL(request.url).pathname === `/v1/artifacts/${artifact.id}/versions`,
							)
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const click = (selector: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const control = document.querySelector(${JSON.stringify(selector)})
											if (!control || control.disabled) return false
											control.click()
											return true
										})()`),
										selector,
									)
								const history = '[aria-label="Artifact version history"]'
								const links = () =>
									evaluate<ReadonlyArray<string>>(
										`[...document.querySelectorAll('${history} li a')].map(link => link.textContent.trim())`,
									)
								const path = `/artifacts/${artifact.id}`
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: true,
								})
								await send("Page.navigate", { url: origin + path + "?path=report.txt" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click('button[type="submit"]')
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('main')?.innerText.includes("Saved report v11")`,
										),
									"the latest saved file",
								)
								expect(historyReads()).toHaveLength(0)
								await click("#artifact-version-history summary")
								await until(
									async () => (await links())?.length === 10,
									"the ten newest saved versions",
								)
								expect(await links()).toEqual(
									Array.from({ length: 10 }, (_, index) => `v${11 - index}`),
								)
								await click(`${history} button`)
								await until(
									async () => (await links())?.length === 11,
									"the next page of saved versions",
								)
								expect((await links())?.at(-1)).toBe("v1")
								expect(
									await evaluate<boolean>(`(() => {
									const root = document.documentElement
									return root.scrollWidth <= Math.ceil(root.getBoundingClientRect().width)
								})()`),
								).toBe(true)
								const requests = historyReads()
								expect(requests).toHaveLength(2)
								const [head, tail] = requests
								assert.ok(head && tail)
								expect(new URL(head.url).searchParams.get("page")).toBeNull()
								expect(new URL(tail.url).searchParams.get("page")).toBeTruthy()
								const href = `${path}?version=1&path=report.txt`
								await click(`${history} a[href="${href}"]`)
								await until(
									() =>
										evaluate<boolean>(`location.search === "?version=1&path=report.txt" &&
										document.querySelector('[aria-label="File preview"] pre')?.textContent ===
											${JSON.stringify(preserved.content)}`),
									"version one and its exact saved file",
								)
								expect(
									await evaluate<string>(
										`document.querySelector('${history} [aria-current="true"]')?.textContent.trim()`,
									),
								).toBe("v1")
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
