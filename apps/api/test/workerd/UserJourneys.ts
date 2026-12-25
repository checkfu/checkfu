import { execFile } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { Checkfu } from "@checkfu/sdk"
import type { JsonAgent } from "@checkfu/sdk"
import { AgentResource, AutomationResource } from "@checkfu/sdk/Api"
import { FileId } from "@checkfu/sdk/Schemas"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import type { CallToolRequestParams } from "@modelcontextprotocol/client"
import * as Schema from "effect/Schema"
import { expect } from "vitest"
import { GENERATED_TOOLS } from "../../../mcp/src/generated/Tools.ts"
import { stageVerificationPackages } from "../../../../tools/release/Build.ts"
import { cliProcessEnv } from "../../../cli/test/helpers/ProcessEnv.ts"
import { TEST_MODEL, TEST_MODEL_PRICE, testModelCost } from "./TestModel.ts"

const execute = promisify(execFile)
const definition = (prompt: string) =>
	`---\nname: Report writer\nmodel: ${TEST_MODEL}\n---\n\n${prompt}\n`
const decodeExecError = Schema.decodeUnknownSync(
	Schema.Struct({ code: Schema.Int, stderr: Schema.String }),
)
const decodeAgent = Schema.decodeUnknownSync(Schema.toCodecJson(AgentResource))
const decodeAutomation = Schema.decodeUnknownSync(Schema.toCodecJson(AutomationResource))

interface PlanRow {
	readonly file: string
	readonly action: string
	readonly id?: string
}

const resourceId = (rows: ReadonlyArray<PlanRow>, file: string) => {
	const id = rows.find((row) => row.file === file)?.id
	if (id === undefined) {
		throw new Error(`No resource ID for ${file}`)
	}
	return id
}

