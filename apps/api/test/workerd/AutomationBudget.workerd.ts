import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type {
	AutomationRunQueued,
	AutomationRunResource,
	ListAutomationRunsResponse,
} from "@checkfu/sdk/Api"
import type { AutomationNode } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, expect, it } from "vitest"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startTurnTelemetryCollector } from "./TurnTelemetryCollector.ts"
import type { TurnTelemetryCollector, TurnTelemetrySnapshot } from "./TurnTelemetryCollector.ts"
import { sleep, startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const TRACKED = ["AutomationDO", "AutomationRunDO", "TenantDO"] as const
type Tracked = (typeof TRACKED)[number]

const ObjectBudget = Schema.Struct({
	rowsRead: Schema.Finite,
	rowsWritten: Schema.Finite,
	statements: Schema.Finite,
})
const ScenarioBudget = Schema.Struct({
	objects: Schema.Struct({
		AutomationDO: ObjectBudget,
		AutomationRunDO: ObjectBudget,
		TenantDO: ObjectBudget,
	}),
	totalRpcCalls: Schema.Finite,
	rpcByEdge: Schema.Record(Schema.String, Schema.Finite),
})
const SCENARIOS = ["single_step_run", "delay_run", "parallel_child_run"] as const
type ScenarioName = (typeof SCENARIOS)[number]
const BudgetFile = Schema.Struct({
	schema_version: Schema.Literal(1),
	scenarios: Schema.Struct({
		single_step_run: ScenarioBudget,
		delay_run: ScenarioBudget,
		parallel_child_run: ScenarioBudget,
	}),
})
type BudgetFile = typeof BudgetFile.Type
type ScenarioBudget = typeof ScenarioBudget.Type
const decodeBudgetFile = Schema.decodeUnknownSync(Schema.fromJsonString(BudgetFile))
const BUDGET_FILE_PATH = join(import.meta.dirname, "automation-budget.json")

// The same tolerance as turn-budget.json: alarm and timer jitter only.
const allowedCeiling = (baseline: number): number =>
	baseline === 0 ? 0 : Math.ceil(baseline * 1.1) + 4

// Long enough for each run to finish on its own, short of the 30 s recovery tick.
const SETTLE_MS = 8000
const DELAY_SECONDS = 2

let collector: TurnTelemetryCollector<Tracked>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
let agentId: string
let environmentId: string
const { apiJson, createResource } = piSessionHelpers({
	baseUrl: () => worker.baseUrl,
	agentId: () => agentId,
	environmentId: () => environmentId,
})

beforeAll(async () => {
	collector = await startTurnTelemetryCollector(TRACKED)
	worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
		turnTelemetryUrl: collector.url,
		waitForApply: true,
		fixture: {
			config: "apps/api/test/workerd/AutomationWorkflowRestartFixture.stack.ts",
			stack: "AutomationWorkflowRestartFixture",
			worker: "ApiWorker",
		},
	})
	const [agent, environment] = await Promise.all([
		createResource("/v1/agents", { name: "Automation budget", model: TEST_MODEL }),
		createResource("/v1/environments", { name: "Automation budget environment" }),
	])
	agentId = agent.id
	environmentId = environment.id
}, 480_000)

afterAll(async () => {
	await worker?.stop()
	await collector?.close()
}, 30_000)

const createWorkflow = async (
	name: string,
	start: string,
	nodes: Readonly<Record<string, typeof AutomationNode.Encoded>>,
) => {
	const response = await apiJson<{ readonly id: string }>("/v1/automations", {
		method: "POST",
		headers: { "idempotency-key": crypto.randomUUID() },
		body: {
			name,
			start,
			nodes,
			agent: agentId,
			environment_id: environmentId,
			initial_events: [userMessage("Measure the run")],
		},
	})
	expect(response.status, JSON.stringify(response.body)).toBe(201)
	return response.body.id
}

