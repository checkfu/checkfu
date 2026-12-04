import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { pinnedMountJourney } from "../../api/test/workerd/PinnedMountJourney.ts"
import { codingJourney } from "../../api/test/workerd/CodingJourney.ts"
import type { CodingDriver } from "../../api/test/workerd/CodingJourney.ts"
import { piSessionHelpers, startPiSessionStack } from "../../api/test/workerd/PiSessionStack.ts"
import type { SavedOutputs } from "../../api/test/workerd/PiSessionStack.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"fixes a mounted coding project in Chrome and independently runs both downloaded versions",
	{
		timeout: 240_000,
		tags: ["acceptance", "coding-task-ui", "file-mount-ui", "live-reply-ui"],
	},
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the native browser coding journey")
		const directory = await mkdtemp(join(tmpdir(), "browser-coding-"))
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		let stack: Awaited<ReturnType<typeof startPiSessionStack>> | undefined
		try {
			stack = await startPiSessionStack({ signal, logs })
			const { worker, agentId, environmentId, fakeOpenAI } = stack
			const { apiJson, apiFetch, listAllEvents, waitForSession } = piSessionHelpers({
				baseUrl: () => worker.baseUrl,
				agentId: () => agentId,
				environmentId: () => environmentId,
			})
			const forward: typeof globalThis.fetch = (input, init) => {
				const request = new Request(input, init)
				const url = new URL(request.url)
				return fetch(new Request(worker.baseUrl + url.pathname + url.search, request))
			}
			await withDashboard(
				forward,
				(origin) =>
					withChrome(chrome, async ({ send, evaluate, onDownloadProgress }) => {
						const contains = (text: string) =>
							until(
								() =>
									evaluate<boolean>(
										`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`,
									),
								text,
							)
						const click = (text: string) =>
							until(
								() =>
									evaluate<boolean>(
										`Array.from(document.querySelectorAll('button')).some(button => { if(button.textContent.trim() !== ${JSON.stringify(text)} || button.disabled) return false; button.click(); return true })`,
									),
								text,
							)
						await send("Page.navigate", { url: origin + "/sessions/new" })
						await enterDashboardKey({ evaluate, send }, TEST_API_KEY)
						await click("Sign in")
						await contains("New session")
						let sessionId = ""
						let previousMessage: string | undefined
						const files = new Map<string, { readonly turn: number; readonly filename: string }>()
						const remember = (capture: SavedOutputs) => {
							for (const file of capture.files) {
								files.set(file.id, { turn: capture.turn, filename: file.origin.path })
							}
							return capture
						}
						const showHistory = async () => {
							if (
								await evaluate<boolean>(
									"Array.from(document.querySelectorAll('button')).some(button => button.textContent.trim() === 'Output history')",
								)
							) {
								await click("Output history")
							}
							await click("Refresh history")
						}
						const history: CodingDriver["history"] = async (id, { order, limit, page }) => {
							await showHistory()
							const query = new URLSearchParams({ order, limit: String(limit) })
							if (page !== undefined) {
								query.set("page", page)
							}
							const response = await apiJson<Awaited<ReturnType<CodingDriver["history"]>>>(
								`/v1/sessions/${id}/outputs/history?${query}`,
							)
							expect(response.status).toBe(200)
							for (const capture of response.body.data) {
								remember(capture)
								const labels = capture.files.map(({ origin }) => `Download ${origin.path}`).sort()
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const section = document.querySelector('[aria-label="Output capture from turn ${capture.turn}"]');
											if (!section?.innerText.includes("Turn ${capture.turn} · Saved")) return false;
											const names = [...section.querySelectorAll('button[aria-label^="Download "]')]
												.map(button => button.getAttribute('aria-label')).sort();
											return JSON.stringify(names) === JSON.stringify(${JSON.stringify(labels)});
										})()`),
									`saved file actions for turn ${capture.turn}`,
								)
							}
							return response.body
						}
						const driver: CodingDriver = {
							upload: async (filename, bytes) => {
								const path = join(directory, filename)
								await writeFile(path, bytes)
								const before = new Set(
									(
										await apiJson<{ data: ReadonlyArray<{ id: string }> }>("/v1/files")
									).body.data.map(({ id }) => id),
								)
								await until(
									() => evaluate<boolean>("document.querySelector('input[type=file]') !== null"),
									"file upload control",
								)
								const dom = await send("DOM.getDocument")
								assert.ok(dom?.root)
								const input = await send("DOM.querySelector", {
									nodeId: dom.root.nodeId,
									selector: "input[type=file]",
								})
								assert.ok(input?.nodeId)
								await send("DOM.setFileInputFiles", { nodeId: input.nodeId, files: [path] })
								await contains(filename + " · read-only")
								const uploaded = await until(
									async () =>
										(
											await apiJson<{ data: ReadonlyArray<{ id: string; filename: string }> }>(
												"/v1/files",
											)
										).body.data.find((file) => file.filename === filename && !before.has(file.id)),
									"uploaded file identity",
								)
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const label = [...document.querySelectorAll('label')].find(label =>
												label.textContent.trim() === 'File mount path' && label.control?.placeholder === ${JSON.stringify(filename)}
											);
											if (!label) return false;
											label.control.focus();
											label.control.select();
											return true;
										})()`),
									`mount path for ${filename}`,
								)
								await send("Input.insertText", { text: `source/${filename}` })
								return uploaded
							},
							create: async (resources) => {
								await click("Start session")
								sessionId = await until(async () => {
									const path = await evaluate<string>("location.pathname")
									return path.startsWith("/sessions/sess_") ? path.split("/").at(-1) : undefined
								}, "created session navigation")
								const admitted = await apiJson<{ readonly resources: ReadonlyArray<unknown> }>(
									`/v1/sessions/${sessionId}`,
								)
								expect(admitted.status).toBe(200)
								expect(admitted.body.resources).toHaveLength(resources.length)
								for (const resource of resources) {
									assert.equal(resource.type, "file")
									expect(admitted.body.resources).toContainEqual(
										expect.objectContaining({
											...resource,
											mount_path: `/mnt/session/uploads/${resource.mount_path}`,
										}),
									)
								}
								return { id: sessionId }
							},
							send: async (_id, text) => {
								if (previousMessage !== undefined) {
									await send("Page.navigate", { url: `${origin}/sessions/${sessionId}` })
									await contains(previousMessage)
								}
								await until(
									() =>
										evaluate<boolean>(
											"document.querySelector('textarea[aria-label=Message]') !== null",
										),
									"message composer",
								)
								await evaluate(
									"(() => { const input = document.querySelector('textarea[aria-label=Message]'); input.focus(); input.select() })()",
								)
								await send("Input.insertText", { text })
								await click("Send")
								previousMessage = text
							},
							outputs: async () => {
								const capture = await until(async () => {
									const saved = (await apiJson<SavedOutputs>(`/v1/sessions/${sessionId}/outputs`))
										.body
									return saved.turn > 0 &&
										(await evaluate<boolean>(
											`(document.body?.innerText ?? "").includes(${JSON.stringify(`Saved in turn ${saved.turn}`)})`,
										))
										? saved
										: undefined
								}, "visible saved outputs")
								return remember(capture)
							},
							history,
							download: async (id) => {
								await showHistory()
								const file = files.get(id)
								assert.ok(file)
								const target = join(directory, crypto.randomUUID())
								await mkdir(target)
								let done = false
								const unlisten = onDownloadProgress(({ state }) => {
									if (state === "completed") {
										done = true
									}
								})
								try {
									await send("Browser.setDownloadBehavior", {
										behavior: "allow",
										eventsEnabled: true,
										downloadPath: target,
									})
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const section = document.querySelector('[aria-label="Output capture from turn ${file.turn}"]');
												const button = section?.querySelector('[aria-label="Download ${file.filename}"]');
												if (!button || button.disabled) return false;
												button.click();
												return true;
											})()`),
										`download action for ${file.filename} from turn ${file.turn}`,
									)
									await until(() => done, "completed browser download")
									return await readFile(join(target, file.filename))
								} finally {
									unlisten()
								}
							},
							// External revocation is injected through HTTP; this journey credits the
							// browser's next task and source refusal, not a file-deletion UI.
							remove: async (id) => {
								const response = await apiFetch(`/v1/files/${id}`, { method: "DELETE" })
								expect(response.status).toBe(200)
								await response.arrayBuffer()
							},
							archive: async () => {
								await click("Archive")
								await click("Archive session")
								await until(async () => {
									const result = await apiJson<{ archived_at: string | null }>(
										`/v1/sessions/${sessionId}`,
									)
									return (
										result.status === 200 &&
										typeof result.body.archived_at === "string" &&
										/^\d{4}-\d{2}-\d{2}T/u.test(result.body.archived_at)
									)
								}, "archived session")
								await until(
									() =>
										evaluate<boolean>(
											`![...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Archive')`,
										),
									"archive action removed",
								)
							},
						}
						try {
							await codingJourney({
								baseUrl: worker.baseUrl,
								agentId,
								environmentId,
								model: fakeOpenAI,
								driver,
								signal,
							})
							await send("Page.navigate", { url: origin + "/sessions/new" })
							await contains("New session")
							previousMessage = undefined
							const { id } = await driver.create([])
							const prompt = "Write a one-sentence update about the report."
							const partial = "The revised report"
							const reply = `${partial} is ready to review.`
							const suffix = Promise.withResolvers<void>()
							fakeOpenAI.setHandler(() => ({
								kind: "reply",
								text: reply,
								holdAfter: { splitAt: partial.length, release: suffix.promise },
							}))
							try {
								await driver.send(id, prompt)
								await fakeOpenAI.waitForRequest(({ lastUserText }) => lastUserText === prompt)
								await contains(partial)
								expect(
									await evaluate<boolean>(`(() => {
										const row = Array.from(document.querySelectorAll("li")).find(
											(candidate) => candidate.textContent?.includes(${JSON.stringify(partial)}),
										)
										if (row === undefined) return false
										globalThis.checkfuPreviewRow = row
										return true
									})()`),
								).toBe(true)
								expect(await evaluate<string>('document.body?.innerText ?? ""')).not.toContain(
									reply,
								)
								expect(
									(await listAllEvents(id)).filter(({ type }) => type === "agent.message"),
								).toEqual([])
							} finally {
								suffix.resolve()
							}
							await waitForSession(id, (state) => state.status === "idle" && state.turn === 1)
							await until(
								() => evaluate<boolean>("globalThis.checkfuPreviewRow?.isConnected === false"),
								"the committed reply replaces the provisional transcript row",
							)
							await contains(reply)
							const expectSingleReply = async () => {
								const displayed = await evaluate<string>('document.body?.innerText ?? ""')
								expect(displayed.split(partial)).toHaveLength(2)
								expect(displayed).toContain(reply)
							}
							await expectSingleReply()
							expect(
								(await listAllEvents(id))
									.filter(({ type }) => type === "agent.message")
									.map(({ content }) => content?.map(({ text }) => text).join("")),
							).toEqual([reply])
							await send("Page.navigate", { url: `${origin}/sessions/${id}` })
							await contains(reply)
							await expectSingleReply()
							await driver.archive(id)
						} catch (error) {
							Object.assign(task.meta, {
								browserText: await evaluate<string>('document.body?.innerText ?? ""'),
								browserUrl: await evaluate<string>("location.href"),
								savedOutputs:
									sessionId === ""
										? null
										: (await apiJson<SavedOutputs>(`/v1/sessions/${sessionId}/outputs`)).body,
							})
							throw error
						}
					}),
				TEST_API_KEY,
			)
		} finally {
			Object.assign(task.meta, {
				workerLogs: logs.join("").slice(-30_000),
				modelRequests: stack?.fakeOpenAI.requests.length ?? 0,
			})
			await stack?.worker.stop()
			await stack?.fakeOpenAI.close()
			await stack?.fakeGitHub.close()
			await rm(directory, { recursive: true, force: true })
		}
	},
)

