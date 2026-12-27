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
	"keeps an Artifact draft and upload through sign-in and version navigation",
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
						const guide = "Bring the reading list to the meeting."
						const appendix = "Next month's books are in the appendix."
						const destination = "reports/appendix.txt"
						const artifact = await owner.artifacts.create({
							name: "Reading group",
							files: [
								{ path: "notes.txt", content: "Meet on Thursday." },
								{ path: "guide.txt", content: guide },
							],
						})
						const bytes = new TextEncoder().encode(appendix)
						const upload = await apiFetch("https://api.test/v1/files?filename=appendix.txt", {
							method: "POST",
							headers: {
								authorization: `Bearer ${TEST_API_KEY}`,
								"content-type": "text/plain",
								"content-length": String(bytes.byteLength),
							},
							body: bytes,
						})
						expect(upload.status).toBe(201)
						const file = (await upload.json()) as { readonly id: string }
						const detail = `/artifacts/${artifact.id}`
						const versions = `/v1${detail}/versions`
						const previews: Array<number> = []
						let writes = 0
						let expireHistory = false
						const releaseUpload = Promise.withResolvers<void>()
						let uploads = 0
						const proxy: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const { pathname, searchParams } = new URL(request.url)
							if (request.method === "POST" && pathname === "/v1/files") {
								uploads++
								await releaseUpload.promise
							}
							if (expireHistory && pathname === `${versions}/1` && request.method === "GET") {
								expireHistory = false
								return new Response(null, { status: 401 })
							}
							if (request.method === "POST" && pathname === versions) {
								writes++
							}
							if (
								request.method === "GET" &&
								pathname === `${versions}/1/file` &&
								searchParams.get("file") === "guide.txt"
							) {
								if (previews.length === 0) {
									previews.push(401)
									return new Response(null, { status: 401 })
								}
								const response = await apiFetch(request)
								previews.push(response.status)
								return response
							}
							return apiFetch(request)
						}

						await withDashboard(proxy, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const click = (selector: string, label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(element => {
												if (element.disabled || element.closest("[inert]") || element.textContent.trim() !== ${JSON.stringify(label)}) return false
												element.click()
												return true
											})`),
										label,
									)
								const contains = (value: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector("main")?.innerText.includes(${JSON.stringify(value)})`,
											),
										value,
									)
								await send("Page.navigate", { url: origin + detail + "?path=notes.txt" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("main button", "Sign in")
								await contains("Meet on Thursday.")
								const documentStartedAt = await evaluate<number>("performance.timeOrigin")
								await click("main button", "New version")
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const picker = document.getElementById("workspace-saved-file")
											if (!picker || ![...picker.options].some(option => option.value === ${JSON.stringify(file.id)})) return false
											picker.value = ${JSON.stringify(file.id)}
											picker.dispatchEvent(new Event("change", { bubbles: true }))
											return true
										})()`),
									"the exact saved File",
								)
								await click("main button", "Use file")
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const field = document.getElementById("artifact-draft-file-path")
											if (!field) return false
											field.focus()
											field.select()
											return document.activeElement === field
										})()`),
									"the draft path field",
								)
								await send("Input.insertText", { text: destination })
								await click("main button", "Add to draft")
								await click('[aria-label="Artifact file paths"] a', "guide.txt")
								await until(
									() =>
										evaluate<boolean>(
											'location.pathname === "/sign-in" || document.activeElement?.id === "artifact-version-sign-in-key"',
										),
									"the renewed sign-in form",
								)
								expect(await evaluate<string>("location.pathname + location.search")).toBe(
									detail + "?path=guide.txt",
								)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStartedAt)
								expect(await evaluate<string>("document.activeElement?.id")).toBe(
									"artifact-version-sign-in-key",
								)
								expect(previews).toEqual([401])
								expect(writes).toBe(0)

								await send("Input.insertText", { text: TEST_API_KEY })
								await click("main button", "Sign in")
								await contains(guide)
								await contains(destination)
								await until(
									() =>
										evaluate<boolean>(
											'document.activeElement?.matches(\'[aria-label="Artifact file paths"] a[aria-current="true"]\')',
										),
									"focus returned to the selected saved file",
								)
								expect(previews).toEqual([401, 200])
								expect(writes).toBe(0)
								expect((await owner.artifacts.retrieve(artifact.id)).version).toBe(1)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStartedAt)

								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll("main button")].some(button => {
											if (button.textContent.trim() !== "Save v2" || button.disabled) return false
											button.focus()
											return document.activeElement === button
										})`),
									"focus on Save v2",
								)
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: "Enter",
									code: "Enter",
									text: "\r",
									unmodifiedText: "\r",
									windowsVirtualKeyCode: 13,
								})
								await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" })
								await contains("Viewing v2")
								await contains(appendix)
								expect(
									await until(
										() =>
											evaluate<string | false>(
												"document.activeElement?.matches('[aria-label=\"File preview\"] h3') && document.activeElement.textContent.trim()",
											),
										"focus on the saved file preview",
									),
								).toBe(destination)
								expect(writes).toBe(1)
								expect(
									(await owner.artifacts.versions.file(artifact.id, 2, { file: destination }))
										.content,
								).toBe(appendix)
								expect(
									(await owner.artifacts.versions.file(artifact.id, 2, { file: "guide.txt" }))
										.content,
								).toBe(guide)

								await click("main button", "New version")
								await click(
									'[aria-label="Remove reports/appendix.txt from v3"]',
									"Remove from version",
								)
								await contains("Removed")
								expireHistory = true
								await click("main a", "Previous (v1)")
								await until(
									() =>
										evaluate<boolean>(
											'location.pathname === "/sign-in" || document.activeElement?.id === "artifact-version-sign-in-key"',
										),
									"renew sign-in for history",
								)
								expect(await evaluate<string>("location.pathname")).toBe(detail)
								await send("Input.insertText", { text: TEST_API_KEY })
								await click("main button", "Sign in")
								await contains("Viewing v1")
								await click("main a", "Next (v2)")
								await contains("Viewing v2")
								await contains("Removed")
								await contains("Save v3")
								try {
									await evaluate(`(() => {
										const input = document.querySelector('main input[type="file"]')
										const transfer = new DataTransfer()
										transfer.items.add(new File(["new text"], "summary.txt", { type: "text/plain" }))
										input.files = transfer.files
										input.dispatchEvent(new Event("change", { bubbles: true }))
									})()`)
									await until(async () => uploads === 1, "upload started")
									await click("main a", "Previous (v1)")
									await contains("Viewing v1")
								} finally {
									releaseUpload.resolve()
								}
								await click("main a", "Next (v2)")
								await contains("Viewing v2")
								await contains("Selected File · summary.txt")
								await evaluate('document.getElementById("artifact-draft-file-path").select()')
								await send("Input.insertText", { text: "summary.txt" })
								await click("main button", "Add to draft")
								await contains("Removed")
								await contains("summary.txt")
								expect(uploads).toBe(1)
								expect(writes).toBe(1)
								await click("main button", "Save v3")
								await contains("Viewing v3")
								expect(writes).toBe(2)
								expect(
									(await owner.artifacts.versions.file(artifact.id, 3, { file: "summary.txt" }))
										.content,
								).toBe("new text")
								await expect(
									owner.artifacts.versions.file(artifact.id, 3, { file: destination }),
								).rejects.toMatchObject({ status: 404 })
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