export const authoredProjectJourney = async (options: {
	readonly baseUrl: string
	readonly mcpUrl: string
	readonly apiKey: string
}) => {
	const scratch = await mkdtemp(join(tmpdir(), "checkfu-user-journey-"))
	const project = join(scratch, "project")
	const consumer = join(scratch, "installed")
	const binary = join(consumer, "node_modules", "checkfu", "bin", "checkfu.mjs")
	const bridge = join(consumer, "CodingSdk.mjs")
	const config = join(scratch, "config")
	const env = cliProcessEnv({ CHECKFU_CONFIG_DIR: config })
	const sdk = new Checkfu({ baseURL: options.baseUrl, apiKey: options.apiKey, maxRetries: 0 })
	const mcp = new Client(
		{ name: "project-user", version: "1.0.0" },
		{ versionNegotiation: { mode: "auto" } },
	)
	const cli = async <T>(...args: ReadonlyArray<string>): Promise<T> => {
		const running = execute(process.execPath, [binary, "--format", "json", ...args], {
			cwd: project,
			env,
			timeout: 30_000,
		})
		running.child.stdin?.end()
		const result = await running
		return JSON.parse(result.stdout) as T
	}
	const descriptorByName = new Map(GENERATED_TOOLS.map((tool) => [tool.name, tool]))
	const toCodeModeParams = (params: CallToolRequestParams): CallToolRequestParams => {
		const descriptor = descriptorByName.get(params.name)
		if (descriptor === undefined) {
			return params
		}
		const record = (params.arguments ?? {}) as {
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
		return {
			name: isRead ? "execute_read" : "execute_write",
			arguments: isRead
				? { calls: [singleCall] }
				: { endpoints: [{ method, path: resolvedPath }], calls: [singleCall] },
		}
	}
	const call = async (params: CallToolRequestParams) => {
		const result = await mcp.callTool(toCodeModeParams(params))
		expect(result.isError).not.toBe(true)
		const structured = result.structuredContent as {
			readonly results?: ReadonlyArray<{ readonly body: unknown }>
		}
		return structured.results !== undefined ? structured.results[0]?.body : result.structuredContent
	}
	const installedSdk = async (
		operation:
			| "automationRun"
			| "history"
			| "usage"
			| "usageRequests"
			| "download"
			| "listAutomations"
			| "listArtifacts",
		input: { readonly id: string } | { readonly name: string },
	) => {
		const running = execute(
			process.execPath,
			[bridge, options.baseUrl, options.apiKey, operation],
			{
				cwd: consumer,
				env,
				timeout: 30_000,
			},
		)
		running.child.stdin?.end(JSON.stringify(input))
		return JSON.parse((await running).stdout) as unknown
	}
	try {
		await mkdir(config)
		await writeFile(
			join(config, "config.json"),
			JSON.stringify({ url: options.baseUrl, api_key: options.apiKey }),
			{ mode: 0o600 },
		)
		const { candidate, paths } = await stageVerificationPackages(join(scratch, "distribution"))
		await mkdir(consumer)
		await writeFile(
			join(consumer, "package.json"),
			'{"name":"installed-project-user","private":true}',
		)
		await execute(
			"npm",
			["install", ...paths, "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"],
			{ cwd: consumer, timeout: 60_000, killSignal: "SIGKILL" },
		)
		await copyFile(
			new URL("../../../../tools/release/fixtures/CodingSdk.mjs", import.meta.url),
			bridge,
		)

		for (const dir of ["agents", "environments", "automations"]) {
			await mkdir(join(project, dir), { recursive: true })
		}
		const agentFile = join(project, "agents", "reporter.md")
		const environmentFile = join(project, "environments", "cloud.yaml")
		const automationFile = join(project, "automations", "report.yaml")
		await writeFile(agentFile, definition("Keep the original report instructions."))
		await writeFile(environmentFile, "name: Report environment\n")
		await writeFile(
			automationFile,
			[
				"name: Project report",
				"agent: ../agents/reporter.md",
				"environment_id: ../environments/cloud.yaml",
				"schedule: {type: cron, expression: '17 0 1 1 *', timezone: UTC}",
				"initial_events:",
				"  - type: user.message",
				"    content:",
				"      - {type: text, text: Create the release report.}",
			].join("\n"),
		)
		const info = await cli<{ readonly system: string }>("agent", "info", agentFile)
		expect(info.system).toBe("Keep the original report instructions.")
		const resourceIds = async () =>
			(await Promise.all([sdk.agents.list(), sdk.environments.list(), sdk.automations.list()])).map(
				(page) => page.data.map(({ id }) => id).toSorted(),
			)
		const beforePreview = await resourceIds()
		const preview = await cli<ReadonlyArray<PlanRow>>("apply", ".", "--dry-run")
		expect(preview.map((row) => row.action)).toEqual(["create", "create", "create"])
		expect(await resourceIds()).toEqual(beforePreview)
		await expect(readFile(join(project, "checkfu-lock.json"))).rejects.toMatchObject({
			code: "ENOENT",
		})
		const applied = await cli<ReadonlyArray<PlanRow>>("apply", ".", "--yes")
		const agentId = resourceId(applied, "./agents/reporter.md")
		const environmentId = resourceId(applied, "./environments/cloud.yaml")
		const automationId = resourceId(applied, "./automations/report.yaml")
		expect((await cli<ReadonlyArray<PlanRow>>("apply", "--yes")).map((row) => row.action)).toEqual([
			"unchanged",
			"unchanged",
			"unchanged",
		])
		await mcp.connect(
			new StreamableHTTPClientTransport(new URL(options.mcpUrl), {
				requestInit: { headers: { authorization: `Bearer ${options.apiKey}` } },
			}),
		)
		expect(mcp.getProtocolEra()).toBe("modern")
		await mcp.listTools()
		for (const [name, expected] of [
			["  PROJECT report  ", [{ id: automationId, name: "Project report" }]],
			["Unrelated workflow name", []],
		] as const) {
			const [fromCli, fromSdk, fromMcp] = await Promise.all([
				cli("automations", "list", "--name", name),
				installedSdk("listAutomations", { name }),
				call({ name: "automations_listAutomations", arguments: { query: { name } } }),
			])
			const page = { data: expected, next_page: null }
			expect(fromCli, name).toMatchObject(page)
			expect(fromSdk, name).toMatchObject(page)
			expect(fromMcp, name).toMatchObject(page)
		}
		const path = { automation_id: automationId }
		const automation = decodeAutomation(
			await call({ name: "automations_getAutomation", arguments: { path } }),
		)
		expect(automation.agent).toEqual({ id: agentId, version: 1 })
		expect(automation.environment_id).toBe(environmentId)
		const queued = await cli<{
			readonly id: string
			readonly run: number
			readonly session_id: string
		}>("automations", "run", "--automation-id", automationId)
		const sessionId = queued.session_id
		await expect
			.poll(
				async () => {
					const session = await sdk.sessions.retrieve(sessionId)
					return { status: session.status, turn: session.turn }
				},
				{ timeout: 30_000 },
			)
			.toEqual({ status: "idle", turn: 1 })
		// Session state and event listings project independently. Wait for the
		// canonical history rather than treating an idle session as its read barrier.
		await expect
			.poll(
				async () => {
					const events = await sdk.sessions.events.list(sessionId)
					return [
						"agent.tool_use",
						"agent.tool_result",
						"agent.message",
						"session.status_idle",
					].map((type) => events.data.filter((event) => event.type === type).length)
				},
				{ timeout: 10_000 },
			)
			.toEqual([1, 1, 1, 1])
		const history = await sdk.sessions.events.list(sessionId)
		const end = history.data.find((event) => event.type === "session.status_idle")
		expect(end).toMatchObject({ turn: 1, stop_reason: { type: "end_turn" } })
		const settled = await sdk.automations.runs.retrieve(automationId, queued.run)
		expect(settled).toMatchObject({ id: queued.id, session_id: sessionId, status: "started" })
		expect(settled.first_turn).toEqual({
			status: "completed",
			stop_reason: "end_turn",
			event_seq: end?.seq,
			updated_at: end?.created_at,
		})
		expect(
			await cli(
				"automations:runs",
				"retrieve",
				"--automation-id",
				automationId,
				"--run",
				String(queued.run),
			),
		).toEqual(settled)
		expect(await installedSdk("automationRun", { id: queued.id })).toEqual(settled)
		expect(
			await call({ name: "automations_getRun", arguments: { path: { ...path, run: queued.run } } }),
		).toEqual(settled)
		expect(history.data.filter((event) => event.type === "agent.tool_use")).toEqual([
			expect.objectContaining({
				name: "write",
				input: { path: "/mnt/session/outputs/report.csv", content: "region,total\nEMEA,4217\n" },
			}),
		])
		expect(history.data.filter((event) => event.type === "agent.tool_result")).toEqual([
			expect.objectContaining({ is_error: false }),
		])
		expect(history.data.filter((event) => event.type === "agent.message")).toHaveLength(1)
		await expect
			.poll(async () => (await sdk.sessions.outputs.retrieve(sessionId)).turn, { timeout: 10_000 })
			.toBe(1)
		const outputs = await sdk.sessions.outputs.retrieve(sessionId)
		expect(outputs.files.map((file) => file.filename)).toEqual(["report.csv"])
		const [report] = outputs.files
		if (report === undefined) {
			throw new Error("The Automation did not save its report.")
		}
		const reportId = FileId.make(report.id)
		const reportText = async () => {
			const response = await fetch(`${options.baseUrl}/v1/files/${reportId}/content`, {
				headers: { authorization: `Bearer ${options.apiKey}` },
			})
			expect(response.status).toBe(200)
			return response.text()
		}
		expect(await reportText()).toBe("region,total\nEMEA,4217\n")
		const savedArtifact = await sdk.artifacts.create({
			name: "Regional %_ totals",
			files: [{ path: "report.csv", file_id: reportId }],
		})
		await sdk.artifacts.create({
			name: "Regional AB totals",
			files: [{ path: "report.csv", file_id: reportId }],
		})
		const name = "  REGIONAL %_  "
		const artifactPage = {
			data: [{ id: savedArtifact.id, name: savedArtifact.name }],
			next_page: null,
		}
		const foundArtifacts = await Promise.all([
			cli("artifacts", "list", "--name", name, "--limit", "1"),
			installedSdk("listArtifacts", { name }),
			call({ name: "artifacts_listArtifacts", arguments: { query: { name, limit: 1 } } }),
		])
		for (const found of foundArtifacts) {
			expect(found).toMatchObject(artifactPage)
		}
		const outputHistory = await sdk.sessions.outputs.history(sessionId)
		expect(
			outputHistory.data.map((capture) => [
				capture.turn,
				capture.status,
				capture.files.map((file) => file.id),
			]),
		).toEqual([[1, "saved", [reportId]]])
		expect(await installedSdk("history", { id: sessionId })).toEqual(outputHistory)
		const cliHistory = await cli<{
			readonly data: ReadonlyArray<{
				readonly turn: number
				readonly files: ReadonlyArray<{ readonly id: string }>
			}>
		}>("sessions:outputs", "history", "--session-id", sessionId)
		expect(cliHistory.data).toEqual(outputHistory.data)
		expect(
			await call({
				name: "sessions_listOutputHistory",
				arguments: { path: { session_id: sessionId } },
			}),
		).toEqual(outputHistory)
		const usage = await sdk.sessions.usage.retrieve(sessionId)
		expect(usage).toMatchObject({
			requests_started: 2,
			requests_settled: 2,
			unpriced_requests: 0,
			unreported_usage_requests: 0,
			known_cost_micro_usd: 2 * testModelCost(12, 6),
			recorded_usage: { input_tokens: 24, output_tokens: 12 },
		})
		expect(await installedSdk("usage", { id: sessionId })).toEqual(usage)
		expect(await cli("sessions:usage", "retrieve", "--session-id", sessionId)).toEqual(usage)
		expect(
			await call({ name: "sessions_getUsage", arguments: { path: { session_id: sessionId } } }),
		).toEqual(usage)
		await expect
			.poll(async () => (await sdk.sessions.usage.requests.list(sessionId)).data.length, {
				timeout: 10_000,
			})
			.toBe(2)
		const requestHistory = await sdk.sessions.usage.requests.list(sessionId)
		expect(requestHistory.data).toHaveLength(2)
		for (const request of requestHistory.data) {
			expect(request.turn).toBe(1)
			expect(request.status).toBe("settled")
			expect(request.pricing).toMatchObject({
				per_million_tokens: TEST_MODEL_PRICE,
			})
			expect(request.cost).toEqual({ type: "catalog_estimate", micro_usd: testModelCost(12, 6) })
		}
		expect(await installedSdk("usageRequests", { id: sessionId })).toEqual(requestHistory)
		const cliRequests = await cli<{ readonly data: unknown; readonly next_page: string | null }>(
			"sessions:usage:requests",
			"list",
			"--session-id",
			sessionId,
		)
		expect(cliRequests.data).toEqual(requestHistory.data)
		const mcpRequests = await call({
			name: "sessions_listUsageRequests",
			arguments: { path: { session_id: sessionId } },
		})
		expect(mcpRequests).toEqual({ data: requestHistory.data, next_page: requestHistory.next_page })
		await writeFile(agentFile, definition("Use the new report instructions."))
		await cli("apply", "--yes")
		const updated = decodeAutomation(
			await call({ name: "automations_getAutomation", arguments: { path } }),
		)
		expect(updated.agent).toEqual({ id: agentId, version: 2 })
		const pinned = await sdk.sessions.retrieve(sessionId)
		expect(pinned.agent.version).toBe(1)
		expect(pinned.agent.system).toBe("Keep the original report instructions.")
		const agentPath = { agent_id: agentId }
		await call({
			name: "agents_updateAgent",
			arguments: { path: agentPath, body: { version: 2, name: "A teammate's edit" } },
		})
		expect(
			(await cli<ReadonlyArray<PlanRow>>("apply", "--dry-run")).some(
				(row) => row.action === "blocked",
			),
		).toBe(true)
		const refused = await cli("apply", "--yes").then(
			() => {
				throw new Error("Apply overwrote a teammate without --force")
			},
			(error: unknown) => decodeExecError(error),
		)
		expect(refused.code).toBe(2)
		expect(refused.stderr).toContain("--force")
		expect((await sdk.agents.retrieve(agentId)).name).toBe("A teammate's edit")
		await cli("apply", "--yes", "--force")
		const before = await sdk.agents.retrieve(agentId)
		expect(before.name).toBe("Report writer")
		const [fromCli, fromMcp] = await Promise.all([
			cli<JsonAgent>(
				"agents",
				"update",
				"--agent-id",
				agentId,
				"--current-version",
				String(before.version),
				"--description",
				"CLI won",
			).then(
				(value) => ({ ok: true as const, value }),
				(error: unknown) => ({ ok: false as const, error }),
			),
			mcp.callTool(
				toCodeModeParams({
					name: "agents_updateAgent",
					arguments: { path: agentPath, body: { version: before.version, description: "MCP won" } },
				}),
			),
		])
		if (fromCli.ok) {
			expect(fromMcp.isError).toBe(true)
			const error = fromMcp.content[0]
			expect(error?.type).toBe("text")
			if (error?.type === "text") {
				expect(JSON.parse(error.text)).toMatchObject({ error: { type: "conflict_error" } })
			}
		} else {
			const error = decodeExecError(fromCli.error)
			expect(error.code).toBe(5)
			expect(error.stderr).toContain("409 conflict_error")
			expect(fromMcp.isError).not.toBe(true)
		}
		const winner = decodeAgent(
			await call({ name: "agents_getAgent", arguments: { path: agentPath } }),
		)
		expect(winner.version).toBe(before.version + 1)
		expect(winner.description).toBe(fromCli.ok ? "CLI won" : "MCP won")
		expect((await sdk.agents.retrieve(agentId, { version: 1 })).system).toBe(
			"Keep the original report instructions.",
		)
		// Restore the authored configuration before pruning; drift must not be silently overwritten by prune.
		await cli("apply", "--yes", "--force")
		expect(await sdk.agents.retrieve(agentId)).toMatchObject({
			name: "Report writer",
			description: null,
		})
		for (const file of [automationFile, agentFile, environmentFile]) {
			await unlink(file)
		}
		const removed = await cli<ReadonlyArray<PlanRow>>("apply", "--yes", "--prune")
		expect(removed.map((row) => row.action)).toEqual(["archive", "archive", "archive"])
		expect((await sdk.agents.retrieve(agentId)).archived_at).not.toBeNull()
		expect((await sdk.environments.retrieve(environmentId)).archived_at).not.toBeNull()
		expect(
			decodeAutomation(await call({ name: "automations_getAutomation", arguments: { path } }))
				.archived_at,
		).not.toBeNull()
		expect(await reportText()).toBe("region,total\nEMEA,4217\n")
		expect(await installedSdk("download", { id: reportId })).toEqual({
			bytes: Buffer.from("region,total\nEMEA,4217\n").toString("base64"),
		})
		expect((await sdk.files.retrieve(reportId)).origin).toEqual({
			type: "session",
			session_id: sessionId,
			turn: 1,
			path: "report.csv",
		})
		return candidate.integrity
	} finally {
		try {
			await Promise.all([mcp.close(), sdk.close()])
		} finally {
			await rm(scratch, { recursive: true, force: true })
		}
	}
}
