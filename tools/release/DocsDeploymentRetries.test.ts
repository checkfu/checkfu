import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

const guide = readFileSync(
	new URL("../../apps/docs/concepts/automations.mdx", import.meta.url),
	"utf8",
)
const blocks = (language: string) =>
	guide
		.split("```" + language + "\n")
		.slice(1)
		.map((block) => block.split("\n```")[0] ?? "")

const server = String.raw`import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"

const statePath = process.env.FIXTURE_STATE!
const state: { operations: Record<string, { body: unknown; id: string }>; reads: string[] } =
	existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { operations: {}, reads: [] }
const save = () => writeFileSync(statePath, JSON.stringify(state))
const at = "2026-01-01T00:00:00.000Z"
const agent = { id: "agent_report", version: 1 }
const common = { created_at: at, updated_at: at, archived_at: null, environment_id: "env_report" }
const resources = { resources: [], mcp_server_credentials: [], machine_credentials: [] }
globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	const path = new URL(request.url).pathname
	if (request.method === "POST") {
		const key = request.headers.get("idempotency-key")
		assert.ok(key)
		const text = await request.text()
		const body = text.length > 0 ? JSON.parse(text) : null
		const operation = path + ":" + key
		const create = path === "/v1/automations"
		assert.ok(create || path === "/v1/automations/auto_report/run")
		const runNumber = Object.keys(state.operations).length
		const record = state.operations[operation] ??= {
			body,
			id: create ? "auto_report" : "arun_auto_report_" + runNumber,
		}
		assert.deepEqual(record.body, body)
		save()
		if (process.env.FIXTURE_DROP === "1") throw new TypeError("Lost response after commitment")
		if (!create) {
			const number = Number(record.id.split("_").at(-1)!)
			return Response.json({
				type: "automation_run",
				id: record.id,
				automation_id: "auto_report",
				run: number,
				status: "queued",
				trigger: { type: "manual" },
				session_id: "sess_" + record.id,
			}, { status: 201 })
		}
		assert.equal(body.agent, agent.id)
		assert.equal(body.environment_id, common.environment_id)
		return Response.json({
			...common, ...resources,
			id: record.id, type: "automation", name: body.name, description: null, agent, metadata: {},
			status: "active", revision: 1, pause_reason: null, custom_tools: "refuse", approvals: "refuse",
			vault_ids: [], initial_events: body.initial_events,
			schedule: body.schedule ?? null, run_count: 0, last_run_at: null, upcoming_runs_at: [],
		}, { status: 201 })
	}
	assert.equal(request.method, "GET")
	state.reads.push(path)
	save()
	if (path.startsWith("/v1/automation_runs/")) {
		const id = path.split("/").at(-1)!
		const number = Number(id.split("_").at(-1)!)
		return Response.json({
			type: "automation_run", id, automation_id: "auto_report", run: number, status: "started",
			agent, session_id: "sess_" + id, error: null, trigger: { type: "manual" }, created_at: at,
		})
	}
	assert.ok(path.startsWith("/v1/sessions/sess_arun_"))
	return Response.json({
		...common, ...resources, id: path.split("/").at(-1), type: "session", status: "idle", vault_ids: [], metadata: {},
		title: null, turn: 0, usage: { input_tokens: 0, output_tokens: 0 },
		agent: { type: "agent", ...agent, name: "Report writer", harness: "pi", model: { id: "fixture" }, system: null,
			description: null, mcp_servers: [], tools: [], metadata: {} },
	})
}
await import(process.argv[2]!)
`

