import { execFile, spawn } from "node:child_process"
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import type { CallToolRequestParams } from "@modelcontextprotocol/client"
import type {
	ApplicationToolPause,
	ListSessionEventsResponse,
	ResumeToolCallsResult,
} from "@checkfu/sdk"
import type { AutomationRunOutcome } from "@checkfu/sdk/AutomationRuns"
import type { FetchResult } from "@checkfu/sdk/fetch"
import type { ModelRequestUsage } from "@checkfu/sdk/ModelUsageLedger"
import type {
	AutomationRunQueued,
	AutomationRunResource,
	CreateAgentBody,
	CreateAutomationBody,
	CreateSessionBody,
	InboundBinding,
	InboundBindingInput,
	InboundBindingPage,
	ListAutomationRunsResponse,
	ListFilesResponse,
	ListSessionsResponse,
	RunnerKeyCreated,
	SendSessionEventsBody,
	SendSessionEventsResponse,
	SessionWorkspaceFileWritten,
	SessionWorkspaceSearch,
	TestAutomationBody,
} from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"
import { stringify } from "yaml"
import { expect } from "vitest"
import { GENERATED_TOOLS } from "../../../mcp/src/generated/Tools.ts"
import { stageVerificationPackages } from "../../../../tools/release/Build.ts"
import { cliProcessEnv } from "../../../cli/test/helpers/ProcessEnv.ts"
import type { CodingDriver } from "./CodingJourney.ts"
import type { SavedOutputs } from "./PiSessionStack.ts"
import { automationBody, automationContextEdit } from "./ScheduledAutomationJourney.ts"
import type { ScheduleDriver } from "./ScheduledAutomationJourney.ts"
import { AUTH_HEADERS, TEST_API_KEY } from "./WorkerdStack.ts"

const execute = promisify(execFile)
const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))
const decodeBytes = Schema.decodeUnknownSync(Schema.Struct({ bytes: Schema.String }))
interface SessionSearchQuery {
	readonly agent_id: string
	readonly title?: string
	readonly requires_action?: boolean
	readonly limit: number
	readonly page?: string
}
type SessionPage = typeof ListSessionsResponse.Encoded
export interface FileNameQuery {
	readonly filename: string
	readonly limit: number
	readonly order: "asc" | "desc"
	readonly page?: string
}
type FilePage = typeof ListFilesResponse.Encoded
type SkillInspection = FetchResult<"artifacts.inspectSkill">

type UsageRequestPage = { readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded> }

