import {
	openApiEachPreviewGraph,
	openApiPreviewGraph,
} from "../../api/test/helpers/OpenApiPreviewGraph.ts"
import { readFile } from "node:fs/promises"
import { parseProjectDocument } from "@checkfu/authoring/document"
import { Checkfu, secret } from "@checkfu/sdk"
import {
	AgentResource,
	AutomationResource,
	AutomationRunQueued,
	AutomationRunResource,
	CreateAutomationBody,
	ListAgentsResponse,
} from "@checkfu/sdk/Api"
import { WorkflowHttpRefused } from "@checkfu/domain/Automation/WorkflowHttp.external"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import type { CallToolRequestParams } from "@modelcontextprotocol/client"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ProviderCredentialRegistry } from "../../api/src/Connection/ProviderCredentialRegistry.ts"
import { makeProviderCredentialTestStore } from "../../api/test/helpers/ProviderCredentialTestStore.ts"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import {
	alternateRuntime,
	incompatibleRuntime,
	remainingRuntimes,
	runtimeSelectionJourney,
} from "../../api/test/helpers/RuntimeSelectionJourney.ts"
import {
	JudgmentNetworkInTest,
	MCP_URL,
	TEST_API_KEY,
	WorkflowHttpInTest,
	makeRuntimeSelectionTestServer,
	makeTestServer,
} from "./helpers/McpHarness.ts"

const connected = async (fetch: typeof globalThis.fetch) => {
	const client = new Client(
		{ name: "independent-sdk-user", version: "1.0.0" },
		{ versionNegotiation: { mode: "auto" } },
	)
	await client.connect(
		new StreamableHTTPClientTransport(new URL(MCP_URL), {
			requestInit: { headers: { authorization: `Bearer ${TEST_API_KEY}` } },
			fetch,
		}),
	)
	return client
}

const callOk = async (client: Client, params: CallToolRequestParams) => {
	const result = await client.callTool(params)
	expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
	return result.structuredContent
}

it.live(
	"downloads the original Artifact version after its MCP read exceeds the tool limit",
	() =>
		Effect.gen(function* () {
			const { fetchWeb, apiFetch } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const baseUrl = "https://api.test"
				const headers = { authorization: `Bearer ${TEST_API_KEY}` }
				const owner = new Checkfu({ baseURL: baseUrl, apiKey: TEST_API_KEY, fetch: apiFetch })
				const client = await connected(fetchWeb)
				try {
					const path = "notes/reading queue #1.bin"
					const original = new Uint8Array(150_000).fill(0xff)
					const artifact = await owner.artifacts.create({
						name: "Reading notes",
						files: [
							{ path, content: Buffer.from(original).toString("base64"), encoding: "base64" },
						],
					})
					const newer = await owner.artifacts.versions.create(artifact.id, {
						version: 1,
						files: [{ path, content: "A newer reading list." }],
					})
					const getFile = (version: number) => ({
						name: "artifacts_getArtifactFile",
						arguments: { path: { artifact_id: artifact.id, version }, query: { file: path } },
					})
					expect(newer.version).toBe(2)
					expect(await callOk(client, getFile(2))).toMatchObject({
						path,
						encoding: "utf8",
						content: "A newer reading list.",
					})

					const versionPath = `/v1/artifacts/${artifact.id}/versions/1`
					const fileQuery = `file=${encodeURIComponent(path)}`
					const inline = await apiFetch(baseUrl + versionPath + "/file?" + fileQuery, { headers })
					expect(inline.status).toBe(200)
					const inlineBody = await inline.text()
					expect(inlineBody.length).toBeGreaterThan(200_000)
					expect(JSON.parse(inlineBody)).toMatchObject({
						path,
						encoding: "base64",
						size: original.byteLength,
					})

					const capped = await client.callTool(getFile(1))
					expect(capped.isError).toBe(true)
					const content = capped.content.find((item) => item.type === "text")?.text
					const error = JSON.parse(content ?? "{}") as {
						error?: { type?: string; message?: string }
					}
					expect(error.error?.type).toBe("invalid_request_error")
					const download = /authenticated GET (\/\S+)\.$/u.exec(error.error?.message ?? "")?.[1]
					expect(download).toBe(versionPath + "/content?" + fileQuery)
					if (download === undefined) {
						throw new Error("MCP did not provide a download path")
					}
					const raw = await apiFetch(baseUrl + download, { headers })
					expect(raw.status).toBe(200)
					expect(new Uint8Array(await raw.arrayBuffer())).toEqual(original)
				} finally {
					await client.close()
					await owner.close()
				}
			})
		}).pipe(Effect.scoped),
	{ timeout: 30_000, tags: ["acceptance"] },
)

