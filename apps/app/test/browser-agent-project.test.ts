import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseAgentDefinition } from "@checkfu/authoring/document"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { strFromU8, unzipSync } from "fflate"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const model = "browser-project-model"

it.skipIf(!required && !chrome)(
	"starts from the saved Agent and distinguishes code examples from the downloadable project",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const downloads = await mkdtemp(join(tmpdir(), "agent-project-"))
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, (id) => id === model),
					)
					yield* Effect.promise(async () => {
						const baseUrl = "https://api.test"
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: baseUrl,
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const created = await owner.agents.create({
								name: "Reading room assistant",
								model,
								system: "List reading room entries.",
							})
							const saved = await owner.agents.update(created.id, {
								version: created.version,
								system: "List two reading room entries and cite their shelf marks.",
							})
							await owner.environments.create({ name: "Reading room" })
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('button, main a')].some(control => {
													if (control.textContent.trim() !== ${JSON.stringify(label)} || control.disabled) return false;
													control.click();
													return true;
												})`),
											label,
										)
									let completedDownloads = 0
									const stop = browser.onDownloadProgress(({ state }) => {
										if (state === "completed") {
											completedDownloads++
										}
									})
									try {
										await send("Browser.setDownloadBehavior", {
											behavior: "allow",
											eventsEnabled: true,
											downloadPath: downloads,
										})
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: true,
										})
										await send("Page.navigate", { url: origin + "/agents/" + saved.id })
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("Sign in")
										const actionLabels = (selector: string) =>
											evaluate<
												Array<string>
											>(`[...document.querySelectorAll(${JSON.stringify(selector)})]
												.map(control => control.textContent.trim()).filter(Boolean)`)
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('main header h1')?.textContent === "${saved.name}"`,
												),
											"the saved Agent",
										)
										expect(await actionLabels("main header a, main header button")).toEqual([
											"Agents",
											"Start session",
											"Edit",
											"Archive",
										])
										expect(await actionLabels('[aria-label="Code and export"] button')).toEqual([
											"Code examples",
											"Export as code",
										])
										await click("Code examples")
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('[aria-label="Integration examples"]')?.innerText.includes("Start a new session using agent v${saved.version}.")`,
												),
											"code examples for the exact saved revision",
										)
										expect(completedDownloads).toBe(0)
										await click("Export as code")
										await until(
											() => completedDownloads === 1,
											"the project ZIP to finish downloading",
										)
										await until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('main [role="status"] code')].some(
													code => code.textContent === 'checkfu apply . --dry-run'
												)`),
											"the safe preview command for the downloaded project",
										)
										const draftShows = (version: number, picked: string | null) =>
											until(
												() =>
													evaluate<boolean>(`(() => {
													const query = new URLSearchParams(location.search);
													const agent = [...document.querySelectorAll('label')].find(label => label.textContent === 'Agent')?.control;
													return location.pathname === "/sessions/new" && query.get("agent") === ${JSON.stringify(saved.id)} &&
														query.get("agent_version") === ${JSON.stringify(picked)} &&
														agent?.selectedOptions[0]?.textContent.includes(${JSON.stringify(`v${version}`)}) === true;
												})()`),
												`the Session draft with v${version} of the same saved Agent`,
											)
										await click("Start session")
										await draftShows(saved.version, null)
										expect(completedDownloads).toBe(1)
										await send("Page.navigate", {
											url: `${origin}/agents/${saved.id}?version=${created.version}`,
										})
										await click("Start session")
										await draftShows(created.version, String(created.version))
									} finally {
										stop()
									}
								}),
							)
							const zip = unzipSync(
								new Uint8Array(await readFile(join(downloads, "reading-room-assistant.zip"))),
							)
							const definitionFile = "agents/reading-room-assistant.md"
							expect(Object.keys(zip).sort()).toEqual([definitionFile, "checkfu-lock.json"])
							const definition = zip[definitionFile]
							const lock = zip["checkfu-lock.json"]
							assert.ok(definition && lock)
							expect(parseAgentDefinition(strFromU8(definition))).toMatchObject({
								name: saved.name,
								system: saved.system,
								model: saved.model.id,
							})
							expect(JSON.parse(strFromU8(lock)) as unknown).toMatchObject({
								base_url: baseUrl,
								resources: { [`./${definitionFile}`]: { kind: "agent", id: saved.id } },
							})
							expect(strFromU8(definition) + strFromU8(lock)).not.toContain(TEST_API_KEY)
							expect((await owner.agents.retrieve(saved.id)).version).toBe(saved.version)
							expect((await owner.sessions.list()).data).toEqual([])
						} finally {
							await owner.close()
						}
					})
				}).pipe(Effect.scoped),
			)
		} finally {
			await rm(downloads, { recursive: true, force: true })
		}
	},
)