it("retries the actual SDK examples across process restarts with the same saved keys", () => {
	const directory = mkdtempSync(join(tmpdir(), "checkfu-docs-automation-sdk-"))
	const statePath = join(directory, "state.json")
	try {
		symlinkSync(
			join(import.meta.dirname, "node_modules"),
			join(directory, "node_modules"),
			"junction",
		)
		const serverScript = join(directory, "server.ts")
		writeFileSync(serverScript, server)
		const examples = blocks("ts TypeScript")
		expect(examples).toHaveLength(2)
		for (const [index, source] of examples.entries()) {
			writeFileSync(join(directory, "example-" + index + ".ts"), source)
		}
		const run = (index: number, createKey: string, runKey: string, drop = false) =>
			spawnSync("bun", [serverScript, `./example-${index}.ts`], {
				cwd: directory,
				encoding: "utf8",
				timeout: 12_000,
				env: {
					...process.env,
					FIXTURE_STATE: statePath,
					FIXTURE_DROP: drop ? "1" : "0",
					CHECKFU_API_KEY: "ck_test",
					CHECKFU_BASE_URL: "http://localhost:1337",
					AUTOMATION_CREATE_KEY: createKey,
					AUTOMATION_RUN_KEY: runKey,
					AUTOMATION_ID: "auto_report",
					AGENT_ID: "agent_report",
					ENVIRONMENT_ID: "env_report",
				},
			})
		const noKey = run(0, "", "")
		expect(noKey.status).toBe(1)
		expect(noKey.stderr).toContain("Load the saved AUTOMATION_CREATE_KEY")
		expect(run(0, "create-key", "run-key", true).stderr).toContain("Lost response after commitment")
		const created = run(0, "create-key", "run-key")
		expect(created.status, created.stderr).toBe(0)
		expect(created.stdout.trim()).toBe("auto_report")
		expect(run(1, "create-key", "run-key", true).stderr).toContain("Lost response after commitment")
		const recovered = run(1, "create-key", "run-key")
		expect(recovered.status, recovered.stderr).toBe(0)
		expect(recovered.stdout.trim()).toBe("sess_arun_auto_report_1")
		const second = run(1, "create-key", "run-next")
		expect(second.status, second.stderr).toBe(0)
		expect(second.stdout.trim()).toBe("sess_arun_auto_report_2")
		const state = Schema.decodeUnknownSync(
			Schema.Struct({
				operations: Schema.Record(Schema.String, Schema.Unknown),
				reads: Schema.Array(Schema.String),
			}),
		)(JSON.parse(readFileSync(statePath, "utf8")))
		expect(Object.keys(state.operations)).toEqual([
			"/v1/automations:create-key",
			"/v1/automations/auto_report/run:run-key",
			"/v1/automations/auto_report/run:run-next",
		])
		expect(state.reads).toEqual([
			"/v1/automation_runs/arun_auto_report_1",
			"/v1/sessions/sess_arun_auto_report_1",
			"/v1/automation_runs/arun_auto_report_2",
			"/v1/sessions/sess_arun_auto_report_2",
		])
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
}, 45_000)

it.skipIf(process.platform === "win32")(
	"passes the saved operation keys through the actual shell examples",
	() => {
		const directory = mkdtempSync(join(tmpdir(), "checkfu-docs-automation-cli-"))
		try {
			mkdirSync(join(directory, "bin"))
			writeFileSync(join(directory, "bin", "checkfu"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", {
				mode: 0o700,
			})
			writeFileSync(join(directory, ".report-create-key"), "create-key\n")
			writeFileSync(join(directory, ".report-run-key"), "run-key\n")
			const examples = blocks("sh CLI")
			expect(examples).toHaveLength(2)
			for (const [index, example] of examples.entries()) {
				const execute = () =>
					spawnSync("/bin/sh", ["-ec", example], {
						cwd: directory,
						encoding: "utf8",
						timeout: 15_000,
						env: {
							...process.env,
							PATH: join(directory, "bin") + delimiter + process.env.PATH,
							AGENT_ID: "agent_report",
							ENVIRONMENT_ID: "env_report",
							AUTOMATION_ID: "auto_report",
							AUTOMATION_RUN_ID: "arun_auto_report_1",
						},
					})
				const first = execute()
				const second = execute()
				expect(first.status, first.error?.message ?? first.stderr).toBe(0)
				expect(second.status, second.error?.message ?? second.stderr).toBe(0)
				expect(second.stdout).toBe(first.stdout)
				const args = first.stdout.trim().split("\n")
				expect(args.slice(0, 2)).toEqual(["automations", index === 0 ? "create" : "run"])
				expect(args[args.indexOf("--idempotency-key") + 1]).toBe(
					index === 0 ? "create-key" : "run-key",
				)
			}
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	},
	30_000,
)
