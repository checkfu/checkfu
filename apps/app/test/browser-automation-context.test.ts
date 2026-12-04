import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startPiSessionStack } from "../../api/test/workerd/PiSessionStack.ts"
import { scheduledAutomationJourney } from "../../api/test/workerd/ScheduledAutomationJourney.ts"
import type { ScheduleDriver } from "../../api/test/workerd/ScheduledAutomationJourney.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"starts a scheduled Automation with the selected saved File and verifies its context on rerun",
	{
		timeout: 300_000,
		tags: [
			"acceptance",
			"browser-automation-scheduled-context",
			"browser-automation-context-reuse",
		],
	},
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH to verify the scheduled Chrome journey")
		const directory = await mkdtemp(join(tmpdir(), "automation-context-"))
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		try {
			const { worker, environmentId, fakeOpenAI, fakeGitHub } = await startPiSessionStack({
				signal,
				logs,
			})
			const owner = new Checkfu({ baseUrl: worker.baseUrl, apiKey: TEST_API_KEY })
			try {
				const runKeys: Array<string | null> = []
				const lostReply = "The run reply was lost."
				let retryReply: Response | undefined
				const forward: typeof fetch = async (input, init) => {
					const request = new Request(input, init)
					const url = new URL(request.url)
					const triggering =
						request.method === "POST" && /^\/v1\/automations\/[^/]+\/run$/u.test(url.pathname)
					if (triggering) {
						runKeys.push(request.headers.get("idempotency-key"))
					}
					const response = await fetch(
						new Request(worker.baseUrl + url.pathname + url.search, request),
					)
					if (triggering && runKeys.length === 1 && response.ok) {
						await response.body?.cancel()
						return Response.json(
							{ error: { type: "service_unavailable", message: lostReply } },
							{ status: 503 },
						)
					}
					if (triggering && runKeys.length === 2) {
						retryReply = response.clone()
					}
					return response
				}
				await withDashboard(
					forward,
					(origin) =>
						withChrome(chrome, async (browser, version) => {
							const { evaluate, send } = browser
							Object.assign(task.meta, { browserVersion: version })
							const navigate = (path: string) => send("Page.navigate", { url: origin + path })
							const textVisible = (text: string) =>
								until(
									() =>
										evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(text)})`),
									text,
								)
							const click = (text: string) =>
								until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('button')].some(button => {
											if (button.disabled || button.textContent.trim() !== ${JSON.stringify(text)}) return false;
											button.click();
											return true;
										})`),
									text,
								)
							const control = (label: string) =>
								`[...document.querySelectorAll('label')].find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control`
							const fill = async (label: string, value: string) => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const input = ${control(label)};
											if (!input || input.disabled) return false;
											input.focus();
											input.select();
											return true;
										})()`),
									label,
								)
								await send("Input.insertText", { text: value })
							}
							const choose = (label: string, value: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
											const select = ${control(label)};
											const value = ${JSON.stringify(value)};
											if (!select || select.disabled || ![...select.options].some(option => option.value === value && !option.disabled)) return false;
											select.value = value;
											select.dispatchEvent(new Event('change', { bubbles: true }));
											return true;
										})()`),
									"selection of " + label,
								)
							const selectVault = (name: string, selected: boolean) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
										const vault = ${control(name)};
										if (!vault || vault.disabled) return false;
										if (vault.checked !== ${selected}) vault.click();
										return vault.checked === ${selected};
									})()`),
									`vault selection for ${name}`,
								)
							await navigate("/automations")
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await textVisible("Automations")
							const driver: ScheduleDriver = {
								upload: async (filename, source, agentId) => {
									await until(
										async () =>
											(await owner.vaults.list()).data.some(
												(vault) => vault.display_name === "Scheduled access",
											),
										"the new vault in the vault listing",
									)
									const alternate = "A different file with the same name."
									const uploaded = await fetch(
										worker.baseUrl + "/v1/files?" + new URLSearchParams({ filename }),
										{
											method: "POST",
											headers: {
												authorization: `Bearer ${TEST_API_KEY}`,
												"content-type": "text/plain",
											},
											body: alternate,
										},
									)
									expect(uploaded.status, await uploaded.clone().text()).toBe(201)
									const { id: alternateId } = (await uploaded.json()) as { readonly id: string }
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: false,
									})
									await navigate("/files")
									const path = join(directory, filename)
									await writeFile(path, source)
									await until(
										() => evaluate<boolean>("document.querySelector('input[type=file]') !== null"),
										"the Files library upload control",
									)
									const dom = await send("DOM.getDocument")
									assert.ok(dom?.root)
									const control = await send("DOM.querySelector", {
										nodeId: dom.root.nodeId,
										selector: "input[type=file]",
									})
									assert.ok(control?.nodeId)
									await send("DOM.setFileInputFiles", { nodeId: control.nodeId, files: [path] })
									const attached = await until(
										async () =>
											(await owner.files.list()).data.find(
												(file) => file.filename === filename && file.id !== alternateId,
											),
										filename + " persisted as a separate File",
									)
									await until(
										() =>
											evaluate<boolean>(`new URLSearchParams(location.search).get('file') === ${JSON.stringify(attached.id)} &&
												document.querySelector('[aria-label="File details"] h2')?.textContent.trim() === ${JSON.stringify(filename)}`),
										"the uploaded File selected in the details panel",
									)
									expect(Buffer.from(await owner.files.content(attached.id)).toString()).toBe(
										source,
									)
									expect(Buffer.from(await owner.files.content(alternateId)).toString()).toBe(
										alternate,
									)
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('[aria-label="File details"] a')].some(link => {
												if (link.textContent.trim() !== "Use in new automation") return false
												const { left, right, width } = link.getBoundingClientRect()
												if (width === 0 || left < 0 || right > document.documentElement.clientWidth) return false
												link.click()
												return true
											})`),
										"Use in new automation from the selected File",
									)
									await textVisible(filename + " · read-only")
									await send("Emulation.clearDeviceMetricsOverride")
									await choose("Agent", agentId)
									await choose("Environment", environmentId)
									return attached.id
								},
								create: async ({ name, prompt, expression, fileId, memoryId, credentialId }) => {
									await fill("Name", name)
									await fill("Message", prompt)
									await click("On a schedule")
									await fill("Timezone", "UTC")
									await click("Memory store")
									await choose("Store", memoryId)
									await selectVault("Scheduled access", true)
									await choose("Credential for docs", credentialId)
									await fill("Schedule", expression)
									await click("Create automation")
									const id = await until(
										() =>
											evaluate<string | undefined>(
												String.raw`location.pathname.match(/^\/automations\/(auto_[^/]+)$/u)?.[1]`,
											),
										"the automation saved from the form",
									)
									await textVisible("No runs yet.")
									const saved = await owner.automations.retrieve(id)
									expect(saved.resources.filter(({ type }) => type === "file")).toEqual([
										expect.objectContaining({ type: "file", file_id: fileId }),
									])
									return id
								},
								edit: async (id, revision, { message, credentialId, vaultId }) => {
									await navigate("/automations/" + id)
									await click("Edit")
									await fill("Message", message)
									await selectVault("Follow-up access", true)
									await choose("Credential for docs", credentialId)
									await selectVault("Scheduled access", false)
									await click("Save")
									await until(async () => {
										const current = await owner.automations.retrieve(id)
										return (
											current.revision > revision &&
											current.vault_ids.length === 1 &&
											current.vault_ids[0] === vaultId &&
											current.mcp_server_credentials.some(
												(binding) =>
													binding.mcp_server_name === "docs" &&
													binding.credential_id === credentialId,
											) &&
											current.initial_events.some(
												(event) =>
													event.type === "user.message" &&
													event.content.some((block) => block.text === message),
											)
										)
									}, "the saved message and credential edit")
								},
								run: async (id) => {
									await click("Run now")
									await textVisible(lostReply)
									const accepted = await until(
										async () =>
											(await owner.automations.runs.list(id)).data.find(
												(run) => run.trigger.type === "manual" && run.session_id !== null,
											),
										"the run had committed before the lost reply",
									)
									await click("Retry run")
									const replayed = await until(() => retryReply, "the response to retrying the run")
									expect(replayed.status).toBe(201)
									expect(await replayed.json()).toMatchObject({
										id: accepted.id,
										run: accepted.run,
										session_id: accepted.session_id,
									})
									expect(runKeys).toHaveLength(2)
									expect(runKeys[0]).toBeTruthy()
									expect(runKeys[1]).toBe(runKeys[0])
									assert.ok(accepted.session_id)
									return { ...accepted, session_id: accepted.session_id }
								},
								openRun: async (automationId, sessionId, trigger, reply) => {
									expect(await evaluate<string>("location.pathname")).toBe(
										"/automations/" + automationId,
									)
									const documentStarted = await evaluate<number>("performance.timeOrigin")
									const session = "/sessions/" + sessionId
									const run = await until(
										async () =>
											(await owner.automations.runs.list(automationId)).data.find(
												({ session_id, first_turn }) =>
													session_id === sessionId && first_turn?.status === "completed",
											),
										`the completed ${trigger} run recorded for this Session`,
									)
									await click("Refresh runs")
									const href = `${session}?from=${encodeURIComponent(`/automations/${automationId}/runs/${run.run}`)}`
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('tr')].some(row => {
												const link = row.querySelector('a[href="' + ${JSON.stringify(href)} + '"]');
											if (!link || !row.cells[1]?.innerText.startsWith(${JSON.stringify(trigger)}) || row.cells[2]?.innerText.trim() !== 'Completed') return false;
												if (performance.timeOrigin !== ${JSON.stringify(documentStarted)}) return false;
												link.click();
												return true;
											})`),
										`the completed ${trigger} run linked to its own Session`,
									)
									await until(
										() =>
											evaluate<boolean>(`location.pathname === ${JSON.stringify(session)} &&
												document.querySelector('[aria-label="Session transcript"]')?.innerText.includes(${JSON.stringify(reply)})`),
										`the completed ${trigger} transcript`,
									)
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('aside[aria-label="Session activity and settings"] a')].some(link =>
												link.getAttribute("href") === ${JSON.stringify("/automations/" + automationId)} &&
												link.textContent.trim() === "Open automation"
											)`),
										"the Session link to the originating Automation",
									)
									expect((await owner.sessions.retrieve(sessionId)).automation_run).toMatchObject({
										run_id: run.id,
										automation_id: automationId,
									})
									await navigate(session)
									const runPath = `/automations/${automationId}/runs/${run.run}`
									await until(
										() =>
											evaluate<boolean>(`(() => {
												if (location.pathname !== ${JSON.stringify(session)} || location.search !== "") return false
												const link = document.querySelector('aside[aria-label="Session activity and settings"] a[href=' + JSON.stringify(${JSON.stringify(runPath)}) + ']')
												if (!(link instanceof HTMLAnchorElement)) return false
												link.click()
												return true
											})()`),
										"the direct Session URL links to its exact run",
									)
									await until(
										() =>
											evaluate<boolean>(`location.pathname === ${JSON.stringify(runPath)} &&
												document.querySelector('[aria-label="Automation result"]')?.textContent.includes("Completed") === true`),
										"the original outcome appears on the linked Run page",
									)
								},
							}
							await scheduledAutomationJourney({
								baseUrl: worker.baseUrl,
								environmentId,
								model: fakeOpenAI,
								workerLogs: logs,
								driver,
							})
						}),
					TEST_API_KEY,
				)
			} finally {
				await owner.close()
				await worker.stop()
				await fakeOpenAI.close()
				await fakeGitHub.close()
			}
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	},
)