it.live(
	"switches a saved Session over MCP while retaining its pins, transcript and file",
	() =>
		Effect.gen(function* () {
			const { fetchWeb, apiFetch } = yield* makeRuntimeSelectionTestServer
			yield* Effect.promise(async () => {
				const connection = {
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				}
				const owner = new Checkfu(connection)
				const client = await connected(fetchWeb)
				try {
					const journey = await runtimeSelectionJourney(owner, connection)
					const { tools } = await client.listTools()
					expect(tools.some(({ name }) => name === "sessions_selectRuntime")).toBe(true)
					const request = (body: { readonly harness: string; readonly model: string }) => ({
						name: "sessions_selectRuntime",
						arguments: { path: { session_id: journey.id }, body },
					})
					expect(await callOk(client, request(alternateRuntime))).toMatchObject(
						journey.switched(alternateRuntime, 1),
					)
					expect(await callOk(client, request(alternateRuntime))).toMatchObject(
						journey.switched(alternateRuntime, 1),
					)
					const refused = await client.callTool(request(incompatibleRuntime))
					expect(refused.isError).toBe(true)
					expect(JSON.stringify(refused.content)).toContain("does not support")
					await journey.persisted(alternateRuntime, 1)
					for (const [index, runtime] of remainingRuntimes.entries()) {
						expect(await callOk(client, request(runtime))).toMatchObject(
							journey.switched(runtime, index + 2),
						)
						await journey.persisted(runtime, index + 2)
					}
				} finally {
					await client.close()
					await owner.close()
				}
			})
		}).pipe(Effect.scoped),
	{ timeout: 30_000, tags: ["acceptance"] },
)

it.live(
	"moves a paused webhook over MCP while retaining its identity, subscriptions and secret revision",
	() =>
		Effect.gen(function* () {
			const { fetchWeb, apiFetch } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const owner = new Checkfu({
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				const client = await connected(fetchWeb)
				try {
					const webhook = await owner.webhooks.create({
						url: "https://hooks.example.com/reading",
						event_types: ["session.status_idled"],
					})
					await owner.webhooks.pause(webhook.id)
					const update = (url: string) => ({
						name: "webhooks_updateWebhook",
						arguments: { path: { webhook_id: webhook.id }, body: { url } },
					})
					expect(
						(await client.listTools()).tools.some(({ name }) => name === "webhooks_updateWebhook"),
					).toBe(true)
					const refused = await client.callTool(update("http://events.example.org/reading"))
					expect(refused.isError).toBe(true)
					expect(JSON.stringify(refused.content)).toContain("HTTPS")
					expect((await owner.webhooks.retrieve(webhook.id)).url).toBe(webhook.url)
					const moved = {
						id: webhook.id,
						url: "https://events.example.org/reading",
						status: "paused",
						event_types: webhook.event_types,
						secret_revision: webhook.secret_revision,
					}
					expect(await callOk(client, update(moved.url))).toMatchObject(moved)
					const saved = await owner.webhooks.retrieve(webhook.id)
					expect(saved).toMatchObject(moved)
					expect(saved).not.toHaveProperty("signing_secret")
				} finally {
					await client.close()
					await owner.close()
				}
			})
		}).pipe(Effect.scoped),
	{ timeout: 30_000, tags: ["acceptance"] },
)

it.live(
	"reads recorded usage over the MCP protocol without inventing a price for an unrecorded session",
	() =>
		Effect.gen(function* () {
			const { fetchWeb, apiFetch } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const owner = new Checkfu({
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				const client = await connected(fetchWeb)
				try {
					const agent = await owner.agents.create({ name: "Source reviewer", model: "gpt-6.2-sol" })
					const environment = await owner.environments.create({ name: "Workspace" })
					const session = await owner.sessions.create({
						agent: agent.id,
						environment_id: environment.id,
					})
					const summary = await callOk(client, {
						name: "sessions_getUsage",
						arguments: { path: { session_id: session.id } },
					})
					expect(summary).toMatchObject({
						type: "session_usage",
						scope: "recorded_requests",
						requests_started: 0,
						requests_settled: 0,
						known_cost_micro_usd: null,
						recorded_since: null,
					})
					expect(
						await callOk(client, {
							name: "sessions_listUsageRequests",
							arguments: { path: { session_id: session.id }, query: { limit: 1 } },
						}),
					).toEqual({ data: [], next_page: null })
					const refused = await client.callTool({
						name: "sessions_listUsageRequests",
						arguments: { path: { session_id: session.id }, query: { limit: 101 } },
					})
					expect(refused.isError).toBe(true)
					expect(await owner.sessions.usage.retrieve(session.id)).toEqual(summary)
				} finally {
					await client.close()
					await owner.close()
				}
			})
		}).pipe(Effect.scoped),
	{ tags: ["acceptance"] },
)

const exerciseRetry = async (fetch: typeof globalThis.fetch) => {
	let loseReply = false
	const interruptedFetch: typeof fetch = async (input, init) => {
		const request = new Request(input, init)
		const reply = await fetch(request)
		if (loseReply && request.headers.get("mcp-name") === "agents_createAgent") {
			loseReply = false
			await reply.body?.cancel()
			throw new TypeError("Connection lost after the server committed the agent")
		}
		return reply
	}
	const first = await connected(interruptedFetch)
	const retry = await connected(fetch)
	try {
		expect(first.getProtocolEra()).toBe("modern")
		const { tools } = await first.listTools()
		expect(tools.some((tool) => tool.name === "agents_createAgent")).toBe(true)
		const create = {
			name: "agents_createAgent",
			arguments: {
				body: { name: "Recover my uncertain create", model: "gpt-6.2-sol" },
				idempotency_key: "uncertain-create-from-independent-client",
			},
		}
		loseReply = true
		await expect(first.callTool(create)).rejects.toThrow(
			"Connection lost after the server committed",
		)
		const recovered = Schema.decodeUnknownSync(Schema.toCodecJson(AgentResource))(
			await callOk(retry, create),
		)
		const agents = Schema.decodeUnknownSync(Schema.toCodecJson(ListAgentsResponse))(
			await callOk(retry, { name: "agents_listAgents", arguments: {} }),
		)
		expect(agents.data.map((agent) => agent.id)).toEqual([recovered.id])
		expect(recovered.version).toBe(1)
		const conflict = await retry.callTool({
			...create,
			arguments: {
				...create.arguments,
				body: { ...create.arguments.body, name: "Different intent" },
			},
		})
		expect(conflict.isError).toBe(true)
		expect(conflict.content).toEqual([
			expect.objectContaining({
				type: "text",
				text: expect.stringContaining("idempotency_key_reused"),
			}),
		])
		const unchanged = Schema.decodeUnknownSync(Schema.toCodecJson(AgentResource))(
			await callOk(retry, {
				name: "agents_getAgent",
				arguments: { path: { agent_id: recovered.id } },
			}),
		)
		expect(unchanged.name).toBe("Recover my uncertain create")
		expect(unchanged.version).toBe(1)
	} finally {
		await first.close()
		await retry.close()
	}
}

