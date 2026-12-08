import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { Redacted } from "effect"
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
						key: Redacted.make("fixture-model-key"),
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
					key: Redacted.make("draft-check-fixture"),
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
