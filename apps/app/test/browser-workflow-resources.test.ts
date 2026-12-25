import assert from "node:assert/strict"
import { Checkfu, secret } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"selects saved resources and adds a model step from the workflow editor",
	{ timeout: 240_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
			signal,
			oauthProviderUrl: "http://127.0.0.1:1",
			waitForApply: true,
			fixture: {
				config: "apps/api/test/workerd/WorkflowModelFixture.stack.ts",
				stack: "WorkflowModelFixture",
				worker: "ApiWorker",
			},
		})
		const sdk = new Checkfu({
			baseURL: worker.baseUrl,
			apiKey: TEST_API_KEY,
			dangerouslyAllowBrowser: true,
		})
		try {
			const [automation, store, otherStore, artifact, agent, environment, file, provider] =
				await Promise.all([
					sdk.automations.create({
						name: "Workspace workflow",
						start: "done",
						nodes: { done: { type: "end" } },
					}),
					sdk.memoryStores.create({ name: "Current notes" }),
					sdk.memoryStores.create({ name: "Previous notes" }),
					sdk.artifacts.create({
						name: "Reports",
						files: [{ path: "notes.md", content: "Initial" }],
					}),
					sdk.agents.create({ name: "Support", model: "gpt-4o-mini" }),
					sdk.environments.create({ name: "Support workspace" }),
					sdk.files.upload({
						filename: "Handoff notes.txt",
						body: new TextEncoder().encode("Bring this to the next shift."),
					}),
					sdk.providerCredentials.create({
						provider: "openrouter",
						display_name: "Workflow model key",
						key: secret("fixture-model-key"),
					}),
				])
			const session = await sdk.sessions.create({
				agent: agent.id,
				environment_id: environment.id,
				title: "Support handoff",
			})
			await sdk.memoryStores.archive(otherStore.id)
			const run = await sdk.automations.run(automation.id)
			await expect
				.poll(() => sdk.automationRuns.retrieve(run.id), { timeout: 20_000 })
				.toMatchObject({ status: "succeeded" })
			await expect
				.poll(() => sdk.automations.retrieve(automation.id), { timeout: 20_000 })
				.toMatchObject({ workflow_usage: { metered_runs: 1, steps: 1, tool_calls: 0 } })
			const proxy: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(worker.baseUrl + pathname + search, request))
			}
			await withDashboard(
				proxy,
				(dashboard) =>
					withChrome(chrome, async (browser) => {
						const { send, evaluate } = browser
						const { click, choose, fill } = connectionControls(browser)
						await send("Emulation.setDeviceMetricsOverride", {
							width: 390,
							height: 844,
							deviceScaleFactor: 1,
							mobile: false,
						})
						await send("Page.navigate", { url: `${dashboard}/automations/${automation.id}` })
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						await until(
							() =>
								evaluate<boolean>(
									'document.body.textContent.includes("Metered runs 1 · Steps 1 · Tool calls 0")',
								),
							"the model-free workflow usage summary",
						)
						await click("Edit workflow")
						await click("Named connections", "summary")
						await fill("#workflow-connection-name", "tracker")
						await fill("#workflow-connection-url", "https://tools.example.com/mcp")
						await click("Add connection")
						await click("Add step", "summary")

						const pick = async (kind: string, result: string, search?: string) => {
							await click(`Choose ${kind}`)
							if (search !== undefined) {
								const field = `[aria-label="Choose ${kind}"] input[type="search"]`
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.matches(${JSON.stringify(field)}) === true`,
										),
									`focus goes to ${kind} search`,
								)
								await fill(field, search)
								await click("Search")
							}
							await click(result)
							await until(
								() =>
									evaluate<boolean>(
										`document.activeElement?.textContent.trim() === ${JSON.stringify(`Choose ${kind}`)}`,
									),
								`focus returns to Choose ${kind}`,
							)
						}
						const add = async (
							kind: string,
							id: string,
							fields: Record<string, string>,
							selectResource?: () => Promise<void>,
							selections: Record<string, string> = {},
						) => {
							await choose("workflow-step-kind", kind)
							await choose("workflow-step-position", "entry")
							await selectResource?.()
							for (const [name, value] of Object.entries(fields)) {
								await fill(`#workflow-${kind}-add-${name}`, value)
							}
							for (const [name, value] of Object.entries(selections)) {
								await choose(`workflow-${kind}-add-${name}`, value)
							}
							await click("Insert step")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('[aria-label="Workflow map"] button[title="${id}"]')?.getAttribute('aria-pressed') === "true"`,
									),
								id,
							)
						}
						await add("message", "message_1", { text: "Review the notes." }, () =>
							pick("Session", "Support handoff", "Support handoff"),
						)
						await add("sessions", "sessions_1", {}, () => pick("Agent", "Support v1", "support"))
						await add("artifact_save", "artifact_1", {
							artifact_id: artifact.id,
							expected_version: "1",
							files: '[{"path":"notes.md","content":"Updated"}]',
						})
						await add("artifact_read", "artifact_2", { path: "notes.md" }, () =>
							pick("Artifact", "Reports v1", "reports"),
						)
						await add("file_read", "file_1", {}, () => pick("File", "Handoff notes.txt", "handoff"))
						await add("file_read", "file_2", { file_id: "{{trigger.body.file_id}}" })
						await add("file_write", "file_3", { name: "notes.txt", content: "New notes" })
						await add("memory_delete", "memory_1", {
							memory_store_id: store.id,
							path: "/old.md",
							expected_content_sha256: "0".repeat(64),
						})
						await add("memory_write", "memory_2", {
							memory_store_id: store.id,
							path: "/notes.md",
							content: "New notes",
						})
						await add("memory_read", "memory_3", { path: "/notes.md" }, () =>
							pick("Memory store", "Previous notes · Archived"),
						)
						await until(
							() =>
								evaluate<boolean>(
									`document.querySelector('#workflow-memory_3-memory_store_id')?.value === ${JSON.stringify(otherStore.id)}`,
								),
							"selected store in the existing step",
						)
						await pick("Memory store", "Current notes")
						await choose("workflow-memory_3-missing", "memory_2")
						const outputSchema = {
							type: "object",
							properties: { summary: { type: "string" } },
							required: ["summary"],
							additionalProperties: false,
						}
						await add(
							"model",
							"model_1",
							{
								model: "openai/gpt-4o-mini",
								prompt: "Summarize the notes.",
								schema: JSON.stringify(outputSchema),
							},
							undefined,
							{ credential: provider.id },
						)
						await expect(sdk.automations.retrieve(automation.id)).resolves.toMatchObject({
							revision: automation.revision,
							start: "done",
						})
						await click("Save workflow")
						await expect
							.poll(() => sdk.automations.retrieve(automation.id), { timeout: 20_000 })
							.toMatchObject({
								revision: automation.revision + 1,
								connections: { tracker: "https://tools.example.com/mcp" },
								start: "model_1",
								nodes: {
									model_1: {
										type: "model",
										model: "openai/gpt-4o-mini",
										provider_credential_id: provider.id,
										prompt: "Summarize the notes.",
										output_schema: outputSchema,
										then: { out: "memory_3", error: null },
									},
									memory_3: {
										type: "memory",
										action: "read",
										memory_store_id: store.id,
										then: { missing: "memory_2", error: null },
									},
									memory_2: { type: "memory", action: "write", precondition: { type: "absent" } },
									memory_1: { type: "memory", action: "delete" },
									file_3: { type: "file", action: "write", mime_type: "text/plain" },
									file_2: { type: "file", action: "read", file_id: "{{trigger.body.file_id}}" },
									file_1: { type: "file", action: "read", file_id: file.id },
									artifact_2: { type: "artifact", action: "read", artifact_id: artifact.id },
									artifact_1: { type: "artifact", action: "save", expected_version: 1 },
									sessions_1: { type: "sessions", agent_id: agent.id, limit: 10 },
									message_1: { type: "message", session_id: session.id, text: "Review the notes." },
								},
							})
					}),
				TEST_API_KEY,
			)
		} finally {
			await sdk.close()
			await worker.stop()
		}
	},
)

it.skipIf(!required && !chrome)(
	"lets a workflow author choose an Artifact for Agent criteria",
	{ timeout: 300_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
			signal,
			oauthProviderUrl: "http://127.0.0.1:1",
			waitForApply: true,
			fixture: {
				config: "apps/api/test/workerd/WorkflowModelFixture.stack.ts",
				stack: "WorkflowModelFixture",
				worker: "ApiWorker",
			},
		})
		const sdk = new Checkfu({
			baseURL: worker.baseUrl,
			apiKey: TEST_API_KEY,
			dangerouslyAllowBrowser: true,
		})
		try {
			const [artifact, agent, environment, credential] = await Promise.all([
				sdk.artifacts.create({ name: "Report", files: [{ path: "draft.md", content: "Draft" }] }),
				sdk.agents.create({ name: "Support editor", model: "gpt-4o-mini" }),
				sdk.environments.create({ name: "Review environment" }),
				sdk.providerCredentials.create({
					provider: "typesafe",
					display_name: "Draft check",
					key: secret("draft-check-fixture"),
				}),
			])
			const automation = await sdk.automations.create({
				name: "Review the report draft",
				start: "draft",
				nodes: {
					draft: {
						type: "agent",
						agent: { type: "agent", id: agent.id, version: agent.version },
						environment_id: environment.id,
						prompt: "Prepare the report.",
						criteria: {
							checks: [{ name: "ready", ask: "Is it clear?" }],
							provider_credential_id: credential.id,
						},
						then: { done: "done", needs_action: null, error: null, not_met: null },
					},
					done: { type: "end" },
				},
			})
			const proxy: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(worker.baseUrl + pathname + search, request))
			}
			await withDashboard(
				proxy,
				(dashboard) =>
					withChrome(chrome, async (browser) => {
						const { click, fill, text } = connectionControls(browser)
						await browser.send("Page.navigate", {
							url: `${dashboard}/automations/${automation.id}?map=1`,
						})
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						await click("Edit workflow")
						await click("Criteria use the Agent reply", "summary")
						await fill("#workflow-draft-criteria-artifact_id", artifact.id)
						await fill("#workflow-draft-criteria-path", "/draft.md")
						await text("Use a path relative to the Artifact root.")
						await fill("#workflow-draft-criteria-path", "draft.md")
						await fill(
							"#workflow-draft-criteria-revision_prompt",
							"Update draft.md in the report Artifact.",
						)
						await click("Use Artifact for criteria")
						await text("Criteria use an Artifact")
						await click("Save workflow")
						await expect
							.poll(() => sdk.automations.retrieve(automation.id), { timeout: 20_000 })
							.toMatchObject({
								nodes: {
									draft: {
										criteria: {
											source: {
												type: "artifact",
												artifact_id: artifact.id,
												path: "draft.md",
												revision_prompt: "Update draft.md in the report Artifact.",
											},
										},
									},
								},
							})
					}),
				TEST_API_KEY,
			)
		} finally {
			await sdk.close()
			await worker.stop()
		}
	},
)

it.skipIf(!required && !chrome)(
	"maps a pinned output and each item to real File writes without creating Files in Preview",
	{ timeout: 300_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
			signal,
			waitForApply: true,
			fixture: {
				config: "apps/api/test/workerd/AutomationWorkflowFixture.stack.ts",
				stack: "AutomationWorkflowFixture",
				worker: "ApiWorker",
			},
		})
		const sdk = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		try {
			const automation = await sdk.automations.create({
				name: "Write report and attachments",
				start: "source",
				nodes: {
					source: {
						type: "code",
						script: "return trigger.body.report",
						then: { out: "done", error: null },
					},
					done: { type: "end", result: "Files saved" },
				},
			})
			const sample = await sdk.automations.runWithInput(automation.id, {
				input: {
					report: { "document.name": "sample.txt", "text/line": "Sample report", counts: 7 },
					attachments: [{ "file/name": "sample-attachment.txt", "line.text": "Sample attachment" }],
				},
			})
			await expect
				.poll(() => sdk.automationRuns.retrieve(sample.id), { timeout: 30_000 })
				.toMatchObject({ status: "succeeded" })
			await sdk.automations.updateSample(automation.id, { revision: 0, run_id: sample.id })
			const proxy: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(worker.baseUrl + pathname + search, request))
			}
			await withDashboard(
				proxy,
				(origin) =>
					withChrome(chrome, async (browser) => {
						const { click, choose, fill, text } = connectionControls(browser)
						const selected = (id: string) =>
							until(
								() =>
									browser.evaluate<boolean>(
										`document.querySelector('[aria-label="Workflow map"] button[title="${id}"]')?.getAttribute('aria-pressed') === "true"`,
									),
								`select the ${id} step in the Workflow map`,
							)
						await browser.send("Page.navigate", {
							url: `${origin}/automations/${automation.id}?map=1`,
						})
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						await click("Edit workflow")
						await click("Load pinned input")
						await until(
							() =>
								browser.evaluate<boolean>(`(() => {
								const card = document.querySelector('[aria-label="Workflow map"] button[title="source"]');
								if (!card) return false;
								card.click(); return true;
							})()`),
							"select the captured source step",
						)
						await click("Add step", "summary")
						await choose("workflow-step-kind", "file_write")
						await choose("workflow-step-position", "route:source:out")
						await choose("workflow-run-step-sample", "1")
						await choose(
							"workflow-file_write-add-name-sample",
							"nodes#/source/output/document.name",
						)
						await choose(
							"workflow-file_write-add-content-sample",
							"nodes#/source/output/text~1line",
						)
						expect(
							await browser.evaluate<boolean>(
								`document.querySelector('#workflow-file_write-add-content-sample option[value="nodes.source.output.counts"]') === null`,
							),
						).toBe(true)
						await click("Insert step")
						await selected("file_1")
						await click("Preview selected step")
						await text("Would access a Checkfu resource")
						await fill(
							"#workflow-step-samples",
							JSON.stringify({
								source: { output: { "document.name": "../sample.txt", "text/line": "Sample" } },
							}),
						)
						await click("Preview selected step")
						await text("Use a valid File name and content type.")
						expect((await sdk.files.list()).data).toEqual([])
						await until(
							() =>
								browser.evaluate<boolean>(`(() => {
							const details = document.querySelector('#workflow-add-step');
							if (!details) return false;
							if (!details.open) details.querySelector('summary')?.click();
							return details.open;
						})()`),
							"open Add step for the per-item File write",
						)
						await choose("workflow-step-kind", "each")
						await choose("workflow-step-position", "route:file_1:out")
						await choose("workflow-each-add-list-sample", "trigger.body.attachments")
						await choose("workflow-each-add-action", "file_write")
						await choose("workflow-each-add-resource-name-sample", "trigger#/item/file~1name")
						await choose("workflow-each-add-resource-content-sample", "trigger#/item/line.text")
						await click("Insert step")
						await selected("each_1")
						await click("Preview selected step")
						await text("Would run an action for each item")
						expect((await sdk.files.list()).data).toEqual([])
						await click("Save workflow")
						await expect
							.poll(() => sdk.automations.retrieve(automation.id))
							.toMatchObject({
								nodes: {
									file_1: {
										name: "{{nodes#/source/output/document.name}}",
										content: "{{nodes#/source/output/text~1line}}",
									},
									each_1: {
										do: {
											name: "{{trigger#/item/file~1name}}",
											content: "{{trigger#/item/line.text}}",
										},
									},
								},
							})
					}),
				TEST_API_KEY,
			)
			const files = {
				"summary.txt": "Live report",
				"east.txt": "East totals",
				"west.txt": "West totals",
			}
			const run = await sdk.automations.runWithInput(automation.id, {
				input: {
					report: { "document.name": "summary.txt", "text/line": files["summary.txt"] },
					attachments: [
						{ "file/name": "east.txt", "line.text": files["east.txt"] },
						{ "file/name": "west.txt", "line.text": files["west.txt"] },
					],
				},
			})
			await expect
				.poll(() => sdk.automationRuns.retrieve(run.id), { timeout: 30_000 })
				.toMatchObject({
					status: "succeeded",
					session_id: null,
					result: "Files saved",
				})
			await expect.poll(async () => (await sdk.files.list()).data).toHaveLength(3)
			for (const [filename, content] of Object.entries(files)) {
				const listed = await sdk.files.list({ filename })
				expect(listed.data).toHaveLength(1)
				const saved = listed.data[0]
				assert.ok(saved)
				expect(await (await sdk.files.content(saved.id)).text()).toBe(content)
			}
		} finally {
			await sdk.close()
			await worker.stop()
		}
	},
)

it.skipIf(!required && !chrome)(
	"maps sample text into an Artifact file and leaves the version intact in Preview",
	{ timeout: 240_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
			signal,
			waitForApply: true,
			fixture: {
				config: "apps/api/test/workerd/AutomationWorkflowFixture.stack.ts",
				stack: "AutomationWorkflowFixture",
				worker: "ApiWorker",
			},
		})
		const sdk = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		try {
			const [automation, artifact] = await Promise.all([
				sdk.automations.create({
					name: "Save an Artifact report",
					start: "done",
					nodes: { done: { type: "end", result: "Saved the report" } },
				}),
				sdk.artifacts.create({ name: "Reports", files: [{ path: "old.md", content: "Old" }] }),
			])
			const sample = { "file.name": "sample.md", "file/body": "Sample report", count: 1 }
			const proxy: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(worker.baseUrl + pathname + search, request))
			}
			await withDashboard(
				proxy,
				(dashboard) =>
					withChrome(chrome, async (browser) => {
						const { click, choose, fill } = connectionControls(browser)
						await browser.send("Page.navigate", {
							url: `${dashboard}/automations/${automation.id}`,
						})
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						await click("Edit workflow")
						await fill("#workflow-sample", JSON.stringify(sample))
						await click("Add step", "summary")
						await choose("workflow-step-kind", "artifact_save")
						await choose("workflow-step-position", "entry")
						await fill("#workflow-artifact_save-add-artifact_id", artifact.id)
						await choose("workflow-artifact_save-add-expected_version-sample", "trigger.body.count")
						await click("Add Artifact file")
						await choose(
							"workflow-artifact_save-add-files-1-path-sample",
							"trigger#/body/file.name",
						)
						await choose(
							"workflow-artifact_save-add-files-1-content-sample",
							"trigger#/body/file~1body",
						)
						await click("Insert step")
						await click("Preview selected step")
						await until(
							() =>
								browser.evaluate<boolean>(
									`document.querySelector('[aria-label="Preview result"] h3')?.textContent?.trim().startsWith('Would ') === true`,
								),
							"the successful Artifact Preview",
						)
						expect((await sdk.artifacts.retrieve(artifact.id)).version).toBe(1)
						await click("Save workflow")
						await expect
							.poll(() => sdk.automations.retrieve(automation.id))
							.toMatchObject({
								nodes: {
									artifact_1: {
										expected_version: "{{trigger.body.count}}",
										files: [
											{
												path: "{{trigger#/body/file.name}}",
												content: "{{trigger#/body/file~1body}}",
											},
										],
									},
								},
							})
					}),
				TEST_API_KEY,
			)
			const run = await sdk.automations.runWithInput(automation.id, {
				input: { "file.name": "daily.md", "file/body": "Fresh report", count: 1 },
			})
			await expect
				.poll(() => sdk.automationRuns.retrieve(run.id), { timeout: 30_000 })
				.toMatchObject({ status: "succeeded", session_id: null, result: "Saved the report" })
			const saved = await sdk.artifacts.versions.content(artifact.id, 2, { file: "daily.md" })
			expect(await saved.text()).toBe("Fresh report")
			const stale = await sdk.automations.runWithInput(automation.id, {
				input: { "file.name": "stale.md", "file/body": "Stale report", count: 1 },
			})
			await expect
				.poll(() => sdk.automationRuns.retrieve(stale.id), { timeout: 30_000 })
				.toMatchObject({ status: "skipped", steps: [{ node: "artifact_1", exit: "conflict" }] })
			expect(await sdk.artifacts.retrieve(artifact.id)).toMatchObject({
				version: 2,
				files: [{ path: "daily.md" }],
			})
		} finally {
			await sdk.close()
			await worker.stop()
		}
	},
)