const decodeAutomation = Schema.decodeUnknownSync(Schema.toCodecJson(AutomationResource))
const decodeAutomationRecipe = Schema.decodeUnknownSync(CreateAutomationBody)
const decodeQueuedRun = Schema.decodeUnknownSync(Schema.toCodecJson(AutomationRunQueued))
const decodeRun = Schema.decodeUnknownSync(Schema.toCodecJson(AutomationRunResource))
const decodeRuns = Schema.decodeUnknownSync(
	Schema.toCodecJson(Schema.Struct({ data: Schema.Array(AutomationRunResource) })),
)

describe("independent MCP SDK interoperability", () => {
	it.live(
		"creates every documented Automation recipe through MCP and reads it through the SDK",
		() =>
			Effect.gen(function* () {
				const { fetchWeb, apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(JudgmentNetworkInTest, async () => Response.error()),
				)
				yield* Effect.promise(async () => {
					const guide = await readFile(
						new URL("../../docs/guides/automation-workflow-recipes.mdx", import.meta.url),
						"utf8",
					)
					const recipes = [...guide.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)].map(
						([, yaml]) => yaml ?? "",
					)
					expect(recipes).toHaveLength(8)
					const sdk = new Checkfu({
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const client = await connected(fetchWeb)
					try {
						const [agent, reader, environment, memory, vault] = await Promise.all([
							sdk.agents.create({ name: "Curator", model: "gpt-6.2-sol" }),
							sdk.agents.create({ name: "Session source", model: "gpt-6.2-sol" }),
							sdk.environments.create({ name: "Recipe environment" }),
							sdk.memoryStores.create({ name: "Lessons" }),
							sdk.vaults.create({ display_name: "Recipe accounts" }),
						])
						const credential = await sdk.vaults.credentials.create(vault.id, {
							display_name: "Recipe tools",
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: ["https://tools.example.com/mcp"] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: secret("recipe-mcp-fixture"),
							},
						})
						const inputs = {
							agent_sessions_recipe: reader.id,
							agent_recipe: agent.id,
							env_recipe: environment.id,
							mst_recipe: memory.id,
							vlt_recipe: vault.id,
							vcrd_recipe: credential.id,
						}
						for (const [index, yaml] of recipes.entries()) {
							const source = Object.entries(inputs).reduce(
								(document, [placeholder, value]) => document.replaceAll(placeholder, value),
								yaml,
							)
							const body = decodeAutomationRecipe(parseProjectDocument(source, "mapping").body)
							const created = decodeAutomation(
								await callOk(client, {
									name: "automations_createAutomation",
									arguments: { idempotency_key: `documented-recipe-${index}`, body },
								}),
							)
							const path = { automation_id: created.id, revision: created.revision }
							const saved = await sdk.automations.retrieveVersion(created.id, created.revision)
							expect(saved, body.name).toMatchObject({
								name: body.name,
								start: body.start,
								environment_id: body.environment_id ?? null,
								schedule: body.schedule ?? null,
								...(body.polling === undefined ? {} : { polling: body.polling }),
								...(body.platform_triggers === undefined
									? {}
									: { platform_triggers: body.platform_triggers }),
							})
							expect(saved.nodes, body.name).toEqual(body.nodes)
							expect(
								await callOk(client, {
									name: "automations_getAutomationVersion",
									arguments: { path },
								}),
							).toEqual(saved)
						}
					} finally {
						await client.close()
						await sdk.close()
					}
				})
			}).pipe(Effect.scoped),
		{ timeout: 30_000, tags: ["acceptance"] },
	)

	it.live(
		"approves and calibrates a workflow through MCP and resumes its signal through the SDK",
		() =>
			Effect.gen(function* () {
				let decisions = 0
				const server = yield* makeTestServer.pipe(
					Effect.provideService(JudgmentNetworkInTest, async () => {
						decisions += 1
						return Response.json({
							answers: { answer: { type: "noul", noul: 0.93 } },
							usage: { input_tokens: 10 },
						})
					}),
				)
				yield* Effect.promise(async () => {
					const client = await connected(server.fetchWeb)
					const sdk = new Checkfu({
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: server.apiFetch,
					})
					try {
						const { tools } = await client.listTools()
						const names = tools.map(({ name }) => name)
						expect(names).toContain("automationRuns_resolveApproval")
						expect(names).not.toContain("automationRuns_signalToken")
						expect(names).not.toContain("automationRuns_resume")
						const agent = await sdk.agents.create({ name: "Reviewer", model: "gpt-6.2-sol" })
						const environment = await sdk.environments.create({ name: "Workflows" })
						const created = decodeAutomation(
							await callOk(client, {
								name: "automations_createAutomation",
								arguments: {
									idempotency_key: "workflow-operations",
									body: {
										name: "Review and release",
										agent: agent.id,
										environment_id: environment.id,
										initial_events: [
											{
												type: "user.message",
												content: [{ type: "text", text: "Review the item." }],
											},
										],
										start: "gate",
										nodes: {
											gate: {
												type: "decide",
												input: "{{trigger.body.item}}",
												question: { type: "yes_no", ask: "Keep this item?" },
												then: { yes: "review", no: null, unsure: null },
											},
											review: {
												type: "approve",
												message: "Approve release",
												then: { approved: "release", declined: null, timed_out: null },
											},
											release: {
												type: "wait",
												until: { signal: "ready", timeout: 60 },
												then: { out: "done", timed_out: null },
											},
											done: { type: "end", result: "Released {{trigger.body.item}}" },
										},
									},
								},
							}),
						)
						const input = { item: "report" }
						const run = decodeQueuedRun(
							await callOk(client, {
								name: "automations_runWithInput",
								arguments: {
									path: { automation_id: created.id },
									body: { input },
									idempotency_key: "workflow-operations-run",
								},
							}),
						)
						const path = { automation_run_id: run.id }
						const retrieve = () => sdk.automationRuns.retrieve(run.id)
						const waitForNode = (node: string) =>
							expect.poll(async () => (await retrieve()).wait?.node, { timeout: 12_000 }).toBe(node)
						await waitForNode("review")
						expect(await retrieve()).toMatchObject({
							status: "waiting",
							wait: { kind: "approval", node: "review" },
						})
						expect(
							await callOk(client, { name: "automationRuns_delivery", arguments: { path } }),
						).toEqual({ source: "manual", event: null, body: input })
						const approve = {
							name: "automationRuns_resolveApproval",
							arguments: { path, body: { node: "review", resolution: "approved" } },
						}
						expect(await callOk(client, approve)).toEqual({
							run_id: run.id,
							resolution: "approved",
						})
						await waitForNode("release")
						expect(await retrieve()).toMatchObject({
							status: "waiting",
							wait: { kind: "signal", node: "release" },
						})
						const staleApproval = await client.callTool(approve)
						expect(staleApproval.isError).toBe(true)
						expect(JSON.stringify(staleApproval.content)).toContain("no longer waiting")
						const resume = await sdk.automationRuns.signalToken(run.id)
						expect(resume.node).toBe("release")
						const resumeRun = () =>
							sdk.automationRuns.resume(run.id, {
								...resume,
								token: secret(resume.token),
							})
						expect(await resumeRun()).toEqual({ run_id: run.id, resolution: "received" })
						await expect.poll(retrieve, { timeout: 12_000 }).toMatchObject({
							status: "succeeded",
							result: "Released report",
						})
						await expect(resumeRun()).rejects.toMatchObject({ status: 409 })
						const persisted = await callOk(client, {
							name: "automationRuns_retrieve",
							arguments: { path },
						})
						expect(JSON.stringify(persisted).includes(resume.token)).toBe(false)

						expect(
							await callOk(client, {
								name: "automationRuns_labelDecision",
								arguments: {
									path: { ...path, node: "gate" },
									body: { expected_exit: "yes" },
								},
							}),
						).toEqual({ run_id: run.id, node: "gate", expected_exit: "yes" })
						const gate = { automation_id: created.id, node: "gate" }
						const calibration = await callOk(client, {
							name: "automations_calibration",
							arguments: { path: gate },
						})
						expect(calibration).toMatchObject({ samples: 1, ignored: 0 })
						expect(await sdk.automations.calibration(created.id, "gate")).toEqual(calibration)
						expect(decisions).toBe(1)
						expect(
							await callOk(client, {
								name: "automations_clearDecisionLabels",
								arguments: { path: gate },
							}),
						).toEqual({ cleared: true })
						expect(await sdk.automations.calibration(created.id, "gate")).toMatchObject({
							samples: 0,
							suggested_sure_at: null,
						})
					} finally {
						await sdk.close()
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		{ timeout: 30_000, tags: ["acceptance"] },
	)

	it.live("materializes networking for a minimal cloud environment", () =>
		Effect.gen(function* () {
			const server = yield* makeTestServer
			yield* Effect.promise(async () => {
				const client = await connected(server.fetchWeb)
				try {
					const environment = await callOk(client, {
						name: "environments_createEnvironment",
						arguments: { body: { name: "Cloud", config: { type: "cloud" } } },
					})
					expect(environment).toMatchObject({
						type: "environment",
						config: { type: "cloud", networking: { type: "unrestricted" } },
					})
				} finally {
					await client.close()
				}
			})
		}).pipe(Effect.scoped),
	)

	it.live(
		"creates an on-demand automation and replays one settled run through its generated tools",
		() =>
			Effect.gen(function* () {
				const server = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = await connected(server.fetchWeb)
					const inspector = new Checkfu({
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: server.apiFetch,
					})
					try {
						const { tools } = await client.listTools()
						expect(tools.map(({ name }) => name)).toEqual(
							expect.arrayContaining([
								"automations_createAutomation",
								"automations_getAutomation",
								"automations_runAutomation",
								"automationRuns_retrieve",
								"automationRuns_list",
								"automations_testAutomation",
								"automationRuns_rerun",
							]),
						)
						const preview = await callOk(client, {
							name: "automations_testAutomation",
							arguments: {
								body: {
									start: "agent",
									nodes: { agent: { type: "agent" } },
									text: "Review {{trigger.body.title}}.",
									trigger: { body: { title: "the sample" } },
								},
							},
						})
						expect(preview).toMatchObject({
							verdict: "agent",
							text: "Review the sample.",
							steps: [{ node: "agent", type: "agent" }],
						})
						expect((await inspector.sessions.list()).data).toEqual([])
						const agent = await inspector.agents.create({ name: "Reporter", model: "gpt-6.2-sol" })
						const environment = await inspector.environments.create({ name: "Reports" })
						const pin = { type: "agent", id: agent.id, version: 1 } as const
						const created = decodeAutomation(
							await callOk(client, {
								name: "automations_createAutomation",
								arguments: {
									body: {
										name: "On-demand report",
										agent: pin,
										environment_id: environment.id,
										initial_events: [
											{
												type: "user.message",
												content: [{ type: "text", text: "Write the report." }],
											},
										],
									},
									idempotency_key: "independent-automation-create",
								},
							}),
						)
						const path = { automation_id: created.id }
						const automation = await callOk(client, {
							name: "automations_getAutomation",
							arguments: { path },
						})
						expect(automation).toMatchObject({
							id: created.id,
							type: "automation",
							schedule: null,
							agent: { id: agent.id, version: 1 },
						})
						const version = await callOk(client, {
							name: "automations_getAutomationVersion",
							arguments: { path: { ...path, revision: 1 } },
						})
						expect(version).toMatchObject({
							automation_id: created.id,
							type: "automation_version",
							revision: 1,
							name: "On-demand report",
							start: "agent",
						})
						expect(await inspector.automations.retrieveVersion(created.id, 1)).toEqual(version)
						const refused = await client.callTool({
							name: "environments_archiveEnvironment",
							arguments: {
								path: { environment_id: environment.id },
								query: { version: environment.version },
							},
						})
						expect(refused.isError).toBe(true)
						const refusalText = refused.content.find((item) => item.type === "text")?.text
						expect(JSON.parse(refusalText ?? "{}")).toMatchObject({
							error: { code: "automation_dependency_in_use", automation_id: created.id },
						})

						const run = {
							name: "automations_runAutomation",
							arguments: { path, idempotency_key: "independent-automation-run" },
						}
						const queued = decodeQueuedRun(await callOk(client, run))
						expect(decodeQueuedRun(await callOk(client, run)).id).toBe(queued.id)
						const retrieve = async (id: string) =>
							decodeRun(
								await callOk(client, {
									name: "automationRuns_retrieve",
									arguments: { path: { automation_run_id: id } },
								}),
							)
						await expect
							.poll(async () => (await retrieve(queued.id)).status, {
								timeout: 12_000,
							})
							.toBe("started")
						const settled = await retrieve(queued.id)
						expect(settled).toMatchObject({
							id: queued.id,
							type: "automation_run",
							automation_id: created.id,
							automation_name: created.name,
							agent: { id: agent.id, version: 1 },
							trigger: { type: "manual" },
							session_id: queued.session_id,
							error: null,
						})
						const page = decodeRuns(
							await callOk(client, {
								name: "automationRuns_list",
								arguments: { query: { automation_id: created.id, trigger_type: "manual" } },
							}),
						)
						expect(page.data).toMatchObject([{ id: settled.id, automation_name: created.name }])
						if (settled.session_id === null) {
							throw new Error("The successful automation run did not return a Session")
						}
						const session = await inspector.sessions.retrieve(settled.session_id)
						expect(session).toMatchObject({
							id: settled.session_id,
							agent: { id: agent.id, version: 1 },
							environment_id: environment.id,
						})
						const rerun = {
							name: "automationRuns_rerun",
							arguments: {
								path: { automation_run_id: settled.id },
								idempotency_key: "independent-automation-replay",
							},
						}
						const replay = decodeQueuedRun(await callOk(client, rerun))
						expect(replay.id).not.toBe(settled.id)
						expect(await callOk(client, rerun)).toEqual(replay)
						const replayed = {
							status: "started",
							rerun_of: settled.id,
							session_id: replay.session_id,
							steps: [
								{
									node: "agent",
									agent: { id: agent.id, version: 1 },
									session_id: replay.session_id,
								},
							],
						}
						expect(replay.session_id).toEqual(expect.any(String))
						expect(replay.session_id).not.toBe(settled.session_id)
						await expect
							.poll(() => inspector.automationRuns.retrieve(replay.id), { timeout: 12_000 })
							.toMatchObject(replayed)
						expect(await retrieve(replay.id)).toMatchObject(replayed)
					} finally {
						await inspector.close()
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		{ timeout: 30_000, tags: ["acceptance"] },
	)

	it.live(
		"discovers the protocol and recovers an uncertain create without duplicating or changing it",
		() =>
			Effect.gen(function* () {
				const server = yield* makeTestServer
				yield* Effect.promise(() => exerciseRetry(server.fetchWeb))
			}).pipe(Effect.scoped),
		{ tags: ["acceptance"] },
	)
	it.live(
		"recovers the committed Agent when the MCP bridge loses the API reply",
		() =>
			Effect.gen(function* () {
				const server = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (model) => model === "reading-list-model"),
				)
				let lostReply = false
				const fetchApi: typeof globalThis.fetch = async (input, init) => {
					const request = new Request(input, init)
					const response = await server.apiFetch(request)
					if (
						!lostReply &&
						request.method === "POST" &&
						new URL(request.url).pathname === "/v1/agents"
					) {
						lostReply = true
						expect(response.ok).toBe(true)
						await response.body?.cancel()
						throw new TypeError("The API reply was lost after commit")
					}
					return response
				}
				const run = Effect.runPromiseWith(yield* Effect.context<never>())
				const fetchMcp: typeof globalThis.fetch = (input, init) =>
					run(server.fetch(new Request(input, init), { fetch: fetchApi }))
				yield* Effect.promise(async () => {
					const client = await connected(fetchMcp)
					const inspector = new Checkfu({
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: server.apiFetch,
					})
					try {
						const create = {
							name: "agents_createAgent",
							arguments: {
								body: {
									name: "Reading list reviewer",
									model: "reading-list-model",
									replies_only: true,
								},
								idempotency_key: "recover-the-reading-list",
							},
						}
						const response = await client.callTool(create)
						expect(lostReply).toBe(true)
						expect(response.isError).toBe(true)
						const beforeRetry = await inspector.agents.list()
						expect(beforeRetry.data).toMatchObject([
							{ name: "Reading list reviewer", version: 1, replies_only: true },
						])
						expect(JSON.stringify(response.content)).toContain(
							"Retry this tool with the same arguments and idempotency_key.",
						)
						expect(JSON.stringify(response.content)).not.toContain(create.arguments.idempotency_key)
						const recovered = await callOk(client, create)
						expect(recovered).toMatchObject({ id: beforeRetry.data[0]?.id, version: 1 })
						expect(await inspector.agents.list()).toEqual(beforeRetry)
					} finally {
						await inspector.close()
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		{ tags: ["acceptance"] },
	)
})

it.live(
	"previews the same selected Automation step through MCP and the SDK",
	() =>
		Effect.gen(function* () {
			const store = yield* Effect.acquireRelease(
				Effect.sync(makeProviderCredentialTestStore),
				(store) => Effect.sync(store.close),
			)
			const { fetchWeb, apiFetch } = yield* makeTestServer.pipe(
				Effect.provideService(ProviderCredentialRegistry, store.registry),
			)
			yield* Effect.promise(async () => {
				const owner = new Checkfu({
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				const client = await connected(fetchWeb)
				try {
					const body = {
						start: "screen",
						nodes: {
							screen: {
								type: "decide",
								input: "Is the report ready?",
								question: { type: "yes_no", ask: "Is it ready?" },
								then: { yes: "finish", no: null, unsure: null },
							},
							finish: {
								type: "transform",
								items: "{{trigger#/body/report.items}}",
								operation: {
									type: "map",
									fields: {
										"Report.Title": "{{trigger#/item/report.title}}",
										Screening: "{{nodes.screen.answer}}",
									},
								},
								then: { out: null, error: null },
							},
						},
						trigger: { body: { "report.items": [{ "report.title": "Quarterly review" }] } },
						step: { node: "finish", samples: { screen: { answer: "yes" } } },
					} as const
					const result = await owner.automations.test(body)
					expect(result).toMatchObject({
						verdict: "completed",
						steps: [
							{
								node: "finish",
								type: "transform",
								exit: "out",
								output: [{ "Report.Title": "Quarterly review", Screening: "yes" }],
							},
						],
					})
					expect(
						await callOk(client, {
							name: "automations_testAutomation",
							arguments: { body },
						}),
					).toEqual(result)

					const http = {
						start: "publish",
						nodes: {
							publish: {
								type: "each",
								items: "{{trigger.body.items}}",
								do: {
									type: "http",
									method: "POST",
									url: "https://example.com/reports/{{trigger.item.report.quarter}}",
									body: "{{trigger.item.report}}",
									headers: { "x-review": "{{trigger.item.reference}}" },
								},
								then: { out: null, error: null },
							},
						},
						trigger: {
							body: {
								items: [
									{ report: { quarter: 3 } },
									{ report: { quarter: 4 }, reference: "private-mcp-header" },
								],
							},
						},
						step: { node: "publish", item: 2 },
					} as const
					const httpPreview = await owner.automations.test(http)
					expect(httpPreview).toMatchObject({
						verdict: "waiting",
						http_request: {
							method: "POST",
							url: "https://example.com/reports/4",
							header_names: ["x-review"],
							body: '{"quarter":4}',
							item: { number: 2, count: 2 },
						},
					})
					expect(JSON.stringify(httpPreview)).not.toContain("private-mcp-header")
					expect(
						await callOk(client, {
							name: "automations_testAutomation",
							arguments: { body: http },
						}),
					).toEqual(httpPreview)

					const provider = await owner.providerCredentials.create({
						provider: "openrouter",
						display_name: "Review models",
						key: secret("preview-model-fixture"),
					})
					const model = {
						start: "summarize",
						nodes: {
							summarize: {
								type: "model",
								model: "openai/gpt-4o-mini",
								provider_credential_id: provider.id,
								prompt: "Summarize {{trigger.body.title}}.",
								then: { out: null, error: null },
							},
						},
						trigger: { body: { title: "quarterly results" } },
						step: { node: "summarize" },
					} as const
					const modelPreview = await owner.automations.test(model)
					expect(modelPreview).toMatchObject({
						verdict: "waiting",
						model_prompt: "Summarize quarterly results.",
						steps: [{ type: "model", exit: null }],
					})
					expect(
						await callOk(client, {
							name: "automations_testAutomation",
							arguments: { body: model },
						}),
					).toEqual(modelPreview)

					const url = "https://tools.example.com"
					const vault = await owner.vaults.create({ display_name: "Issue tracker" })
					const credential = await owner.vaults.credentials.create(vault.id, {
						auth: {
							type: "static_secret",
							token: secret("openapi-preview-fixture"),
							scope: { match: "prefix", targets: [url] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
					})
					const openApiPreview = {
						...openApiPreviewGraph(url, vault.id, credential.id),
						trigger: { body: { id: { number: 42 } } },
						step: { node: "update" },
					} as const
					const invalid = await owner.automations.test(openApiPreview)
					expect(invalid).toMatchObject({
						verdict: "failed",
						action: { node: "update", arguments: { path: { id: { number: 42 } } } },
						error: { type: "tool_arguments_invalid" },
					})
					expect(
						await callOk(client, {
							name: "automations_testAutomation",
							arguments: { body: openApiPreview },
						}),
					).toEqual(invalid)
					const batch = {
						...openApiEachPreviewGraph(url, vault.id, credential.id),
						trigger: { body: { items: [{ id: 41 }, { id: 42 }] } },
						step: { node: "update", item: 2 },
					} as const
					const batchPreview = await owner.automations.test(batch)
					expect(batchPreview).toMatchObject({
						verdict: "waiting",
						action: { arguments: { path: { id: 42 } }, item: { number: 2, count: 2 } },
						http_request: {
							url: `${url}/issues/42`,
							method: "POST",
							item: { number: 2, count: 2 },
						},
					})
					expect(
						await callOk(client, {
							name: "automations_testAutomation",
							arguments: { body: batch },
						}),
					).toEqual(batchPreview)
				} finally {
					await client.close()
					await owner.close()
				}
			})
		}).pipe(Effect.scoped),
	{ timeout: 30_000, tags: ["acceptance"] },
)

it.live(
	"shares a saved Automation draft, publication and restoration between MCP and the SDK",
	() =>
		Effect.gen(function* () {
			const { fetchWeb, apiFetch } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const owner = new Checkfu({
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				const client = await connected(fetchWeb)
				try {
					const original = {
						name: "Inventory updates",
						start: "done",
						nodes: { done: { type: "end" as const, result: "Original" } },
					}
					const automation = await owner.automations.create(original)
					const path = { automation_id: automation.id }
					const definition = {
						...original,
						nodes: { done: { type: "end", result: "Revised" } },
					}
					const saved = await callOk(client, {
						name: "automations_saveDraft",
						arguments: {
							path,
							body: { revision: 0, base_revision: automation.revision, definition },
						},
					})
					expect(await owner.automations.retrieveDraft(automation.id)).toEqual(saved)
					expect(await owner.automations.retrieve(automation.id)).toMatchObject(original)
					const receipt = await owner.automations.publishDraft(automation.id, { revision: 1 })
					expect(receipt.revision).toBe(automation.revision + 1)
					expect(await owner.automations.retrieve(automation.id)).toMatchObject(definition)
					expect(
						await callOk(client, {
							name: "automations_retrieveDraft",
							arguments: { path },
						}),
					).toMatchObject({ revision: receipt.draft_revision, draft: { status: "empty" } })
					const restored = await callOk(client, {
						name: "automations_restoreDraft",
						arguments: {
							path,
							body: {
								revision: receipt.draft_revision,
								base_revision: receipt.revision,
								source_revision: automation.revision,
							},
						},
					})
					expect(restored).toMatchObject({
						draft: {
							status: "saved",
							source_revision: automation.revision,
							definition: original,
						},
					})
					expect(await owner.automations.retrieveDraft(automation.id)).toEqual(restored)
					expect(await owner.automations.retrieve(automation.id)).toMatchObject(definition)
				} finally {
					await client.close()
					await owner.close()
				}
			})
		}).pipe(
			Effect.scoped,
			Effect.provideService(IsSupportedAgentModel, () => true),
		),
	{ timeout: 30_000, tags: ["acceptance"] },
)

it.live(
	"runs nested inline paths through MCP and reads the same branch trace through the SDK",
	() =>
		Effect.gen(function* () {
			const { fetchWeb, apiFetch } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const owner = new Checkfu({
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				const client = await connected(fetchWeb)
				try {
					const definition = {
						name: "Two model-free checks",
						start: "check",
						nodes: {
							check: {
								type: "parallel",
								branches: {
									inventory: { type: "inline", start: "locations" },
									shipping: { type: "inline", start: "region" },
								},
								then: { out: "report", error: null },
							},
							locations: {
								type: "parallel",
								branches: {
									warehouse: { type: "inline", start: "warehouse_stock" },
									store: { type: "inline", start: "store_stock" },
								},
								then: { out: "stock", error: null },
							},
							warehouse_stock: { type: "end", result: "Stock ready" },
							store_stock: { type: "end", result: "Store restocking" },
							stock: { type: "end", result: "{{nodes.locations.output.warehouse.result}}" },
							region: { type: "end", result: "Shipping ready" },
							report: { type: "end", result: "{{nodes.check.output.inventory.result}}" },
						},
					}
					const created = decodeAutomation(
						await callOk(client, {
							name: "automations_createAutomation",
							arguments: { body: definition, idempotency_key: "create-two-model-free-paths" },
						}),
					)
					expect(await owner.automations.retrieve(created.id)).toMatchObject(definition)
					const queued = decodeQueuedRun(
						await callOk(client, {
							name: "automations_runAutomation",
							arguments: {
								path: { automation_id: created.id },
								idempotency_key: "two-model-free-paths",
							},
						}),
					)
					const retrieve = () => owner.automationRuns.retrieve(queued.id)
					await expect.poll(retrieve, { timeout: 10_000 }).toMatchObject({
						status: "succeeded",
						result: "Stock ready",
						session_id: null,
					})
					const report = await retrieve()
					const branch_id = report.steps?.[0]?.branch_runs?.["inventory"]
					if (branch_id === undefined) {
						throw new Error("The workflow did not record the inventory path.")
					}
					const fromMcp = decodeRun(
						await callOk(client, {
							name: "automationRuns_retrieve",
							arguments: { path: { automation_run_id: queued.id }, query: { branch_id } },
						}),
					)
					expect(fromMcp).toMatchObject({
						branch_steps: { branch_id, steps: [{ node: "locations" }, { node: "stock" }] },
					})
					const fromSdk = decodeRun(await owner.automationRuns.retrieve(queued.id, { branch_id }))
					expect(fromSdk).toEqual(fromMcp)
					const warehouseId = fromSdk.branch_steps?.steps[0]?.branch_runs?.["warehouse"]
					if (warehouseId === undefined) {
						throw new Error("The workflow did not record the warehouse path.")
					}
					expect(
						await owner.automationRuns.retrieve(queued.id, { branch_id: warehouseId }),
					).toMatchObject({
						branch_steps: { branch_id: warehouseId, steps: [{ node: "warehouse_stock" }] },
					})
					const replayKey = "rerun-two-model-free-paths"
					const replay = decodeQueuedRun(
						await callOk(client, {
							name: "automationRuns_rerun",
							arguments: { path: { automation_run_id: queued.id }, idempotency_key: replayKey },
						}),
					)
					expect(
						await owner.automationRuns.rerun(queued.id, undefined, { idempotencyKey: replayKey }),
					).toEqual(replay)
					await expect
						.poll(() => owner.automationRuns.retrieve(replay.id), { timeout: 10_000 })
						.toMatchObject({
							status: "succeeded",
							rerun_of: queued.id,
							result: "Stock ready",
							session_id: null,
							steps: [{ node: "check" }, { node: "report" }],
						})
				} finally {
					await client.close()
					await owner.close()
				}
			})
		}).pipe(Effect.scoped),
	{ timeout: 30_000, tags: ["acceptance"] },
)

it.live(
	"recovers a failed inline step through MCP and keeps the same recovery receipt in the SDK",
	() => {
		let calls = 0
		return Effect.gen(function* () {
			const { fetchWeb, apiFetch } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const owner = new Checkfu({
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				const client = await connected(fetchWeb)
				try {
					const automation = await owner.automations.create({
						name: "Verify a shipment",
						start: "checks",
						nodes: {
							checks: {
								type: "parallel",
								branches: {
									shipment: { type: "inline", start: "check_status" },
									stock: { type: "inline", start: "in_stock" },
								},
								then: { out: "done", error: null },
							},
							check_status: {
								type: "http",
								method: "GET",
								url: "https://shipping.example.com/status",
								then: { out: "shipped", error: null },
							},
							shipped: { type: "end", result: "{{nodes.check_status.output.body}}" },
							in_stock: { type: "end", result: "Ready" },
							done: { type: "end", result: "{{nodes.checks.output.shipment.result}}" },
						},
					})
					const original = await owner.automations.run(automation.id)
					const branch = { node: "check_status", position: 1 }
					await expect
						.poll(() => owner.automationRuns.retrieve(original.id), { timeout: 10_000 })
						.toMatchObject({
							status: "failed",
							recoverable_step: { node: "checks", position: 1, branch },
						})
					const resume = {
						name: "automationRuns_recover",
						arguments: {
							path: { automation_run_id: original.id },
							idempotency_key: "resume-shipment",
						},
					}
					const queued = decodeQueuedRun(await callOk(client, resume))
					expect(decodeQueuedRun(await callOk(client, resume)).id).toBe(queued.id)
					const read = () => owner.automationRuns.retrieve(queued.id)
					await expect.poll(read, { timeout: 10_000 }).toMatchObject({
						status: "succeeded",
						result: "Shipped",
						recovered_from: { run_id: original.id, branch },
						steps: [{ node: "checks", reused_branches: ["stock"] }, { node: "done" }],
					})
					const fromMcp = decodeRun(
						await callOk(client, {
							name: "automationRuns_retrieve",
							arguments: { path: { automation_run_id: queued.id } },
						}),
					)
					expect(decodeRun(await read())).toEqual(fromMcp)
					expect(calls).toBe(2)
				} finally {
					await client.close()
					await owner.close()
				}
			})
		}).pipe(
			Effect.scoped,
			Effect.provideService(WorkflowHttpInTest, {
				send: () =>
					Effect.suspend(() => {
						calls += 1
						return calls === 1
							? Effect.fail(
									WorkflowHttpRefused.make({
										error_type: "http_status_refused",
										message: "Shipment status is not available.",
										unrecoverable: false,
									}),
								)
							: Effect.succeed({ output: { status: 200, body: "Shipped" } })
					}),
			}),
		)
	},
	{ timeout: 30_000, tags: ["acceptance"] },
)