it.skipIf(!required && !chrome)(
	"pins older artifact and skill versions in Chrome and reads the current versions in a new session",
	{ timeout: 240_000, tags: ["acceptance", "artifact-mount-ui", "skill-mount-ui"] },
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH to verify artifact and skill mounts in Chrome")
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		const { worker, agentId, environmentId, fakeOpenAI, fakeGitHub } = await startPiSessionStack({
			signal,
			logs,
		})
		try {
			await withDashboard(
				(input, init) => {
					const request = new Request(input, init)
					const url = new URL(request.url)
					return fetch(new Request(worker.baseUrl + url.pathname + url.search, request))
				},
				(origin) =>
					withChrome(chrome, async ({ send, evaluate }) => {
						const click = (name: string) =>
							until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll("button")].some(button => {
							if (button.textContent.trim() !== ${JSON.stringify(name)} || button.disabled) return false
							button.click()
							return true
						})`),
								name,
							)
						const contains = async (text: string) => {
							await until(
								() =>
									evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(text)})`),
								text,
							)
						}
						const navigateNew = () => send("Page.navigate", { url: origin + "/sessions/new" })
						await navigateNew()
						await enterDashboardKey({ evaluate, send }, TEST_API_KEY)
						await click("Sign in")
						await contains("New session")
						await pinnedMountJourney({
							baseUrl: worker.baseUrl,
							agentId,
							environmentId,
							model: fakeOpenAI,
							signal,
							driver: {
								create: async (resources) => {
									await navigateNew()
									await contains("New session")
									for (const resource of resources) {
										await click(resource.type === "artifact" ? "Artifact files" : "Skill")
										const label = resource.type === "artifact" ? "Artifact" : "Skill"
										await until(
											() =>
												evaluate<boolean>(`(() => {
											const picker = [...document.querySelectorAll("label")]
												.find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control
											const value = ${JSON.stringify(resource.artifact_id)}
											if (!picker || ![...picker.options].some(option => option.value === value)) return false
											picker.value = value
											picker.dispatchEvent(new Event("change", { bubbles: true }))
											return true
										})()`),
											`the ${label} in the resource picker`,
										)
										if (resource.version !== undefined) {
											await until(
												() =>
													evaluate<boolean>(`(() => {
											const field = [...document.querySelectorAll("label")]
												.filter(label => label.textContent.trim() === "Version").at(-1)?.control
											if (!field) return false
											field.focus()
											return document.activeElement === field
										})()`),
												`the ${label} version input`,
											)
											await send("Input.insertText", { text: String(resource.version) })
										}
									}
									await click("Start session")
									const id = await until(async () => {
										const pathname = await evaluate<string>("location.pathname")
										return pathname.startsWith("/sessions/sess_")
											? pathname.split("/").at(-1)
											: undefined
									}, "the admitted session")
									return { id }
								},
								send: async (_id, text) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
									const field = document.querySelector('textarea[aria-label="Message"]')
									if (!field) return false
									field.focus()
									return document.activeElement === field
								})()`),
										"the session message box",
									)
									await send("Input.insertText", { text })
									await click("Send")
								},
								visibleReply: async (snippets) => {
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Session transcript"] > li')]
											.some(row => row.firstElementChild?.firstElementChild?.textContent === "Agent"
												&& ${JSON.stringify(snippets)}.every(snippet => row.innerText.includes(snippet)))`),
										"the agent reply with both mounted versions",
									)
								},
							},
						})
					}),
				TEST_API_KEY,
				worker.baseUrl,
			)
		} finally {
			await worker.stop()
			await fakeOpenAI.close()
			await fakeGitHub.close()
		}
	},
)
