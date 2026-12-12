import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import type { FakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { makeScriptedOpenAIHandler } from "./ScriptedOpenAIHandler.ts"
import { startTurnTelemetryCollector } from "./TurnTelemetryCollector.ts"
import type {
	TelemetryObjectKey,
	TurnTelemetryCollector,
	TurnTelemetrySnapshot,
} from "./TurnTelemetryCollector.ts"
import { TEST_GITHUB_TOKEN, sleep, startAlchemyDev } from "./WorkerdStack.ts"

const ObjectBudgetSchema = Schema.Struct({
	rowsRead: Schema.Finite,
	rowsWritten: Schema.Finite,
	statements: Schema.Finite,
	kvReads: Schema.Finite,
	kvWrites: Schema.Finite,
})

const ScenarioBudgetSchema = Schema.Struct({
	objects: Schema.Struct({
		SessionDO: ObjectBudgetSchema,
		PiSession: ObjectBudgetSchema,
		TenantDO: ObjectBudgetSchema,
	}),
	totalRpcCalls: Schema.Finite,
	rpcByEdge: Schema.Record(Schema.String, Schema.Finite),
})

const TurnBudgetFileSchema = Schema.Struct({
	schema_version: Schema.Literal(1),
	scenarios: Schema.Struct({
		plain_turn: ScenarioBudgetSchema,
		tool_call_turn: ScenarioBudgetSchema,
	}),
})
type TurnBudgetFile = typeof TurnBudgetFileSchema.Type
const decodeBudgetFile = Schema.decodeUnknownSync(Schema.fromJsonString(TurnBudgetFileSchema))

const BUDGET_FILE_PATH = join(import.meta.dirname, "turn-budget.json")
const TRACKED_OBJECTS: ReadonlyArray<TelemetryObjectKey> = ["SessionDO", "PiSession", "TenantDO"]

// Allow a small integer tolerance (+10% or +4) only for async background ticks / timer jitter,
// while strictly locking exact call counts and row budgets against structural regressions.
const allowedCeiling = (baseline: number): number =>
	baseline === 0 ? 0 : Math.ceil(baseline * 1.1) + 4

describe("real turn SQLite row and object-to-object call budget under workerd", () => {
	let collector: TurnTelemetryCollector
	let fakeOpenAI: FakeOpenAIResponsesServer
	let fakeGitHub: FakeGitHubServer
	let baseUrl: string
	let stopWorker: (() => Promise<void>) | undefined
	let agentId: string
	let environmentId: string

	const { createResource, createSession, replyAfterTurn } = piSessionHelpers({
		baseUrl: () => baseUrl,
		agentId: () => agentId,
		environmentId: () => environmentId,
	})

	beforeAll(async () => {
		collector = await startTurnTelemetryCollector()
		fakeOpenAI = await startFakeOpenAIResponsesServer(makeScriptedOpenAIHandler())
		fakeGitHub = await startFakeGitHubServer([
			{ name: "acme/api", files: { "README.md": "# Acme\n" }, token: TEST_GITHUB_TOKEN },
		])

		const worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, undefined, {
			startupTimeoutMs: 90_000,
			turnTelemetryUrl: collector.url,
			waitForApply: true,
			fixture: {
				config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
				stack: "TurnBudgetFixture",
				worker: "ApiWorker",
			},
		})
		baseUrl = worker.baseUrl
		stopWorker = worker.stop

		const agent = await createResource<{ readonly id: string }>(
			"/v1/agents",
			{
				name: "Turn Budget Agent",
				model: "gpt-4o-mini",
				system: "Follow scripted turn budget directives.",
			},
			{ retryTransient503: true },
		)
		const environment = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Turn Budget Env",
		})
		agentId = agent.id
		environmentId = environment.id
	}, 660_000)

	afterAll(async () => {
		await stopWorker?.()
		await fakeGitHub?.close()
		await fakeOpenAI?.close()
		await collector?.close()
	}, 30_000)

	const runMeasuredScenario = async (
		prompt: string,
		expectedReply: string,
	): Promise<TurnTelemetrySnapshot> => {
		const session = await createSession()
		// Let any async session creation telemetry settle before resetting the turn window.
		await sleep(300)
		collector.reset()

		const reply = await replyAfterTurn(session.id, prompt, 1)
		expect(reply).toContain(expectedReply)

		// Drain microtask-batched waitUntil telemetry posts from all DO isolates.
		await sleep(400)
		return collector.snapshot()
	}

	it(
		"keeps SQLite rows read/written and object-to-object calls within budget for plain and tool-call turns",
		{
			timeout: 180_000,
			tags: ["acceptance"],
		},
		async () => {
			const plain = await runMeasuredScenario("[reply:Plain budget reply]", "Plain budget reply")
			const toolCall = await runMeasuredScenario(
				'[call:write {"path":"/workspace/notes/budget.txt","content":"budget-check"}][reply:Tool budget reply]',
				"Tool budget reply",
			)

			const report: TurnBudgetFile = {
				schema_version: 1,
				scenarios: {
					plain_turn: {
						objects: plain.objects,
						totalRpcCalls: plain.totalRpcCalls,
						rpcByEdge: plain.rpcByEdge,
					},
					tool_call_turn: {
						objects: toolCall.objects,
						totalRpcCalls: toolCall.totalRpcCalls,
						rpcByEdge: toolCall.rpcByEdge,
					},
				},
			}

			process.stdout.write(`TURN_BUDGET_JSON=${JSON.stringify(report)}\n`)

			if (process.env.CHECKFU_UPDATE_TURN_BUDGET === "1") {
				writeFileSync(BUDGET_FILE_PATH, `${JSON.stringify(report, null, "\t")}\n`, "utf8")
				return
			}

			const budget = decodeBudgetFile(readFileSync(BUDGET_FILE_PATH, "utf8"))

			for (const [name, measured, limit] of [
				["plain_turn", plain, budget.scenarios.plain_turn],
				["tool_call_turn", toolCall, budget.scenarios.tool_call_turn],
			] as const) {
				const limitEdgeSum = Object.values(limit.rpcByEdge).reduce((acc, count) => acc + count, 0)
				expect(
					limitEdgeSum,
					`${name}: turn-budget.json sum(rpcByEdge) (${limitEdgeSum}) must equal totalRpcCalls (${limit.totalRpcCalls})`,
				).toBe(limit.totalRpcCalls)
				const measuredEdgeSum = Object.values(measured.rpcByEdge).reduce(
					(acc, count) => acc + count,
					0,
				)
				expect(
					measuredEdgeSum,
					`${name}: measured sum(rpcByEdge) (${measuredEdgeSum}) must equal totalRpcCalls (${measured.totalRpcCalls})`,
				).toBe(measured.totalRpcCalls)
				expect(
					measured.rpcByEdge["ApiWorker->TenantDO.recordListingRows"] ?? 0,
					`${name}: turn hot path must not issue synchronous TenantDO.recordListingRows (SessionDO outbox owns it)`,
				).toBe(0)
				expect(
					measured.rpcByEdge["ApiWorker->TenantDO.recordUsageLedgerRow"] ?? 0,
					`${name}: turn hot path must not issue synchronous TenantDO.recordUsageLedgerRow (SessionDO outbox owns it)`,
				).toBe(0)

				// Sanity check: real telemetry must actually record rows and calls (never silent zeros).
				expect(measured.totalRpcCalls, `${name}: totalRpcCalls must be > 0`).toBeGreaterThan(0)
				expect(
					measured.objects.SessionDO.statements,
					`${name}: SessionDO statements must be > 0`,
				).toBeGreaterThan(0)
				expect(
					measured.objects.PiSession.statements + measured.objects.PiSession.kvWrites,
					`${name}: PiSession SQL/KV activity must be > 0`,
				).toBeGreaterThan(0)
				expect(
					measured.objects.TenantDO.statements,
					`${name}: TenantDO statements must be > 0`,
				).toBeGreaterThan(0)

				// Strict ceiling on object-to-object RPC calls (no hidden call growth).
				expect(
					measured.totalRpcCalls,
					`${name}: totalRpcCalls ${measured.totalRpcCalls} exceeded budget ${limit.totalRpcCalls}\nActual edges: ${JSON.stringify(measured.rpcByEdge, null, 2)}`,
				).toBeLessThanOrEqual(allowedCeiling(limit.totalRpcCalls))

				for (const obj of TRACKED_OBJECTS) {
					const actual = measured.objects[obj]
					const cap = limit.objects[obj]
					expect(
						actual.rowsRead,
						`${name}.${obj}.rowsRead (${actual.rowsRead}) exceeded budget (${cap.rowsRead})`,
					).toBeLessThanOrEqual(allowedCeiling(cap.rowsRead))
					expect(
						actual.rowsWritten,
						`${name}.${obj}.rowsWritten (${actual.rowsWritten}) exceeded budget (${cap.rowsWritten})`,
					).toBeLessThanOrEqual(allowedCeiling(cap.rowsWritten))
					expect(
						actual.statements,
						`${name}.${obj}.statements (${actual.statements}) exceeded budget (${cap.statements})`,
					).toBeLessThanOrEqual(allowedCeiling(cap.statements))
				}
			}
		},
	)
})
