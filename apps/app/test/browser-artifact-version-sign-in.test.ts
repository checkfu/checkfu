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
	"keeps an Artifact version draft through renewed sign-in and saves it once",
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
						const content = "Add the appendix to the next reading group review."
						const bytes = new TextEncoder().encode(content)
						const original = "The reading group meets on Thursday."
						const artifact = await owner.artifacts.create({
							name: "Reading group notes",
							files: [{ path: "notes.txt", content: original }],
						})
						const fileUpload = await apiFetch("https://api.test/v1/files?filename=appendix.txt", {
							method: "POST",
							headers: {
								authorization: `Bearer ${TEST_API_KEY}`,
								"content-type": "text/plain",
								"content-length": String(bytes.byteLength),
							},
							body: bytes,
						})
						expect(fileUpload.status).toBe(201)
						const file = (await fileUpload.json()) as { readonly id: string }
						const artifactPath = `/artifacts/${artifact.id}`
						const versions = `/v1${artifactPath}/versions`
						const writes: Array<unknown> = []
						let forwardWrites = 0
						let reads = 0
						const proxy: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const { pathname } = new URL(request.url)
							if (request.method === "GET" && pathname === `/v1/files/${file.id}`) {
								reads++
								if (reads <= 2) {
									return new Response(null, {
										status: reads === 1 ? 401 : 503,
										headers: { "x-should-retry": "false" },
									})
								}
							}
							if (request.method === "POST" && pathname === versions) {
								writes.push(await request.clone().json())
								if (writes.length === 1) {
									return new Response(null, { status: 401 })
								}
								forwardWrites++
								return apiFetch(request)
							}
							return apiFetch(request)
						}

						await withDashboard(proxy, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const selected = `${artifactPath}?path=notes.txt`
								const destination = "reports/appendix.txt"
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
								const contains = (value: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector("main")?.innerText.includes(${JSON.stringify(value)})`,
											),
										value,
									)
								const authenticateDraft = async (description: string) => {
									await contains(description)
									await until(
										() =>
											evaluate<boolean>(
												'document.activeElement?.id === "artifact-version-sign-in-key"',
											),
										"focus in the Artifact draft sign-in form",
									)
									await send("Input.insertText", { text: TEST_API_KEY })
									await click("Sign in")
								}
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: true,
								})
								await send("Page.navigate", { url: origin + selected })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await contains("Viewing v1")
								const documentStartedAt = await evaluate<number>("performance.timeOrigin")
								await click("New version")
								await until(
									() =>
										evaluate<boolean>(`(() => {
									const picker = document.getElementById("workspace-saved-file")
									const id = ${JSON.stringify(file.id)}
									if (!picker || ![...picker.options].some(option => option.value === id)) return false
									picker.value = id
									picker.dispatchEvent(new Event("change", { bubbles: true }))
									return true
								})()`),
									"the exact saved File",
								)
								await click("Use file")
								await authenticateDraft("Your version draft is still here. Sign in to continue.")
								await click("Retry File")
								await contains("Selected File · appendix.txt")
								expect(reads).toBe(3)
								expect(writes).toHaveLength(0)
								await until(
									() =>
										evaluate<boolean>(`(() => {
									const field = document.getElementById("artifact-draft-file-path")
									if (!field) return false
									field.focus()
									field.select()
									return document.activeElement === field
								})()`),
									"the destination path field",
								)
								await send("Input.insertText", { text: destination })
								await click("Add to draft")
								await click("Save v2")
								await authenticateDraft("Your version draft is still here. Sign in to continue.")
								await until(
									() =>
										evaluate<boolean>('document.activeElement?.textContent.trim() === "Save v2"'),
									"focus returned to Save",
								)
								await contains(destination)
								expect(await evaluate<string>("location.pathname + location.search")).toBe(selected)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStartedAt)
								expect(writes).toHaveLength(1)
								expect(forwardWrites).toBe(0)
								expect((await owner.artifacts.retrieve(artifact.id)).version).toBe(1)

								await click("Save v2")
								await contains("Viewing v2")
								await contains(content)
								expect(
									await evaluate<string>('new URL(location.href).searchParams.get("version")'),
								).toBe("2")
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStartedAt)
								expect(
									await evaluate<string>('new URL(location.href).searchParams.get("path")'),
								).toBe(destination)
								expect(writes).toHaveLength(2)
								expect(forwardWrites).toBe(1)
								expect(writes[1]).toEqual(writes[0])
								const current = await owner.artifacts.retrieve(artifact.id)
								expect(current.version).toBe(2)
								const saved = await owner.artifacts.versions.file(artifact.id, 2, {
									file: destination,
								})
								expect(saved.content).toBe(content)
								expect(
									(await owner.artifacts.versions.file(artifact.id, 2, { file: "notes.txt" }))
										.content,
								).toBe(original)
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