// Counts everything one run costs from its start request until it has settled, and nothing after:
// the status reads that confirm it finished happen once the snapshot is taken.
const measureRun = async (
	automationId: string,
	settleMs: number,
	result: string,
): Promise<{ readonly runId: string; readonly measured: ScenarioBudget }> => {
	await sleep(1000)
	collector.reset()
	const queued = await apiJson<AutomationRunQueued>(
		`/v1/automations/${automationId}/run_with_input`,
		{ method: "POST", body: { input: { name: "Inventory" } } },
	)
	expect(queued.status, JSON.stringify(queued.body)).toBe(201)
	await sleep(settleMs)
	const snapshot: TurnTelemetrySnapshot<Tracked> = collector.snapshot()
	expect(
		await apiJson<typeof AutomationRunResource.Encoded>(`/v1/automation_runs/${queued.body.id}`),
	).toMatchObject({ status: 200, body: { status: "succeeded", result } })
	const pick = (name: Tracked) => {
		const { rowsRead, rowsWritten, statements } = snapshot.objects[name]
		return { rowsRead, rowsWritten, statements }
	}
	return {
		runId: queued.body.id,
		measured: {
			objects: {
				AutomationDO: pick("AutomationDO"),
				AutomationRunDO: pick("AutomationRunDO"),
				TenantDO: pick("TenantDO"),
			},
			totalRpcCalls: snapshot.totalRpcCalls,
			rpcByEdge: snapshot.rpcByEdge,
		},
	}
}

it(
	"keeps each automation run within its recorded SQLite row and object call budget",
	{ timeout: 180_000, tags: ["acceptance"] },
	async () => {
		const single = await createWorkflow("One step", "done", {
			done: { type: "end", result: "{{trigger.body.name}} done" },
		})
		const delayed = await createWorkflow("Short wait", "hold", {
			hold: { type: "wait", for: DELAY_SECONDS, then: { out: "done" } },
			done: { type: "end", result: "{{trigger.body.name}} waited" },
		})
		const child = await createWorkflow("Child", "done", {
			done: { type: "end", result: "{{trigger.body.name}} checked" },
		})
		const parallel = await createWorkflow("Parallel with a child", "fan", {
			fan: {
				type: "parallel",
				branches: {
					child: { automation_id: child, input: { name: "{{trigger.body.name}}" } },
					inline: { type: "inline", start: "noted" },
				},
				then: { out: "done", error: null },
			},
			noted: { type: "end", result: "noted" },
			done: {
				type: "end",
				result: "{{nodes.fan.output.child.result}} and {{nodes.fan.output.inline.result}}",
			},
		})

		const measured: Record<ScenarioName, ScenarioBudget> = {
			single_step_run: (await measureRun(single, SETTLE_MS, "Inventory done")).measured,
			delay_run: (await measureRun(delayed, DELAY_SECONDS * 1000 + SETTLE_MS, "Inventory waited"))
				.measured,
			parallel_child_run: (await measureRun(parallel, SETTLE_MS, "Inventory checked and noted"))
				.measured,
		}
		const children = await apiJson<ListAutomationRunsResponse>(`/v1/automations/${child}/runs`)
		expect(children.body.data).toMatchObject([{ status: "succeeded" }])

		const report: BudgetFile = { schema_version: 1, scenarios: measured }
		process.stdout.write(`AUTOMATION_BUDGET_JSON=${JSON.stringify(report)}\n`)
		if (process.env.CHECKFU_UPDATE_AUTOMATION_BUDGET === "1") {
			writeFileSync(BUDGET_FILE_PATH, `${JSON.stringify(report, null, "\t")}\n`, "utf8")
			return
		}

		const budget = decodeBudgetFile(readFileSync(BUDGET_FILE_PATH, "utf8"))
		for (const name of SCENARIOS) {
			const actual = measured[name]
			const limit = budget.scenarios[name]
			expect(actual.totalRpcCalls, `${name}: the run made no object calls`).toBeGreaterThan(0)
			expect(
				actual.objects.AutomationRunDO.statements,
				`${name}: AutomationRunDO ran no statements`,
			).toBeGreaterThan(0)
			expect(
				actual.totalRpcCalls,
				`${name}: totalRpcCalls ${actual.totalRpcCalls} exceeded ${limit.totalRpcCalls}\n${JSON.stringify(actual.rpcByEdge, null, 2)}`,
			).toBeLessThanOrEqual(allowedCeiling(limit.totalRpcCalls))
			for (const object of TRACKED) {
				for (const field of ["rowsRead", "rowsWritten", "statements"] as const) {
					expect(
						actual.objects[object][field],
						`${name}.${object}.${field} (${actual.objects[object][field]}) exceeded ${limit.objects[object][field]}`,
					).toBeLessThanOrEqual(allowedCeiling(limit.objects[object][field]))
				}
			}
		}
	},
)
