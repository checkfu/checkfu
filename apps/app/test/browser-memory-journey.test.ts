import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"keeps a Chrome memory draft through a stale save and requires a deliberate overwrite",
	{ timeout: 75_000, tags: ["acceptance", "browser-memory-conflict"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to the Chrome executable for this verification.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const store = await client.waitForPending(
							await client.memoryStores.create({ name: "Browser memory review" }),
						)
						const original = "Original café notes.\n"
						const newer = "A teammate's saved revision.\n"
						const draft = "My browser draft.\n"
						const memory = await client.waitForPending(
							await client.memoryStores.memories.create(store.id, {
								path: "/notes/guide.md",
								content: original,
							}),
						)
						const retrieve = () => client.memoryStores.memories.retrieve(store.id, memory.id)
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async ({ evaluate, send }, browser) => {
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
								const path = `/memory-stores/${store.id}/memories/${memory.id}`
								await send("Page.navigate", { url: origin + path })
								await hasText("Sign in")
								await until(
									() =>
										evaluate<boolean>(
											"(() => { const field = document.querySelector('input[name=key]'); if (!field) return false; field.focus(); return true })()",
										),
									"the sign-in field",
								)
								await send("Input.insertText", { text: TEST_API_KEY })
								await click("Sign in")
								await contentIs(original)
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
