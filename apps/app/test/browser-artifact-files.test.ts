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
	"filters a large Artifact, previews the selected file beside the list and keeps the pinned revision",
	{ timeout: 75_000, tags: ["acceptance", "browser-artifact-files"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const filename = "review/Café summary.txt"
					const first = "Draft summary\nTotal: 24\n"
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
								const { send, evaluate } = browser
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
								await fill("#artifact-version", "1")
								await click('button[type="submit"]')
								await readPreview(first)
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
								await send("Page.reload")
								await readPreview(first)
								expect(await location()).toEqual({ path, version: "1", file: filename })
								const saved = await owner.artifacts.versions.file(artifact.id, 1, {
									file: filename,
								})
								expect(saved.content).toBe(first)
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
