import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"removes a File from the next Artifact version and keeps the old version readable",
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
						const oldFile = { path: "PLAN.md", content: "Read one chapter before Tuesday." }
						const plan = {
							path: "plan.md",
							content: "Read the updated chapter list.",
							content_type: "text/markdown",
						}
						const artifact = await owner.artifacts.create({
							name: "Reading group",
							files: [oldFile, plan],
						})
						const savedPlan = await owner.artifacts.versions.file(artifact.id, 1, {
							file: plan.path,
						})
						const versions = `/v1/artifacts/${artifact.id}/versions`
						const writes: Array<unknown> = []
						const proxy: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (request.method === "POST" && new URL(request.url).pathname === versions) {
								writes.push(await request.clone().json())
							}
							return apiFetch(request)
						}
						await withDashboard(proxy, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: true,
								})
								const action = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll("main button")].some(button => {
												if (button.disabled || (button.getAttribute("aria-label") ?? button.textContent.trim()) !== ${JSON.stringify(label)}) return false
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
								const leave = async (answer: "Keep editing" | "Discard and leave") => {
									await openDashboardLink(evaluate, "/artifacts")
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector('dialog:modal')?.textContent.includes('Your artifact changes will be lost') || location.pathname === '/artifacts'`,
											),
										"the artifact draft question or navigation",
									)
									expect(await evaluate<string>("location.pathname")).toBe(artifactPath)
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll("dialog:modal button")].some(b => {
											if (b.disabled || b.textContent.trim() !== ${JSON.stringify(answer)}) return false
											b.click()
											return true
										})`),
										answer,
									)
									await until(
										() => evaluate<boolean>("document.querySelector('dialog:modal') === null"),
										"the draft answer",
									)
								}
								const artifactPath = `/artifacts/${artifact.id}`
								await send("Page.navigate", {
									url: origin + artifactPath + "?path=" + oldFile.path,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await action("Sign in")
								await contains(oldFile.content)
								await action("New version")
								await contains("New version from v1")
								expect(
									await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
								).toBe(true)
								expect(
									await evaluate<boolean>(
										`[...document.querySelectorAll("main button")].some(button => button.getAttribute("aria-label") === ${JSON.stringify(`Remove ${oldFile.path} from v2`)})`,
									),
								).toBe(true)
								await action(`Remove ${oldFile.path} from v2`)
								await contains("Removed")
								await leave("Keep editing")
								await contains("Removed")
								await contains(oldFile.content)
								expect(writes).toHaveLength(0)
								expect((await owner.artifacts.retrieve(artifact.id)).version).toBe(1)

								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Artifact file paths"] a')].some(link => {
											if (link.textContent.trim() !== ${JSON.stringify(plan.path)}) return false
											link.click()
											return true
										})`),
									"the remaining saved File",
								)
								await contains(plan.content)
								await action(`Remove ${plan.path} from v2`)
								await contains("A version needs at least one file.")
								expect(
									await evaluate<boolean>(
										'[...document.querySelectorAll("main button")].some(button => button.textContent.trim() === "Save v2" && button.disabled)',
									),
								).toBe(true)
								expect(writes).toHaveLength(0)
								await action(`Keep ${plan.path} in v2`)
								await action("Save v2")
								await contains("Viewing v2")
								await contains(plan.content)
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.matches('[aria-label="File preview"] h3') &&
												document.activeElement.textContent === ${JSON.stringify(plan.path)}`,
										),
									"focus on the saved version's remaining File",
								)
								expect(await evaluate<string>("location.pathname + location.search")).toBe(
									artifactPath + `?version=2&path=${plan.path}`,
								)
								await action("New version")
								await action(`Remove ${plan.path} from v3`)
								await contains("Removed")
								await leave("Discard and leave")
								await until(
									() => evaluate<boolean>("location.pathname === '/artifacts'"),
									"return to artifacts",
								)
							}),
						)
						expect(writes).toEqual([
							{
								version: 1,
								files: [
									{ path: plan.path, sha256: savedPlan.sha256, content_type: "text/markdown" },
								],
							},
						])
						expect(
							await owner.artifacts.versions.file(artifact.id, 2, { file: plan.path }),
						).toEqual(savedPlan)
						await expect(
							owner.artifacts.versions.file(artifact.id, 2, { file: oldFile.path }),
						).rejects.toMatchObject({ status: 404 })
						expect(
							(await owner.artifacts.versions.file(artifact.id, 1, { file: oldFile.path })).content,
						).toBe(oldFile.content)
						expect(await owner.artifacts.retrieve(artifact.id)).toMatchObject({
							version: 2,
						})
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
