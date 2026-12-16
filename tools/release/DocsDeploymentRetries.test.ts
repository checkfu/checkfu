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
const state: { operations: Record<string, { body: unknown; id: string }> } =
	existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { operations: {} }
const save = () => writeFileSync(statePath, JSON.stringify(state))
const at = "2026-01-01T00:00:00.000Z"
const agent = { id: "agent_report", version: 1 }
const common = { created_at: at, updated_at: at, archived_at: null, environment_id: "env_report" }
const resources = { resources: [], mcp_server_credentials: [], machine_credentials: [] }
globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	const path = new URL(request.url).pathname
	assert.equal(request.method, "POST")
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
	if (process.env.FIXTURE_DROP === "1" && !create) {
		throw new TypeError("Lost response after commitment")
	}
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
await import(process.argv[2]!)
`

it("retries the documented SDK automation create and run example idempotently across restarts", () => {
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
		const [source] = blocks("ts TypeScript")
		expect(source).toBeTypeOf("string")
		writeFileSync(join(directory, "example.ts"), source ?? "")
		const run = (drop = false) =>
			spawnSync("bun", [serverScript, "./example.ts"], {
				cwd: directory,
				encoding: "utf8",
				timeout: 12_000,
				env: {
					...process.env,
					FIXTURE_STATE: statePath,
					FIXTURE_DROP: drop ? "1" : "0",
					CHECKFU_API_KEY: "ck_test",
					CHECKFU_BASE_URL: "http://localhost:1337",
					AGENT_ID: "agent_report",
					ENVIRONMENT_ID: "env_report",
				},
			})
		expect(run(true).stderr).toContain("Lost response after commitment")
		const recovered = run(false)
		expect(recovered.status, recovered.stderr).toBe(0)
		expect(recovered.stdout.trim()).toBe("auto_report arun_auto_report_1")
		const repeated = run(false)
		expect(repeated.status, repeated.stderr).toBe(0)
		expect(repeated.stdout.trim()).toBe("auto_report arun_auto_report_1")
		const state = Schema.decodeUnknownSync(
			Schema.Struct({ operations: Schema.Record(Schema.String, Schema.Unknown) }),
		)(JSON.parse(readFileSync(statePath, "utf8")))
		expect(Object.keys(state.operations)).toEqual([
			"/v1/automations:morning-report-v1",
			"/v1/automations/auto_report/run:morning-report-manual-1",
		])
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
}, 45_000)

it.skipIf(process.platform === "win32")(
	"creates and runs an Automation through the documented CLI example",
	() => {
		const directory = mkdtempSync(join(tmpdir(), "checkfu-docs-automation-cli-"))
		try {
			mkdirSync(join(directory, "bin"))
			const callsFile = join(directory, "calls.log")
			writeFileSync(
				join(directory, "bin", "checkfu"),
				[
					"#!/bin/sh",
					String.raw`printf '%s\n' "$*" >> "$FIXTURE_CALLS"`,
					String.raw`if [ "$2" = "create" ]; then printf "auto_report\n"; fi`,
				].join("\n"),
				{ mode: 0o700 },
			)
			const [example] = blocks("sh CLI")
			expect(example).toBeTypeOf("string")
			const result = spawnSync("/bin/sh", ["-ec", example ?? ""], {
				cwd: directory,
				encoding: "utf8",
				timeout: 15_000,
				env: {
					...process.env,
					PATH: join(directory, "bin") + delimiter + process.env.PATH,
					FIXTURE_CALLS: callsFile,
					AGENT_ID: "agent_report",
					ENVIRONMENT_ID: "env_report",
				},
			})
			expect(result.status, result.error?.message ?? result.stderr).toBe(0)
			const calls = readFileSync(callsFile, "utf8").trim().split("\n")
			expect(calls).toEqual([
				"automations create --name Morning report --agent agent_report --environment-id env_report --transform id -r",
				"automations run --automation-id auto_report",
			])
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	},
	30_000,
)