export const installCodingClients = async () => {
	const root = await mkdtemp(join(tmpdir(), "coding-clients-"))
	try {
		const { candidate, paths } = await stageVerificationPackages(join(root, "distribution"))
		const consumer = join(root, "consumer")
		const config = join(root, "config")
		await mkdir(consumer)
		await mkdir(config)
		await writeFile(join(consumer, "package.json"), '{"name":"coding-consumer","private":true}')
		await execute(
			"npm",
			["install", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund", ...paths],
			{ cwd: consumer, timeout: 60_000, killSignal: "SIGKILL" },
		)
		expect((await lstat(join(consumer, "node_modules", "@checkfu", "sdk"))).isSymbolicLink()).toBe(
			false,
		)
		const bridge = join(consumer, "CodingSdk.mjs")
		await copyFile(
			new URL("../../../../tools/release/fixtures/CodingSdk.mjs", import.meta.url),
			bridge,
		)
		await copyFile(
			new URL("../../../../tools/release/fixtures/ApplicationToolConsumer.mjs", import.meta.url),
			join(consumer, "ApplicationToolConsumer.mjs"),
		)
		const binary = join(consumer, "node_modules", "checkfu", "bin", "checkfu.mjs")
		return {
			root,
			startCli: (
				args: ReadonlyArray<string>,
				env: Readonly<Record<string, string>>,
				options: { readonly cwd?: string; readonly signal?: AbortSignal } = {},
			) =>
				spawn(process.execPath, [binary, ...args], {
					cwd: options.cwd ?? consumer,
					signal: options.signal,
					env: cliProcessEnv({ CHECKFU_CONFIG_DIR: config, ...env }),
					stdio: ["ignore", "pipe", "pipe"],
				}),
			evidence: JSON.parse(await readFile(candidate.recordPath, "utf8")) as unknown,
			candidateIntegrity: candidate.integrity,
			close: () => rm(root, { recursive: true, force: true }),
			connect: async (
				baseUrl: string,
				agent: string,
				environment_id: string,
				signal?: AbortSignal,
				bindings: Pick<typeof CreateSessionBody.Encoded, "mcp_server_credentials"> = {},
			) => {
				await writeFile(
					join(config, "config.json"),
					JSON.stringify({ url: baseUrl, api_key: TEST_API_KEY }),
					{ mode: 0o600 },
				)
				const runCli = async (
					args: ReadonlyArray<string>,
					body?: unknown,
					options: { readonly yaml?: boolean; readonly cwd?: string } = {},
				): Promise<string> => {
					const child = execute(process.execPath, [binary, "--format", "json", ...args], {
						cwd: options.cwd ?? consumer,
						env: cliProcessEnv({ CHECKFU_CONFIG_DIR: config }),
						timeout: 30_000,
						signal,
					})
					child.child.stdin?.end(
						body === undefined ? "" : options.yaml ? stringify(body) : JSON.stringify(body),
					)
					return (await child).stdout
				}
				const cli = async <T>(
					args: Parameters<typeof runCli>[0],
					body?: unknown,
					options?: Parameters<typeof runCli>[2],
				): Promise<T> => JSON.parse(await runCli(args, body, options)) as T
				const applyProject = (cwd: string, mode: "--dry-run" | "--yes") =>
					cli<
						ReadonlyArray<{ readonly file: string; readonly action: string; readonly id?: string }>
					>(["apply", ".", mode], undefined, { cwd })
				const sdk = async <T>(operation: string, body: unknown): Promise<T> => {
					const child = execute(process.execPath, [bridge, baseUrl, TEST_API_KEY, operation], {
						cwd: consumer,
						timeout: 30_000,
						signal,
					})
					child.child.stdin?.end(JSON.stringify(body))
					return JSON.parse((await child).stdout) as T
				}
				const sdkDriver: CodingDriver = {
					upload: (filename, bytes) =>
						sdk("upload", { filename, bytes: Buffer.from(bytes).toString("base64") }),
					create: (resources) => sdk("create", { agent, environment_id, resources, ...bindings }),
					send: async (id, text) => {
						await sdk("send", { id, text })
					},
					outputs: (id) => sdk("outputs", { id }),
					history: (id, query) => sdk("history", { id, query }),
					download: async (id) =>
						Buffer.from(decodeBytes(await sdk("download", { id })).bytes, "base64"),
					remove: async (id) => {
						await sdk("remove", { id })
					},
					archive: async (id) => {
						await sdk("archive", { id })
					},
				}
				const cliDriver = (yaml: boolean): CodingDriver => ({
					upload: async (filename, bytes) => {
						const path = join(consumer, filename)
						await writeFile(path, bytes)
						return cli(["files", "upload", path])
					},
					create: (resources) =>
						cli(
							["sessions", "create"],
							{ agent, environment_id, resources, ...bindings },
							{ yaml },
						),
					send: async (id, text) => {
						await cli(
							["sessions:events", "send", "--session-id", id],
							{ events: [{ type: "user.message", content: [{ type: "text", text }] }] },
							{ yaml },
						)
					},
					outputs: (id) => cli(["sessions:outputs", "retrieve", "--session-id", id]),
					history: (id, { order, limit, page }) =>
						cli([
							"sessions:outputs",
							"history",
							"--session-id",
							id,
							"--order",
							order,
							"--limit",
							String(limit),
							...(page === undefined ? [] : ["--page", page]),
						]),
					download: async (id) => {
						const path = join(consumer, `${id}-${crypto.randomUUID()}`)
						await cli(["files", "download", "--file-id", id, "--output", path])
						return readFile(path)
					},
					remove: async (id) => {
						await cli(["files", "delete", "--file-id", id])
					},
					archive: async (id) => {
						await cli(["sessions", "archive", "--session-id", id])
					},
				})
				const streamSession = (surface: "sdk" | "cli", id: string) => {
					const args =
						surface === "sdk"
							? [bridge, baseUrl, TEST_API_KEY, "stream"]
							: [
									binary,
									"--format",
									"json",
									"sessions:events",
									"stream",
									"--session-id",
									id,
									"--event-deltas",
									"agent.message",
								]
					const child = spawn(process.execPath, args, {
						cwd: consumer,
						env: cliProcessEnv({ CHECKFU_CONFIG_DIR: config }),
						stdio: ["pipe", "pipe", "inherit"],
						signal,
					})
					child.stdin.end(surface === "sdk" ? JSON.stringify({ id }) : "")
					return child
				}
				const createAutomation = async (
					surface: "sdk" | "cli",
					body: typeof CreateAutomationBody.Encoded,
					key: string,
				) =>
					decodeId(
						await (surface === "sdk"
							? sdk("createAutomation", { body, idempotencyKey: key })
							: cli(["automations", "create", "--idempotency-key", key], body)),
					).id
				const runAutomation = async (surface: "sdk" | "cli", id: string, key: string) => {
					const run = () =>
						surface === "sdk"
							? sdk<typeof AutomationRunQueued.Encoded>("runAutomation", {
									id,
									idempotencyKey: key,
								})
							: cli<typeof AutomationRunQueued.Encoded>([
									"automations",
									"run",
									"--automation-id",
									id,
									"--idempotency-key",
									key,
								])
					const queued = await run()
					expect(await run()).toEqual(queued)
					return queued
				}
				const sdkSchedule: ScheduleDriver = {
					upload: async (filename, text) =>
						(await sdkDriver.upload(filename, new TextEncoder().encode(text))).id,
					create: (input) => createAutomation("sdk", automationBody(input), crypto.randomUUID()),
					edit: async (id, revision, change) => {
						await sdk("editAutomation", {
							id,
							body: { revision, ...automationContextEdit(change) },
						})
					},
					run: (id) => runAutomation("sdk", id, crypto.randomUUID()),
				}
				return {
					sdk: sdkDriver,
					createRunnerKey: () =>
						cli<typeof RunnerKeyCreated.Encoded>([
							"environments",
							"create-runner-key",
							"--environment-id",
							environment_id,
						]),
					resumeApplicationTools: (
						id: string,
						directory: string,
						mode: "before-delivery" | "after-commit" | "unknown" | "normal",
						expectedPause?: ApplicationToolPause,
					) =>
						sdk<{
							readonly result: ResumeToolCallsResult
							readonly submitted: ReadonlyArray<string>
							readonly pid: number
						}>("resumeApplicationTools", { id, directory, mode, expectedPause }),
					applyProject,
					spendLimit: (surface: "sdk" | "cli" | "yaml") => ({
						create: (limit: number) => {
							const body = { agent, environment_id, model_spend_limit_micro_usd: limit }
							return surface === "sdk"
								? sdk<{ readonly id: string }>("create", body)
								: cli<{ readonly id: string }>(["sessions", "create"], body, {
										yaml: surface === "yaml",
									})
						},
						set: (id: string, limit: number | null) => {
							const body = { model_spend_limit_micro_usd: limit }
							return surface === "sdk"
								? sdk("update", { id, body })
								: cli(["sessions", "update", "--session-id", id], body, {
										yaml: surface === "yaml",
									})
						},
					}),
					usageRequests: (surface: "sdk" | "cli" | "yaml", id: string) =>
						surface === "sdk"
							? sdk<UsageRequestPage>("usageRequests", { id })
							: cli<UsageRequestPage>(["sessions:usage:requests", "list", "--session-id", id]),
					sdkSchedule,
					createAutomation,
					runAutomation,
					checkWorkflowTools: (
						surface: "cli" | "sdk" | "yaml",
						body: Pick<typeof TestAutomationBody.Encoded, "start" | "nodes">,
					) =>
						surface === "sdk"
							? sdk("checkWorkflowTools", body)
							: cli(["automations", "test-tools"], body, { yaml: surface === "yaml" }),
					previewWorkflow: (surface: "cli" | "sdk", body: typeof TestAutomationBody.Encoded) =>
						surface === "sdk" ? sdk("previewWorkflow", body) : cli(["automations", "test"], body),
					runWorkflow: (surface: "cli" | "sdk", id: string, delivery: Schema.Json) =>
						surface === "sdk"
							? sdk<typeof AutomationRunQueued.Encoded>("runWorkflow", { id, delivery })
							: cli<typeof AutomationRunQueued.Encoded>(
									["automations", "run-with-input", "--automation-id", id],
									{ input: delivery },
								),
					listAutomationRuns: (surface: "cli" | "sdk", id: string, outcome: AutomationRunOutcome) =>
						surface === "sdk"
							? sdk<typeof ListAutomationRunsResponse.Encoded>("listAutomationRuns", {
									id,
									outcome,
								})
							: cli<typeof ListAutomationRunsResponse.Encoded>([
									"automations:runs",
									"list",
									"--automation-id",
									id,
									"--outcome",
									outcome,
								]),
					retrieveWorkflow: (id: string) =>
						cli<typeof AutomationRunResource.Encoded>([
							"automation-runs",
							"retrieve",
							"--automation-run-id",
							id,
						]),
					replayWorkflow: (surface: "cli" | "sdk", id: string, start: string, key: string) =>
						surface === "sdk"
							? sdk<typeof AutomationRunQueued.Encoded>("replayWorkflow", { id, start, key })
							: cli<typeof AutomationRunQueued.Encoded>([
									"automation-runs",
									"rerun",
									"--automation-run-id",
									id,
									"--start",
									start,
									"--idempotency-key",
									key,
								]),
					deleteDelivery: (surface: "cli" | "sdk", id: string) =>
						surface === "sdk"
							? sdk("deleteDelivery", { id })
							: cli(["automation-runs", "delete-delivery", "--automation-run-id", id]),
					cancelWorkflow: (surface: "cli" | "sdk", id: string) =>
						surface === "sdk"
							? sdk("cancelWorkflow", { id })
							: cli(["automation-runs", "cancel", "--automation-run-id", id]),
					createInboundBinding: (
						surface: "cli" | "sdk",
						body: typeof InboundBindingInput.Encoded,
					) =>
						surface === "cli"
							? cli<InboundBinding>(["inbound-bindings", "create"], body)
							: sdk<InboundBinding>("createInboundBinding", body),
					setInboundSigningSecret: async (surface: "cli" | "sdk", id: string, value: string) => {
						const saved =
							surface === "cli"
								? await cli<InboundBinding>(
										["inbound-bindings", "set-signing-secret", "--binding-id", id],
										{ signing_secret: value },
									)
								: await sdk<InboundBinding>("setInboundSigningSecret", { id, value })
						expect(saved.id).toBe(id)
						expect(saved).not.toHaveProperty("signing_secret")
					},
					cli: cliDriver(false),
					yaml: cliDriver(true),
					interruptFromCli: async (id: string) => {
						await cli([
							"sessions:events",
							"send",
							"--session-id",
							id,
							"--event",
							JSON.stringify({ type: "user.interrupt" }),
						])
					},
					sendEvents: (
						surface: "sdk" | "cli" | "yaml",
						id: string,
						body: typeof SendSessionEventsBody.Encoded,
					) =>
						surface === "sdk"
							? sdk<typeof SendSessionEventsResponse.Encoded>("sendEvents", { id, body })
							: cli<typeof SendSessionEventsResponse.Encoded>(
									["sessions:events", "send", "--session-id", id],
									body,
									{ yaml: surface === "yaml" },
								),
					listMcpResults: (surface: "sdk" | "cli", id: string) =>
						surface === "sdk"
							? sdk<ListSessionEventsResponse>("listMcpResults", { id })
							: cli<ListSessionEventsResponse>([
									"sessions:events",
									"list",
									"--session-id",
									id,
									"--type",
									"agent.mcp_tool_result",
								]),
					searchSessionsFromSdk: (query: SessionSearchQuery) =>
						sdk<ReadonlyArray<SessionPage["data"][number]>>("searchSessions", query),
					inspectSkillFromSdk: (id: string, version?: number) =>
						sdk<SkillInspection>("inspectSkill", { id, version }),
					inspectSkillFromCli: (id: string, version?: number) =>
						cli<SkillInspection>([
							"artifacts",
							"inspect-skill",
							"--artifact-id",
							id,
							...(version === undefined ? [] : ["--at-version", String(version)]),
						]),
					searchFilesFromSdk: (query: FileNameQuery) => sdk<FilePage["data"]>("searchFiles", query),
					searchFilesFromCli: ({ filename, limit, order, page }: FileNameQuery) =>
						cli<FilePage>([
							"files",
							"list",
							"--filename",
							filename,
							"--limit",
							String(limit),
							"--order",
							order,
							...(page === undefined ? [] : ["--page", page]),
						]),
					searchSessionsFromCli: ({
						agent_id,
						title,
						limit,
						page,
						requires_action,
					}: SessionSearchQuery) =>
						cli<SessionPage>([
							"sessions",
							"list",
							"--agent-id",
							agent_id,
							...(title === undefined ? [] : ["--title", title]),
							...(requires_action === undefined
								? []
								: ["--requires-action", String(requires_action)]),
							"--limit",
							String(limit),
							...(page === undefined ? [] : ["--page", page]),
						]),
					sessionEvents: (id: string, surface: "cli" | "sdk" = "cli") =>
						surface === "sdk"
							? sdk<ListSessionEventsResponse>("sessionEvents", { id })
							: cli<ListSessionEventsResponse>(["sessions:events", "list", "--session-id", id]),
					createAgent: async (surface: "sdk" | "cli" | "yaml", body: CreateAgentBody) =>
						decodeId(
							await (surface === "sdk"
								? sdk("createAgent", body)
								: cli(["agents", "create"], body, { yaml: surface === "yaml" })),
						),
					streamSession,
					archiveMcpAccess: async (
						surface: "sdk" | "cli" | "yaml",
						target: "vault" | "credential",
						vault: string,
						credential: string,
					) => {
						if (surface === "sdk") {
							await sdk("archiveMcpAccess", { target, vault, credential })
							return
						}
						await cli(
							target === "vault"
								? ["vaults", "archive", "--vault-id", vault]
								: [
										"vaults:credentials",
										"archive",
										"--vault-id",
										vault,
										"--credential-id",
										credential,
									],
						)
					},
					applyAutomation: async (
						body: typeof CreateAutomationBody.Encoded,
						nodeAgent?: {
							readonly node: string
							readonly definition: typeof CreateAgentBody.Encoded
						},
					) => {
						const project = await mkdtemp(join(root, "project-"))
						const directory = join(project, "automations")
						await mkdir(directory, { recursive: true })
						const file = join(directory, "connected.yaml")
						const expectedActions = nodeAgent === undefined ? ["create"] : ["create", "create"]
						const authored =
							nodeAgent === undefined
								? body
								: {
										...body,
										nodes: {
											...body.nodes,
											[nodeAgent.node]: {
												...body.nodes?.[nodeAgent.node],
												agent: "../agents/override.yaml",
											},
										},
									}
						if (nodeAgent !== undefined) {
							const agents = join(project, "agents")
							await mkdir(agents, { recursive: true })
							await writeFile(join(agents, "override.yaml"), stringify(nodeAgent.definition))
						}
						await writeFile(file, stringify(authored))
						const preview = await applyProject(project, "--dry-run")
						expect(preview.map(({ action }) => action)).toEqual(expectedActions)
						const applied = await applyProject(project, "--yes")
						expect(applied.map(({ action }) => action)).toEqual(expectedActions)
						const id = applied.find(({ file }) => file === "./automations/connected.yaml")?.id
						expect(id).toMatch(/^auto_/u)
						if (id === undefined) {
							throw new Error("The applied automation has no ID")
						}
						expect((await applyProject(project, "--yes")).map(({ action }) => action)).toEqual(
							expectedActions.map(() => "unchanged"),
						)
						return {
							id,
							nodeAgentId: applied.find(({ file }) => file === "./agents/override.yaml")?.id,
							updateContext: async (change: Parameters<typeof automationContextEdit>[0]) => {
								const changed = { action: "update", id }
								await writeFile(file, stringify({ ...authored, ...automationContextEdit(change) }))
								const preview = await applyProject(project, "--dry-run")
								expect(preview.map(({ action }) => action)).toEqual(
									nodeAgent === undefined ? ["update"] : ["unchanged", "update"],
								)
								const applied = await applyProject(project, "--yes")
								expect(applied).toMatchObject(
									nodeAgent === undefined ? [changed] : [{ action: "unchanged" }, changed],
								)
							},
							run: () => runAutomation("cli", id, crypto.randomUUID()),
							archive: () => cli(["automations", "archive", "--automation-id", id]),
						}
					},
				}
			},
		}
	} catch (error) {
		await rm(root, { recursive: true, force: true })
		throw error
	}
}

// Binary file transfer is an HTTP prerequisite: MCP exposes existing files and
// session operations, but does not expose the raw upload/content endpoints.
export const codingMcpClient = async (
	url: string,
	baseUrl: string,
	agent: string,
	environment_id: string,
	bindings: Pick<typeof CreateSessionBody.Encoded, "mcp_server_credentials"> = {},
) => {
	const client = new Client(
		{ name: "coding-user", version: "1.0.0" },
		{ versionNegotiation: { mode: "auto" } },
	)
	await client.connect(
		new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: AUTH_HEADERS } }),
	)
	const descriptorByName = new Map(GENERATED_TOOLS.map((tool) => [tool.name, tool]))
	const listCodeModeTools = async () => {
		const names = (await client.listTools()).tools.map(({ name }) => name).toSorted()
		expect(names).toEqual([
			"delegate_task",
			"execute_read",
			"execute_write",
			"message",
			"search",
			"task_status",
		])
	}
	const searchCatalog = async (query: string, limit = 25) => {
		const res = await client.callTool({
			name: "search",
			arguments: { query, limit },
		})
		expect(res.isError, JSON.stringify(res)).not.toBe(true)
		return (
			res.structuredContent as { readonly endpoints: ReadonlyArray<{ readonly name: string }> }
		).endpoints
	}
	const call = async <T>(name: string, args: CallToolRequestParams["arguments"]): Promise<T> => {
		const descriptor = descriptorByName.get(name)
		if (descriptor === undefined) {
			throw new Error(`Unknown MCP catalog descriptor ${name}`)
		}
		const record = (args ?? {}) as {
			readonly path?: Readonly<Record<string, string | number>>
			readonly query?: Readonly<Record<string, string | number | boolean>>
			readonly body?: unknown
			readonly idempotency_key?: string
		}
		const resolvedPath = Object.entries(record.path ?? {}).reduce(
			(acc, [param, val]) => acc.replace(`{${param}}`, () => encodeURIComponent(String(val))),
			descriptor.path,
		)
		const method = descriptor.method.toUpperCase()
		const isRead = method === "GET" || method === "HEAD"
		const singleCall = {
			method,
			path: resolvedPath,
			...(record.query === undefined ? {} : { query: record.query }),
			...(record.body === undefined ? {} : { body: record.body }),
			...(record.idempotency_key === undefined ? {} : { idempotency_key: record.idempotency_key }),
		}
		const result = await client.callTool({
			name: isRead ? "execute_read" : "execute_write",
			arguments: isRead
				? { calls: [singleCall] }
				: { endpoints: [{ method, path: resolvedPath }], calls: [singleCall] },
		})
		expect(result.isError, JSON.stringify(result)).not.toBe(true)
		const structured = result.structuredContent as {
			readonly results: ReadonlyArray<{ readonly body: T }>
		}
		const first = structured.results[0]
		if (first === undefined) {
			throw new Error(`Code Mode MCP returned empty results for ${name}`)
		}
		return first.body
	}
	const driver: CodingDriver = {
		upload: async (filename, bytes) => {
			const response = await fetch(`${baseUrl}/v1/files?filename=${filename}`, {
				method: "POST",
				headers: { ...AUTH_HEADERS, "content-type": "application/octet-stream" },
				body: bytes,
			})
			expect(response.status).toBe(201)
			return decodeId(await response.json())
		},
		create: (resources) =>
			call("sessions_createSession", { body: { agent, environment_id, resources, ...bindings } }),
		send: async (session_id, text) => {
			await call("sessions_sendSessionEvents", {
				path: { session_id },
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
		},
		outputs: (session_id) => call<SavedOutputs>("sessions_getOutputs", { path: { session_id } }),
		history: (session_id, query) =>
			call("sessions_listOutputHistory", { path: { session_id }, query }),
		download: async (id) => {
			const response = await fetch(`${baseUrl}/v1/files/${id}/content`, { headers: AUTH_HEADERS })
			expect(response.status).toBe(200)
			return new Uint8Array(await response.arrayBuffer())
		},
		remove: async (file_id) => {
			await call("files_deleteFile", { path: { file_id } })
		},
		archive: async (session_id) => {
			await call("sessions_archiveSession", { path: { session_id } })
		},
	}
	const createAutomation = async (body: typeof CreateAutomationBody.Encoded, key: string) => {
		await listCodeModeTools()
		const discovered = await searchCatalog("create update run automation")
		expect(discovered.map(({ name }) => name)).toEqual(
			expect.arrayContaining([
				"automations_createAutomation",
				"automations_updateAutomation",
				"automations_runAutomation",
			]),
		)
		return decodeId(await call("automations_createAutomation", { body, idempotency_key: key })).id
	}
	const runAutomation = async (automation_id: string, key: string) => {
		const args = { path: { automation_id }, idempotency_key: key }
		const queued = await call<typeof AutomationRunQueued.Encoded>("automations_runAutomation", args)
		expect(await call("automations_runAutomation", args)).toEqual(queued)
		return queued
	}
	const schedule: ScheduleDriver = {
		upload: async (filename, text) =>
			(await driver.upload(filename, new TextEncoder().encode(text))).id,
		create: (input) => createAutomation(automationBody(input), crypto.randomUUID()),
		edit: async (automation_id, revision, change) => {
			await call("automations_updateAutomation", {
				path: { automation_id },
				body: { revision, ...automationContextEdit(change) },
			})
		},
		run: (id) => runAutomation(id, crypto.randomUUID()),
	}
	return {
		inboundBindings: async () => {
			await listCodeModeTools()
			const tools = (await searchCatalog("inbound_bindings")).filter(({ name }) =>
				name.startsWith("inbound_bindings_"),
			)
			expect(tools.map(({ name }) => name)).toEqual(
				expect.arrayContaining([
					"inbound_bindings_createMcpEventSubscription",
					"inbound_bindings_discoverMcpEvents",
					"inbound_bindings_getBinding",
					"inbound_bindings_listBindings",
				]),
			)
			return call<InboundBindingPage>("inbound_bindings_listBindings", {})
		},
		driver,
		/** Writes, moves and finds a file in the saved workspace, then takes the move back. */
		changeWorkspace: async (session_id: string) => {
			const path = { session_id }
			const from = "/workspace/notes/todo.md"
			const to = "/workspace/notes/done.md"
			const find = async () =>
				(
					await call<typeof SessionWorkspaceSearch.Encoded>("sessions_searchWorkspace", {
						path,
						query: { query: "teal paint", path: "/workspace/notes" },
					})
				).matches
			const written = await call<typeof SessionWorkspaceFileWritten.Encoded>(
				"sessions_writeWorkspaceFile",
				{ path, body: { path: from, content: "Buy teal paint.\n", expected_sha256: null } },
			)
			const commit = written.commit
			if (commit === null) {
				throw new Error("The write was not saved as a commit")
			}
			await call("sessions_moveWorkspaceFile", {
				path,
				body: { from, to, expected_commit: commit.id },
			})
			expect(await find()).toEqual([{ path: to, line: 1, text: "Buy teal paint." }])
			await call("sessions_restoreWorkspace", { path, body: { commit_id: commit.id } })
			expect(await find()).toEqual([{ path: from, line: 1, text: "Buy teal paint." }])
		},
		spendLimit: {
			create: async (limit: number) =>
				decodeId(
					await call("sessions_createSession", {
						body: { agent, environment_id, model_spend_limit_micro_usd: limit },
					}),
				),
			set: (session_id: string, limit: number | null) =>
				call("sessions_updateSession", {
					path: { session_id },
					body: { model_spend_limit_micro_usd: limit },
				}),
		},
		usageRequests: (session_id: string) =>
			call<UsageRequestPage>("sessions_listUsageRequests", { path: { session_id } }),
		schedule,
		createAutomation,
		runAutomation,
		checkWorkflowTools: (body: Pick<typeof TestAutomationBody.Encoded, "start" | "nodes">) =>
			call("automations_testTools", { body }),
		previewWorkflow: (body: typeof TestAutomationBody.Encoded) =>
			call("automations_testAutomation", { body }),
		deleteDelivery: (automation_run_id: string) =>
			call("automationRuns_deleteDelivery", { path: { automation_run_id } }),
		cancelWorkflow: (automation_run_id: string) =>
			call("automationRuns_cancel", { path: { automation_run_id } }),
		runWorkflow: (automation_id: string, input: Schema.Json) =>
			call<typeof AutomationRunQueued.Encoded>("automations_runWithInput", {
				path: { automation_id },
				body: { input },
			}),
		listAutomationRuns: (automation_id: string, outcome: AutomationRunOutcome) =>
			call<typeof ListAutomationRunsResponse.Encoded>("automations_listRuns", {
				path: { automation_id },
				query: { outcome },
			}),
		replayWorkflow: (automation_run_id: string, start: string, idempotency_key: string) =>
			call<typeof AutomationRunQueued.Encoded>("automationRuns_rerun", {
				path: { automation_run_id },
				query: { start },
				idempotency_key,
			}),
		eventTools: async () => {
			await listCodeModeTools()
			const endpoints = await searchCatalog("sessions events")
			expect(endpoints.map(({ name }) => name)).toEqual(
				expect.arrayContaining(["sessions_listEvents", "sessions_sendSessionEvents"]),
			)
			return {
				sessionEvents: (session_id: string) =>
					call<ListSessionEventsResponse>("sessions_listEvents", {
						path: { session_id },
					}),
				sendEvents: (session_id: string, body: typeof SendSessionEventsBody.Encoded) =>
					call<typeof SendSessionEventsResponse.Encoded>("sessions_sendSessionEvents", {
						path: { session_id },
						body,
					}),
			}
		},
		searchSessions: async (query: SessionSearchQuery) => {
			await listCodeModeTools()
			return call<SessionPage>("sessions_listSessions", { query })
		},
		inspectSkill: (artifact_id: string, version?: number) =>
			call<SkillInspection>("artifacts_inspectSkill", {
				path: { artifact_id },
				...(version === undefined ? {} : { query: { version } }),
			}),
		getSession: (session_id: string) =>
			call<SessionPage["data"][number]>("sessions_getSession", { path: { session_id } }),
		searchFiles: (query: FileNameQuery) => call<FilePage>("files_listFiles", { query }),
		createAgent: async (body: CreateAgentBody) => {
			await listCodeModeTools()
			const endpoints = await searchCatalog("createAgent")
			expect(endpoints.some(({ name }) => name === "agents_createAgent")).toBe(true)
			return decodeId(await call("agents_createAgent", { body }))
		},
		archiveMcpCredential: async (vault_id: string, credential_id: string) => {
			const name = "vaults_archiveCredential"
			await listCodeModeTools()
			const endpoints = await searchCatalog("archiveCredential")
			expect(endpoints.some((tool) => tool.name === name)).toBe(true)
			await call(name, { path: { vault_id, credential_id } })
		},
		close: () => client.close(),
	}
}
