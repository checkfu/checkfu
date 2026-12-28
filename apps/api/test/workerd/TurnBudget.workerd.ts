import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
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
	TurnObjectKey,
	TurnTelemetryCollector,
	TurnTelemetrySnapshot,
} from "./TurnTelemetryCollector.ts"
import {
	AUTH_HEADERS,
	TEST_GITHUB_TOKEN,
	loggedAbout,
	sleep,
	startAlchemyDev,
} from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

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
		turn_50: ScenarioBudgetSchema,
		turn_50_evicted: ScenarioBudgetSchema,
	}),
})
type TurnBudgetFile = typeof TurnBudgetFileSchema.Type
const decodeBudgetFile = Schema.decodeUnknownSync(Schema.fromJsonString(TurnBudgetFileSchema))

const AgentMessageDataSchema = Schema.Struct({
	content: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
})
const decodeAgentMessageData = Schema.decodeUnknownSync(
	Schema.fromJsonString(AgentMessageDataSchema),
)

const SseEventPayloadSchema = Schema.Struct({
	id: Schema.optionalKey(Schema.String),
	processed_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
	start_event_id: Schema.optionalKey(Schema.String),
})
type SseEventPayload = typeof SseEventPayloadSchema.Type
const decodeSseEventPayload = Schema.decodeUnknownSync(Schema.fromJsonString(SseEventPayloadSchema))

const BUDGET_FILE_PATH = join(import.meta.dirname, "turn-budget.json")
const TRACKED_OBJECTS: ReadonlyArray<TurnObjectKey> = ["SessionDO", "PiSession", "TenantDO"]

// Allow a small integer tolerance (+10% or +4) only for async background ticks / timer jitter,
// while strictly locking exact call counts and row budgets against structural regressions.
const allowedCeiling = (baseline: number): number =>
	baseline === 0 ? 0 : Math.ceil(baseline * 1.1) + 4

describe("real turn SQLite row and object-to-object call budget under workerd", () => {
	const profile = process.env["CHECKFU_TURN_PROFILE"] === "1"
	const provider: Array<{ received: number; finished: number }> = []
	let collector: TurnTelemetryCollector
	let fakeOpenAI: FakeOpenAIResponsesServer
	let fakeGitHub: FakeGitHubServer
	let baseUrl: string
	let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
	let agentId: string
	let environmentId: string

	const { apiFetch, apiJson, createResource, createSession, outputsAt } = piSessionHelpers({
		baseUrl: () => baseUrl,
		agentId: () => agentId,
		environmentId: () => environmentId,
	})

	beforeAll(async () => {
		collector = await startTurnTelemetryCollector()
		fakeOpenAI = await startFakeOpenAIResponsesServer(
			makeScriptedOpenAIHandler(),
			profile
				? (received, finished) => {
						provider.push({ received, finished })
					}
				: undefined,
		)
		fakeGitHub = await startFakeGitHubServer([
			{ name: "acme/api", files: { "README.md": "# Acme\n" }, token: TEST_GITHUB_TOKEN },
		])

		await startWorker(undefined)

		const agent = await createResource<{ readonly id: string }>(
			"/v1/agents",
			{
				name: "Turn Budget Agent",
				model: TEST_MODEL,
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
		await worker?.stop()
		await fakeGitHub?.close()
		await fakeOpenAI?.close()
		await collector?.close()
	}, 30_000)

	const startWorker = async (stage: string | undefined) => {
		worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, stage, {
			turnTelemetryUrl: profile ? collector.url + "?profile=1" : collector.url,
			waitForApply: true,
			...(profile
				? {}
				: {
						fixture: {
							config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
							stack: "TurnBudgetFixture",
							worker: "ApiWorker",
						},
					}),
		})
		baseUrl = worker.baseUrl
	}

	const runMeasuredTurnOn = async (
		sessionId: string,
		prompt: string,
		expectedReply: string,
		afterEventId?: string,
		{
			headers = AUTH_HEADERS,
			sibling,
			observe,
		}: {
			readonly headers?: Readonly<Record<string, string>>
			readonly sibling?: () => Promise<number>
			readonly observe?: (event: string) => void
		} = {},
	): Promise<{
		readonly elapsed: number
		readonly siblingReads: number
		readonly snapshot: TurnTelemetrySnapshot
		readonly lastEventId: string | undefined
	}> => {
		// Let any async session creation or prior turn telemetry settle before resetting the turn window.
		await sleep(300)
		collector.reset()

		// Stream committed turn events live over SSE so measurement is independent of runner polling speed.
		const abort = new AbortController()
		const streamRes = await fetch(`${baseUrl}/v1/sessions/${sessionId}/events/stream`, {
			headers: {
				...headers,
				...(afterEventId === undefined ? {} : { "last-event-id": afterEventId }),
			},
			signal: abort.signal,
		})
		expect(streamRes.status).toBe(200)
		const reader = streamRes.body?.getReader()
		if (reader === undefined) {
			throw new Error("Expected readable SSE response body")
		}

		const started = performance.now()
		let stop = false
		let siblingReads = 0
		const background = (async () => {
			while (!stop && sibling !== undefined) {
				const at = performance.now()
				await sibling()
				siblingReads++
				await sleep(Math.max(0, 250 - (performance.now() - at)))
			}
		})()
		let elapsed: number
		let reply = ""
		let lastEventId: string | undefined
		try {
			observe?.("send")
			const sent = await apiJson(`/v1/sessions/${sessionId}/events`, {
				method: "POST",
				headers,
				body: {
					events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }],
				},
			})
			expect(sent.status).toBe(200)

			const decoder = new TextDecoder()
			let buffer = ""
			let settled = false
			const deadline = Date.now() + 30_000
			while (!settled && Date.now() < deadline) {
				const boundary = buffer.indexOf("\n\n")
				if (boundary >= 0) {
					const block = buffer.slice(0, boundary)
					buffer = buffer.slice(boundary + 2)
					const lines = block.split("\n")
					const id = lines.find((line) => line.startsWith("id: "))?.slice("id: ".length)
					if (id !== undefined) {
						lastEventId = id
					}
					const event = lines.find((line) => line.startsWith("event: "))?.slice("event: ".length)
					const data = lines
						.filter((line) => line.startsWith("data: "))
						.map((line) => line.slice("data: ".length))
						.join("\n")
					if (event) {
						observe?.(event)
					}
					if (event === "agent.message" && data.length > 0) {
						const decoded = decodeAgentMessageData(data)
						reply += decoded.content.map((part) => part.text ?? "").join("")
					}
					if (event === "session.status_idle") {
						settled = true
						break
					}
					continue
				}
				const chunk = await reader.read()
				if (chunk.done) {
					break
				}
				buffer += decoder.decode(chunk.value, { stream: true })
			}
			expect(settled).toBe(true)
			expect(reply).toContain(expectedReply)
		} finally {
			await reader.cancel().catch(() => {})
			abort.abort()
			stop = true
			elapsed = performance.now() - started
			await background
		}

		// Drain microtask-batched waitUntil telemetry posts from all DO isolates.

		await sleep(400)
		return { snapshot: collector.snapshot(), lastEventId, elapsed, siblingReads }
	}

	const createProbeResource = async (
		path: string,
		body: unknown,
		headers?: Record<string, string>,
	) => {
		const reply = await apiJson<{ id: string; secret?: string }>(path, {
			method: "POST",
			body,
			...(headers === undefined ? {} : { headers }),
		})
		expect(reply.status).toBe(201)
		return reply.body
	}
	const setupDirectoryProbe = async (name: string) => {
		const workspace = await createProbeResource("/v1/workspaces", { name })
		const scope = { [WORKSPACE_HEADER]: workspace.id }
		const key = await createProbeResource("/v1/api_keys", {
			workspace_id: workspace.id,
			name: "Tenant read",
		})
		if (!key.secret) {
			throw new Error("No key secret returned")
		}
		const headers = { authorization: `Bearer ${key.secret}`, ...scope }
		const agent = await createProbeResource("/v1/agents", { name, model: TEST_MODEL }, scope)
		const environment = await createProbeResource("/v1/environments", { name }, scope)
		const session = () =>
			createProbeResource(
				"/v1/sessions",
				{ agent: agent.id, environment_id: environment.id },
				scope,
			)
		const read = async () => {
			const started = performance.now()
			const response = await apiJson(`/v1/agents/${agent.id}`, { headers })
			expect(response.status).toBe(200)
			return performance.now() - started
		}
		return { read, session, headers }
	}
	it(
		"distinguishes directory and tenant latency across paired independent reads and turns",
		{ timeout: 150_000 },
		async () => {
			const primary = await setupDirectoryProbe("Primary")
			const other = await setupDirectoryProbe("Sibling")
			await Promise.all([primary.read(), other.read()])
			const windows: Array<{
				busy: boolean
				operation: string
				times: Array<number>
				siblingReads: number
				calls: TurnTelemetrySnapshot["rpcCalls"]
			}> = []
			for (const busy of [false, true, true, false]) {
				await sleep(300)
				collector.reset()
				const times: Array<number> = []
				const reads = 10
				const started = performance.now()
				for (let i = 0; i < reads; i++) {
					await sleep(Math.max(0, started + 250 * i - performance.now()))
					const [duration] = await Promise.all([primary.read(), busy ? other.read() : undefined])
					times.push(duration)
				}
				await sleep(400)
				const calls = collector.snapshot().rpcCalls.filter((call) => call.tenant !== undefined)
				expect(
					calls.filter(
						(call) => call.tenant?.role === "directory" && call.method === "getNamedApiKeyByHash",
					).length,
				).toBe(reads * (busy ? 2 : 1))
				expect(
					calls.some((call) => call.tenant?.role === "tenant" && call.method === "getAgentV2"),
				).toBe(true)
				windows.push({ busy, operation: "read", times, siblingReads: busy ? reads : 0, calls })
				const session = await primary.session()
				const turn = await runMeasuredTurnOn(
					session.id,
					"[reply:Directory probe]",
					"Directory probe",
					undefined,
					{ headers: primary.headers, ...(busy ? { sibling: other.read } : {}) },
				)
				const turnCalls = turn.snapshot.rpcCalls.filter((call) => call.tenant !== undefined)
				expect(turnCalls.some((call) => call.tenant?.role === "directory")).toBe(true)
				expect(
					turnCalls.some(
						(call) => call.tenant?.role === "tenant" && call.method === "readTurnContext",
					),
				).toBe(true)
				windows.push({
					busy,
					operation: "turn",
					times: [turn.elapsed],
					siblingReads: turn.siblingReads,
					calls: turnCalls,
				})
			}
			if (process.env.CHECKFU_DIRECTORY_MEASUREMENTS !== undefined) {
				writeFileSync(process.env.CHECKFU_DIRECTORY_MEASUREMENTS, JSON.stringify(windows))
			}
		},
	)
	if (profile) {
		it(
			"measures first observed turn phases with one controlled command",
			{ timeout: 1_200_000, tags: ["acceptance"] },
			async () => {
				let completed = 0
				const sample = async (mode: string, id: string, cursor?: string) => {
					const start = worker?.logs.length ?? 0
					provider.length = 0
					let setup: ReturnType<TurnTelemetryCollector["takeActivations"]> = []
					const times = new Map<string, number>()
					const turn = await runMeasuredTurnOn(
						id,
						'[call:bash {"command":"echo $((73*89))"}][reply:Done]',
						"Done",
						cursor,
						{
							observe: (event) => {
								if (event === "send") {
									setup = collector.takeActivations()
								}
								if (!times.has(event)) {
									times.set(event, performance.now())
								}
							},
						},
					)
					expect(fakeOpenAI.requests.at(-1)?.toolOutputs.join("")).toContain("6497")
					const first = provider[0]
					const sent = times.get("send")
					const tool = times.get("agent.tool_use")
					const result = times.get("agent.tool_result")
					if (!first || provider.length !== 2 || !sent || !tool || !result) {
						throw new Error("Incomplete timing sample for " + mode)
					}
					const logs = worker?.logs.slice(start).join("") ?? ""
					const machine = logs.includes("workspace.machine.started")
						? "started"
						: logs.includes("workspace.machine.restored")
							? "restored"
							: "no start observed"
					const trace = {
						mode,
						machine,
						setup,
						activations: collector.takeActivations(),
						modelMs: first.received - sent,
						providerMs: first.finished - first.received,
						toolMs: tool - sent,
						resultMs: result - sent,
						rpc: turn.snapshot.rpcByEdge,
						tenantCalls: turn.snapshot.rpcCalls.filter((call) => call.tenant !== undefined),
					}
					completed++
					process.stdout.write("TURN_PROFILE=" + JSON.stringify(trace) + "\n")
					return turn.lastEventId
				}
				const sessions: Array<{ id: string; cursor: string | undefined }> = []
				let windowStart = worker?.logs.length ?? 0
				for (let i = 0; i < 3; i++) {
					const { id } = await createSession()
					const first = await sample("fresh", id)
					sessions.push({ id, cursor: await sample("warm", id, first) })
				}
				for (const restart of [false, true, true]) {
					// A process restart while a machine is awake produces a replacement notice instead of running the command.
					await expect
						.poll(
							() => {
								const logs = worker?.logs.slice(windowStart) ?? []
								return sessions.every(({ id }) => loggedAbout(logs, "Machine asleep", id))
							},
							{ timeout: 180_000, interval: 250 },
						)
						.toBe(true)
					if (!restart) {
						windowStart = worker?.logs.length ?? 0
						for (const session of sessions) {
							session.cursor = await sample("asleep", session.id, session.cursor)
						}
						continue
					}
					windowStart = 0
					const stage = worker?.stage
					await worker?.halt()
					const started = performance.now()
					await startWorker(stage)
					process.stdout.write("STACK_READY_MS=" + String(performance.now() - started) + "\n")
					for (const [i, session] of sessions.entries()) {
						session.cursor = await sample(
							i === 0 ? "first after restart" : "evicted",
							session.id,
							session.cursor,
						)
					}
				}
				expect(completed).toBe(15)
			},
		)
	}
	const runMeasuredScenario = async (
		prompt: string,
		expectedReply: string,
	): Promise<TurnTelemetrySnapshot> => {
		const session = await createSession()
		return (await runMeasuredTurnOn(session.id, prompt, expectedReply)).snapshot
	}

	it(
		"keeps SQLite rows read/written and object-to-object calls within budget for plain and tool-call turns",
		{
			timeout: 420_000,
			tags: ["acceptance"],
		},
		async () => {
			const plain = await runMeasuredScenario("[reply:Plain budget reply]", "Plain budget reply")
			// Let plain_turn's 3s async SessionDO outbox alarm fire before tool_call_turn resets telemetry.
			await sleep(3200)
			const toolCall = await runMeasuredScenario(
				'[call:write {"path":"/workspace/notes/budget.txt","content":"budget-check"}][reply:Tool budget reply]',
				"Tool budget reply",
			)
			// The fiftieth turn of one session costs what a first turn costs: no read, write or call
			// grows with the session's history.
			const long = await createSession()
			let lastEventId: string | undefined
			let fiftieth: TurnTelemetrySnapshot | undefined
			for (let turn = 1; turn <= 50; turn += 1) {
				if (turn === 50) {
					// Let the earlier turns' outbox flush land before the measured window opens.
					await sleep(3200)
				}
				const measured = await runMeasuredTurnOn(
					long.id,
					`[reply:Long session reply ${turn}]`,
					`Long session reply ${turn}`,
					lastEventId,
				)
				lastEventId = measured.lastEventId
				fiftieth = measured.snapshot
			}
			if (fiftieth === undefined) {
				throw new Error("The fiftieth turn was not measured.")
			}
			// After every object is evicted, a turn still costs the same at turn 51 as at turn 2: waking
			// a session's objects reads no more of a long history than of a short one.
			const short = await createSession()
			const shortFirst = await runMeasuredTurnOn(
				short.id,
				"[reply:Short session reply 1]",
				"Short session reply 1",
			)
			await sleep(3200)
			const stage = worker?.stage
			await worker?.halt()
			await startWorker(stage)
			const shortEvicted = (
				await runMeasuredTurnOn(
					short.id,
					"[reply:Short session reply 2]",
					"Short session reply 2",
					shortFirst.lastEventId,
				)
			).snapshot
			const evicted = (
				await runMeasuredTurnOn(
					long.id,
					"[reply:Long session reply 51]",
					"Long session reply 51",
					lastEventId,
				)
			).snapshot
			expect(
				evicted.objects.SessionDO.rowsRead,
				`SessionDO: an evicted turn 51 read ${evicted.objects.SessionDO.rowsRead} rows, an evicted turn 2 ${shortEvicted.objects.SessionDO.rowsRead}`,
			).toBeLessThanOrEqual(allowedCeiling(shortEvicted.objects.SessionDO.rowsRead))
			// PiSession wakes by walking the conversation back to its last compaction for the model's
			// context: a user entry and a reply per earlier turn, and nothing else that grows.
			const contextEntries = 2 * (51 - 2)
			expect(
				evicted.objects.PiSession.rowsRead - shortEvicted.objects.PiSession.rowsRead,
				`PiSession: an evicted turn 51 read ${evicted.objects.PiSession.rowsRead} rows, an evicted turn 2 ${shortEvicted.objects.PiSession.rowsRead}`,
			).toBeLessThanOrEqual(contextEntries + 4)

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
					turn_50: {
						objects: fiftieth.objects,
						totalRpcCalls: fiftieth.totalRpcCalls,
						rpcByEdge: fiftieth.rpcByEdge,
					},
					turn_50_evicted: {
						objects: evicted.objects,
						totalRpcCalls: evicted.totalRpcCalls,
						rpcByEdge: evicted.rpcByEdge,
					},
				},
			}

			process.stdout.write(`TURN_BUDGET_JSON=${JSON.stringify(report)}\n`)

			if (process.env.CHECKFU_UPDATE_TURN_BUDGET === "1") {
				writeFileSync(BUDGET_FILE_PATH, `${JSON.stringify(report, null, "\t")}\n`, "utf8")
				return
			}

			const budget = decodeBudgetFile(readFileSync(BUDGET_FILE_PATH, "utf8"))

			const withinBudget = (
				name: string,
				measured: TurnTelemetrySnapshot,
				limit: TurnBudgetFile["scenarios"]["plain_turn"],
			) => {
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
					expect(
						actual.kvReads,
						`${name}.${obj}.kvReads (${actual.kvReads}) exceeded budget (${cap.kvReads})`,
					).toBeLessThanOrEqual(allowedCeiling(cap.kvReads))
					expect(
						actual.kvWrites,
						`${name}.${obj}.kvWrites (${actual.kvWrites}) exceeded budget (${cap.kvWrites})`,
					).toBeLessThanOrEqual(allowedCeiling(cap.kvWrites))
				}
			}
			withinBudget("turn_50_evicted", evicted, budget.scenarios.turn_50_evicted)

			for (const [name, measured, limit] of [
				["plain_turn", plain, budget.scenarios.plain_turn],
				["tool_call_turn", toolCall, budget.scenarios.tool_call_turn],
				["turn_50", fiftieth, budget.scenarios.turn_50],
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
					`${name}: turn hot path must not issue synchronous ApiWorker->TenantDO.recordListingRows (SessionDO outbox owns it)`,
				).toBe(0)
				expect(
					measured.rpcByEdge["ApiWorker->TenantDO.recordUsageSettlement"] ?? 0,
					`${name}: turn hot path must not issue synchronous ApiWorker->TenantDO.recordUsageSettlement (SessionDO outbox owns it)`,
				).toBe(0)
				expect(
					measured.rpcByEdge["SessionDO->TenantDO.recordListingRows"] ?? 0,
					`${name}: turn hot path must not issue synchronous SessionDO->TenantDO.recordListingRows (SessionDO outbox owns it)`,
				).toBe(0)
				expect(
					measured.rpcByEdge["SessionDO->TenantDO.recordUsageSettlement"] ?? 0,
					`${name}: turn hot path must not issue synchronous SessionDO->TenantDO.recordUsageSettlement (SessionDO outbox owns it)`,
				).toBe(0)

				// PR 7 read-folding invariants: TenantDO turn-start reads and budget settlement stay folded,
				// and eliminated directory / queue / SSE metadata RPC edges stay strictly at zero.
				expect(
					measured.rpcByEdge["SessionDO->TenantDO.readTurnContext"] ?? 0,
					`${name}: turn start must fold workspace/agent/environment/webhook reads into 1 readTurnContext RPC`,
				).toBe(1)
				expect(
					measured.rpcByEdge["SessionDO->TenantDO.settleWorkspaceBudgets"] ?? 0,
					`${name}: per-request budget settlement must use settleWorkspaceBudgets`,
				).toBe(name === "tool_call_turn" ? 2 : 1)
				for (const eliminatedEdge of [
					"SessionDO->TenantDO.getWorkspace",
					"SessionDO->TenantDO.getAgentVersionV2",
					"SessionDO->TenantDO.getEnvironmentV2",
					"SessionDO->TenantDO.lookupAgentWorkspace",
					"SessionDO->TenantDO.lookupEnvironmentWorkspace",
					"SessionDO->TenantDO.lookupSessionDirectory",
					"SessionDO->TenantDO.getMatchingActiveBudgetIds",
					"SessionDO->TenantDO.isRunawayOverWorkspaceBudget",
					"SessionDO->TenantDO.recordWorkspaceBudgetSpend",
					"ApiWorker->SessionDO.getLatestSeq",
					"ApiWorker->SessionDO.listEvents",
				]) {
					expect(
						measured.rpcByEdge[eliminatedEdge] ?? 0,
						`${name}: eliminated RPC edge ${eliminatedEdge} must stay at 0`,
					).toBe(0)
				}
				expect(
					measured.rpcByEdge["ApiWorker->SessionDO.getSnapshot"] ?? 0,
					`${name}: sendEvents + streamEvents must issue exactly 2 ApiWorker->SessionDO.getSnapshot RPCs`,
				).toBe(2)

				// PR 12C fast-path invariants: fresh turns skip initial recoverTurn, and Turn 1 zero-tool skips checkpointWorkspace.
				expect(
					measured.rpcByEdge["SessionDO->SessionHostWorker.recoverTurn"] ?? 0,
					`${name}: fresh turn must skip initial SessionDO->SessionHostWorker.recoverTurn`,
				).toBe(0)
				expect(
					measured.rpcByEdge["SessionHostWorker->PiSession.recoverTurn"] ?? 0,
					`${name}: fresh turn must skip initial SessionHostWorker->PiSession.recoverTurn`,
				).toBe(0)
				// Only a first turn without tool calls has no workspace changes to checkpoint.
				const expectedCheckpoints = name === "plain_turn" ? 0 : 1
				expect(
					measured.rpcByEdge["SessionDO->SessionHostWorker.checkpointWorkspace"] ?? 0,
					`${name}: expected ${expectedCheckpoints} SessionDO->SessionHostWorker.checkpointWorkspace RPC(s)`,
				).toBe(expectedCheckpoints)
				expect(
					measured.rpcByEdge["SessionHostWorker->SessionWorkspace.checkpoint"] ?? 0,
					`${name}: expected ${expectedCheckpoints} SessionHostWorker->SessionWorkspace.checkpoint RPC(s)`,
				).toBe(expectedCheckpoints)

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

				withinBudget(name, measured, limit)
			}
		},
	)

	it(
		"streams committed events live from SessionDO to ApiWorker SSE without deadlocking idle sessions",
		{ timeout: 60_000 },
		async () => {
			const session = await createSession()
			const streamPath = `/v1/sessions/${session.id}/events/stream`

			const openStream = async (lastEventId?: string) => {
				const res = await fetch(`${baseUrl}${streamPath}`, {
					headers: {
						...AUTH_HEADERS,
						...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }),
					},
				})
				const reader = res.body?.getReader()
				const decoder = new TextDecoder()
				let buffer = ""
				const next = async (): Promise<{
					id: string
					event: string
					data: SseEventPayload
				} | null> => {
					while (reader !== undefined) {
						const boundary = buffer.indexOf("\n\n")
						if (boundary >= 0) {
							const block = buffer.slice(0, boundary)
							buffer = buffer.slice(boundary + 2)
							const lines = block.split("\n")
							const field = (name: string) =>
								lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2)
							const id = field("id")
							const event = field("event")
							const rawData = lines
								.filter((line) => line.startsWith("data: "))
								.map((line) => line.slice("data: ".length))
								.join("\n")
							if (id !== undefined && event !== undefined) {
								const data: SseEventPayload =
									rawData.length > 0 ? decodeSseEventPayload(rawData) : {}
								return { id, event, data }
							}
							continue
						}
						const chunk = await reader.read()
						if (chunk.done) {
							return null
						}
						buffer += decoder.decode(chunk.value, { stream: true })
					}
					return null
				}
				const until = async (type: string, timeoutMs = 15_000) => {
					const frames: Array<{ id: string; event: string; data: SseEventPayload }> = []
					const read = (async () => {
						for (;;) {
							const frame = await next()
							if (frame === null) {
								throw new Error(`SSE ended before ${type}: ${JSON.stringify(frames)}`)
							}
							frames.push(frame)
							if (frame.event === type) {
								return frames
							}
						}
					})()
					return Promise.race([
						read,
						sleep(timeoutMs).then(() => {
							throw new Error(`Timed out waiting for ${type}: ${JSON.stringify(frames)}`)
						}),
					])
				}
				return { res, next, until, cancel: () => reader?.cancel() }
			}

			// Idle session must return 200 headers immediately without blocking on SessionDO.subscribeEvents().
			const live = await openStream()
			expect(live.res.status).toBe(200)
			expect(live.res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8")
			await sleep(250)

			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: {
					events: [
						{ type: "user.message", content: [{ type: "text", text: "[reply:Streamed.]" }] },
					],
				},
			})
			expect(sent.status).toBe(200)

			const turn = await live.until("session.status_idle")
			expect(turn.map((frame) => frame.event)).toEqual([
				"user.message",
				"session.status_running",
				"span.model_request_start",
				"agent.message",
				"span.model_request_end",
				"session.status_idle",
			])
			expect(turn.map((frame) => Number(frame.id))).toEqual([1, 2, 3, 4, 5, 6])
			const liveUser = turn.find((frame) => frame.event === "user.message")
			const liveStart = turn.find((frame) => frame.event === "span.model_request_start")
			const liveEnd = turn.find((frame) => frame.event === "span.model_request_end")
			expect(liveUser?.data.processed_at).toBeNull()
			expect(typeof liveStart?.data.id).toBe("string")
			expect(liveEnd?.data.start_event_id).toBe(liveStart?.data.id)
			await live.cancel()

			// Catch-up stream from seq 0 hydrates user.message.processed_at from headState and
			// span.model_request_end.start_event_id from the per-stream start-event map (0 getLatestSeq/getDetails).
			collector.reset()
			const catchUp = await openStream()
			expect(catchUp.res.status).toBe(200)
			const catchUpFrames = await catchUp.until("session.status_idle")
			expect(catchUpFrames.map((frame) => frame.id)).toEqual(["1", "2", "3", "4", "5", "6"])
			const catchUpUser = catchUpFrames.find((frame) => frame.event === "user.message")
			const catchUpEnd = catchUpFrames.find((frame) => frame.event === "span.model_request_end")
			expect(typeof catchUpUser?.data.processed_at).toBe("string")
			expect(catchUpEnd?.data.start_event_id).toBe(liveStart?.data.id)
			await catchUp.cancel()
			await sleep(250)
			const catchUpSnapshot = collector.snapshot()
			expect(catchUpSnapshot.rpcByEdge["ApiWorker->SessionDO.getLatestSeq"] ?? 0).toBe(0)
			expect(catchUpSnapshot.rpcByEdge["ApiWorker->SessionDO.getDetails"] ?? 0).toBe(0)
			expect(catchUpSnapshot.rpcByEdge["ApiWorker->SessionDO.listEvents"] ?? 0).toBe(1)

			// Resuming after span.model_request_start misses the per-stream Map and still hydrates via fallback listEvents.
			collector.reset()
			const resumedAfterStart = await openStream("3")
			expect(resumedAfterStart.res.status).toBe(200)
			const afterStartFrames = await resumedAfterStart.until("session.status_idle")
			expect(afterStartFrames.map((frame) => frame.id)).toEqual(["4", "5", "6"])
			expect(
				afterStartFrames.find((frame) => frame.event === "span.model_request_end")?.data
					.start_event_id,
			).toBe(liveStart?.data.id)
			await resumedAfterStart.cancel()
			await sleep(250)
			const resumedSnapshot = collector.snapshot()
			expect(resumedSnapshot.rpcByEdge["ApiWorker->SessionDO.getLatestSeq"] ?? 0).toBe(0)
			expect(resumedSnapshot.rpcByEdge["ApiWorker->SessionDO.getDetails"] ?? 0).toBe(0)
			expect(resumedSnapshot.rpcByEdge["ApiWorker->SessionDO.listEvents"] ?? 0).toBe(2)

			const resumed = await openStream("2")
			expect(resumed.res.status).toBe(200)
			const rest = await resumed.until("session.status_idle")
			expect(rest.map((frame) => frame.id)).toEqual(["3", "4", "5", "6"])

			const ahead = await openStream("100")
			expect(ahead.res.status).toBe(200)

			const archiveRes = await apiFetch(`/v1/sessions/${session.id}/archive`, { method: "POST" })
			expect([200, 202]).toContain(archiveRes.status)
			const ending = await resumed.until("session.archived")
			expect(ending.at(-1)?.event).toBe("session.archived")
			expect(await resumed.next()).toBeNull()
			expect(
				await Promise.race([ahead.next(), sleep(15_000).then(() => "still open after archive")]),
			).toBeNull()

			const caughtUp = await openStream(ending.at(-1)?.id)
			expect(caughtUp.res.status).toBe(204)

			// Verify concurrent SSE subscribers on one SessionDO isolate independently when one disconnects.
			const concurrentSession = await createSession()
			const openConcurrent = async () => {
				const res = await fetch(`${baseUrl}/v1/sessions/${concurrentSession.id}/events/stream`, {
					headers: AUTH_HEADERS,
				})
				const reader = res.body?.getReader()
				const decoder = new TextDecoder()
				let buf = ""
				const readUntil = async (type: string) => {
					const types: Array<string> = []
					const deadline = Date.now() + 15_000
					while (reader !== undefined && Date.now() < deadline) {
						const sep = buf.indexOf("\n\n")
						if (sep >= 0) {
							const block = buf.slice(0, sep)
							buf = buf.slice(sep + 2)
							const ev = block
								.split("\n")
								.find((line) => line.startsWith("event: "))
								?.slice("event: ".length)
							if (ev !== undefined) {
								types.push(ev)
								if (ev === type) {
									return types
								}
							}
							continue
						}
						const part = await reader.read()
						if (part.done) {
							break
						}
						buf += decoder.decode(part.value, { stream: true })
					}
					throw new Error(`Timed out waiting for ${type}: ${JSON.stringify(types)}`)
				}
				return { res, readUntil, cancel: () => reader?.cancel() }
			}

			const subA = await openConcurrent()
			const subB = await openConcurrent()
			expect(subA.res.status).toBe(200)
			expect(subB.res.status).toBe(200)
			await subA.cancel()

			const sentConcurrent = await apiJson(`/v1/sessions/${concurrentSession.id}/events`, {
				method: "POST",
				body: {
					events: [
						{ type: "user.message", content: [{ type: "text", text: "[reply:Concurrent.]" }] },
					],
				},
			})
			expect(sentConcurrent.status).toBe(200)
			const receivedB = await subB.readUntil("session.status_idle")
			expect(receivedB).toEqual([
				"user.message",
				"session.status_running",
				"span.model_request_start",
				"agent.message",
				"span.model_request_end",
				"session.status_idle",
			])
			await subB.cancel()
		},
	)

	it(
		"enforces non-default workspace admission and atomically debits workspace budgets via folded TenantDO RPCs",
		{ timeout: 60_000 },
		async () => {
			const wsCreated = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Turn Fold Non-Default" },
			})
			expect(wsCreated.status).toBe(201)
			const wsId = wsCreated.body.id
			const wsHeaders = { [WORKSPACE_HEADER]: wsId }

			const wsAgent = await apiJson<{ readonly id: string }>("/v1/agents", {
				method: "POST",
				headers: wsHeaders,
				body: {
					name: "Non-Default Fold Agent",
					model: TEST_MODEL,
					system: "Follow scripted directives.",
				},
			})
			expect(wsAgent.status).toBe(201)

			const wsEnv = await apiJson<{ readonly id: string }>("/v1/environments", {
				method: "POST",
				headers: wsHeaders,
				body: { name: "Non-Default Fold Env" },
			})
			expect(wsEnv.status).toBe(201)

			const wsSession = await apiJson<{ readonly id: string }>("/v1/sessions", {
				method: "POST",
				headers: wsHeaders,
				body: { agent: wsAgent.body.id, environment_id: wsEnv.body.id },
			})
			expect(wsSession.status).toBe(201)

			const otherAgent = await apiJson<{ readonly id: string }>("/v1/agents", {
				method: "POST",
				headers: wsHeaders,
				body: {
					name: "Non-Default Unrelated Agent",
					model: TEST_MODEL,
					system: "Unused.",
				},
			})
			expect(otherAgent.status).toBe(201)

			const wsBudget = await apiJson<{ readonly id: string; readonly spent_units: number }>(
				"/v1/budgets",
				{
					method: "POST",
					headers: wsHeaders,
					body: {
						name: "Non-Default Token Cap",
						scope_kind: "workspace",
						metric: "total_tokens",
						window_kind: "daily",
						soft_limit: 50_000,
						hard_limit: 100_000,
						action: "block",
					},
				},
			)
			expect(wsBudget.status).toBe(201)
			expect(wsBudget.body.spent_units).toBe(0)

			const matchingAgentBudget = await apiJson<{
				readonly id: string
				readonly spent_units: number
			}>("/v1/budgets", {
				method: "POST",
				headers: wsHeaders,
				body: {
					name: "Matching Agent Token Cap",
					scope_kind: "agent",
					scope_resource_id: wsAgent.body.id,
					metric: "total_tokens",
					window_kind: "daily",
					soft_limit: 50_000,
					hard_limit: 100_000,
					action: "alert",
				},
			})
			expect(matchingAgentBudget.status).toBe(201)

			const otherAgentBudget = await apiJson<{ readonly id: string; readonly spent_units: number }>(
				"/v1/budgets",
				{
					method: "POST",
					headers: wsHeaders,
					body: {
						name: "Unrelated Agent Token Cap",
						scope_kind: "agent",
						scope_resource_id: otherAgent.body.id,
						metric: "total_tokens",
						window_kind: "daily",
						soft_limit: 50_000,
						hard_limit: 100_000,
						action: "block",
					},
				},
			)
			expect(otherAgentBudget.status).toBe(201)

			// Pausing the non-default workspace must refuse turns via directory TenantDO without calling readTurnContext.
			const pausedRes = await apiJson(`/v1/workspaces/${wsId}`, {
				method: "POST",
				body: { admission: { new_work: "paused", reason: "maintenance" } },
			})
			expect(pausedRes.status).toBe(200)
			await sleep(250)
			collector.reset()

			const blockedSend = await apiJson<{ readonly error?: { readonly code?: string } }>(
				`/v1/sessions/${wsSession.body.id}/events`,
				{
					method: "POST",
					headers: wsHeaders,
					body: {
						events: [
							{
								type: "user.message",
								content: [{ type: "text", text: "[reply:Should not run]" }],
							},
						],
					},
				},
			)
			expect(blockedSend.status).toBe(409)
			expect(blockedSend.body.error?.code).toBe("workspace_paused")
			await sleep(250)
			const pausedTelemetry = collector.snapshot()
			expect(pausedTelemetry.rpcByEdge["SessionDO->TenantDO.readTurnContext"] ?? 0).toBe(0)

			// A stop of the paused workspace's running work runs to its end after the response.
			type Stopped = { readonly admission: { readonly stop: { readonly status: string } | null } }
			const stopRes = await apiJson<Stopped>(`/v1/workspaces/${wsId}`, {
				method: "POST",
				body: {
					admission: { new_work: "paused", reason: "maintenance", stop_running_work: true },
				},
			})
			expect(stopRes.status).toBe(200)
			expect(stopRes.body.admission.stop?.status).toBe("in_progress")
			let stopStatus = "in_progress"
			for (let attempt = 0; attempt < 80 && stopStatus !== "completed"; attempt++) {
				await sleep(250)
				stopStatus =
					(await apiJson<Stopped>(`/v1/workspaces/${wsId}`)).body.admission.stop?.status ?? "none"
			}
			expect(stopStatus).toBe("completed")

			// Resuming must check directory admission once, fold turn-start reads on the workspace TenantDO,
			// and atomically settle workspace budget spend in one settleWorkspaceBudgets RPC.
			const resumedRes = await apiJson(`/v1/workspaces/${wsId}`, {
				method: "POST",
				body: { admission: { new_work: "allowed" } },
			})
			expect(resumedRes.status).toBe(200)
			await sleep(250)
			collector.reset()

			const abort = new AbortController()
			const streamRes = await fetch(`${baseUrl}/v1/sessions/${wsSession.body.id}/events/stream`, {
				headers: { ...AUTH_HEADERS, ...wsHeaders },
				signal: abort.signal,
			})
			expect(streamRes.status).toBe(200)
			const reader = streamRes.body?.getReader()
			if (reader === undefined) {
				throw new Error("Expected readable SSE body for non-default workspace turn")
			}
			try {
				const sendRes = await apiJson(`/v1/sessions/${wsSession.body.id}/events`, {
					method: "POST",
					headers: wsHeaders,
					body: {
						events: [
							{
								type: "user.message",
								content: [{ type: "text", text: "[reply:Non-default folded reply]" }],
							},
						],
					},
				})
				expect(sendRes.status).toBe(200)

				const decoder = new TextDecoder()
				let buf = ""
				let idle = false
				const deadline = Date.now() + 30_000
				while (!idle && Date.now() < deadline) {
					const sep = buf.indexOf("\n\n")
					if (sep >= 0) {
						const block = buf.slice(0, sep)
						buf = buf.slice(sep + 2)
						if (block.includes("event: session.status_idle")) {
							idle = true
							break
						}
						continue
					}
					const part = await reader.read()
					if (part.done) {
						break
					}
					buf += decoder.decode(part.value, { stream: true })
				}
				expect(idle).toBe(true)
			} finally {
				await reader.cancel().catch(() => {})
				abort.abort()
			}

			await sleep(400)
			const wsTelemetry = collector.snapshot()
			expect(wsTelemetry.rpcByEdge["SessionDO->TenantDO.getWorkspace"] ?? 0).toBe(1)
			expect(wsTelemetry.rpcByEdge["SessionDO->TenantDO.readTurnContext"] ?? 0).toBe(1)
			expect(wsTelemetry.rpcByEdge["SessionDO->TenantDO.settleWorkspaceBudgets"] ?? 0).toBe(1)
			for (const eliminatedEdge of [
				"SessionDO->TenantDO.getAgentVersionV2",
				"SessionDO->TenantDO.getEnvironmentV2",
				"SessionDO->TenantDO.lookupAgentWorkspace",
				"SessionDO->TenantDO.lookupEnvironmentWorkspace",
				"SessionDO->TenantDO.lookupSessionDirectory",
				"SessionDO->TenantDO.getMatchingActiveBudgetIds",
				"SessionDO->TenantDO.isRunawayOverWorkspaceBudget",
				"SessionDO->TenantDO.recordWorkspaceBudgetSpend",
				"ApiWorker->SessionDO.getLatestSeq",
				"ApiWorker->SessionDO.listEvents",
			]) {
				expect(wsTelemetry.rpcByEdge[eliminatedEdge] ?? 0, eliminatedEdge).toBe(0)
			}

			const budgetAfter = await apiJson<{ readonly spent_units: number }>(
				`/v1/budgets/${wsBudget.body.id}`,
				{ headers: wsHeaders },
			)
			expect(budgetAfter.status).toBe(200)
			expect(budgetAfter.body.spent_units).toBeGreaterThan(0)

			const matchingBudgetAfter = await apiJson<{ readonly spent_units: number }>(
				`/v1/budgets/${matchingAgentBudget.body.id}`,
				{ headers: wsHeaders },
			)
			expect(matchingBudgetAfter.status).toBe(200)
			expect(matchingBudgetAfter.body.spent_units).toBe(budgetAfter.body.spent_units)

			const otherBudgetAfter = await apiJson<{ readonly spent_units: number }>(
				`/v1/budgets/${otherAgentBudget.body.id}`,
				{ headers: wsHeaders },
			)
			expect(otherBudgetAfter.status).toBe(200)
			expect(otherBudgetAfter.body.spent_units).toBe(0)

			// Deleting the workspace purges it after the response: its session goes, then the workspace.
			expect((await apiJson(`/v1/workspaces/${wsId}`, { method: "DELETE" })).status).toBe(200)
			let erasure = 200
			for (let attempt = 0; attempt < 120 && erasure !== 404; attempt++) {
				await sleep(250)
				erasure = (await apiJson(`/v1/workspaces/${wsId}`)).status
			}
			expect(erasure).toBe(404)
			expect(
				(await apiJson(`/v1/sessions/${wsSession.body.id}`, { headers: wsHeaders })).status,
			).toBe(404)

			// Default workspace pause/resume folds admission into readTurnContext (0 separate getWorkspace RPCs).
			const defaultSession = await createSession()
			await sleep(250)
			try {
				const pauseDefault = await apiJson("/v1/workspaces/ws_default", {
					method: "POST",
					body: { admission: { new_work: "paused", reason: "fold_check" } },
				})
				expect(pauseDefault.status).toBe(200)
				await sleep(250)
				collector.reset()

				const defaultBlocked = await apiJson<{ readonly error?: { readonly code?: string } }>(
					`/v1/sessions/${defaultSession.id}/events`,
					{
						method: "POST",
						body: {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "[reply:Blocked default]" }],
								},
							],
						},
					},
				)
				expect(defaultBlocked.status).toBe(409)
				expect(defaultBlocked.body.error?.code).toBe("workspace_paused")
				await sleep(250)
				const defaultPausedTelemetry = collector.snapshot()
				expect(defaultPausedTelemetry.rpcByEdge["SessionDO->TenantDO.getWorkspace"] ?? 0).toBe(0)
				expect(defaultPausedTelemetry.rpcByEdge["SessionDO->TenantDO.readTurnContext"] ?? 0).toBe(1)
			} finally {
				await apiJson("/v1/workspaces/ws_default", {
					method: "POST",
					body: { admission: { new_work: "allowed" } },
				})
			}
		},
	)

	it(
		"admits, charges and records the summary of an idle session's compact as one model request",
		{ timeout: 120_000 },
		async () => {
			const created = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Compact Workspace" },
			})
			const headers = { [WORKSPACE_HEADER]: created.body.id }
			const post = <T>(path: string, body: unknown) =>
				apiJson<T>(path, { method: "POST", headers, body })
			const get = async <T>(path: string) => (await apiJson<T>(path, { headers })).body
			const agent = await post<{ readonly id: string }>("/v1/agents", {
				name: "Compact Agent",
				model: TEST_MODEL,
			})
			const environment = await post<{ readonly id: string }>("/v1/environments", {
				name: "Compact Env",
			})
			const session = await post<{ readonly id: string }>("/v1/sessions", {
				agent: agent.body.id,
				environment_id: environment.body.id,
			})
			expect(session.status).toBe(201)
			const path = `/v1/sessions/${session.body.id}`
			const budget = await post<{ readonly id: string }>("/v1/budgets", {
				name: "Summary cap",
				scope_kind: "workspace",
				metric: "total_tokens",
				window_kind: "daily",
				soft_limit: 1,
				hard_limit: 10_000_000,
				action: "block",
			})
			expect(budget.status).toBe(201)
			const budgetPath = `/v1/budgets/${budget.body.id}`

			interface Run {
				readonly id: string
				readonly status: string
				readonly cost: unknown
			}
			const say = async (prompt: string) => {
				const run = await post<Run>(`${path}/runs`, { prompt, wait: true, timeout_ms: 30_000 })
				expect(run.body).toMatchObject({ status: "completed" })
				return run.body
			}
			for (let turn = 1; turn <= 6; turn += 1) {
				await say(`[reply:Noted ${turn}] ${"filler words ".repeat(1200)}`)
			}
			const last = await say(`[reply:Noted 7] ${"filler words ".repeat(1200)}`)

			interface Usage {
				readonly requests_started: number
				readonly requests_settled: number
				readonly known_cost_micro_usd: number
			}
			const spent = () =>
				get<{ readonly spent_units: number }>(budgetPath).then((read) => read.spent_units)
			const sent = fakeOpenAI.requests.length
			const before = await get<Usage>(`${path}/usage`)
			await expect.poll(spent, { timeout: 15_000 }).toBeGreaterThan(20_000)
			const spentBefore = await spent()
			// One key throughout: a refusal keeps no result, so the same key works once there is room.
			const compact = () =>
				apiJson<{ readonly error?: { message: string } }>(`${path}/compact`, {
					method: "POST",
					headers: { ...headers, "idempotency-key": "compact-once" },
					body: {},
				})

			expect(await post(budgetPath, { hard_limit: 2 })).toMatchObject({
				status: 409,
				body: { error: { resource_id: budget.body.id, budget_effect: { blocks_now: true } } },
			})
			expect(await get(budgetPath)).toMatchObject({ hard_limit: 10_000_000 })
			const lowered = await post(budgetPath, {
				hard_limit: 2,
				confirm: true,
				reason: "Stop model requests before summarizing",
			})
			expect(lowered.status).toBe(200)
			const capped = await compact()
			expect(capped.status).toBe(429)
			expect(capped.body.error?.message).toContain('Budget "Summary cap"')
			expect((await post(budgetPath, { hard_limit: 10_000_000 })).status).toBe(200)
			expect((await post(path, { model_spend_limit_micro_usd: 1 })).status).toBe(200)
			const limited = await compact()
			expect(limited.status).toBe(429)
			expect(limited.body.error?.message).toContain("model_spend_limit_micro_usd")
			expect((await post(path, { model_spend_limit_micro_usd: null })).status).toBe(200)
			expect(fakeOpenAI.requests.length).toBe(sent)
			expect(await get<Usage>(`${path}/usage`)).toEqual(before)

			expect(await compact()).toMatchObject({
				status: 200,
				body: { change: "compact", changed: true },
			})
			expect(fakeOpenAI.requests.length).toBe(sent + 1)
			const after = await get<Usage>(`${path}/usage`)
			expect(after.requests_started).toBe(before.requests_started + 1)
			expect(after.requests_settled).toBe(after.requests_started)
			expect(after.known_cost_micro_usd).toBeGreaterThan(before.known_cost_micro_usd)
			await expect.poll(spent, { timeout: 15_000 }).toBeGreaterThan(spentBefore)

			// The repeat of a lost answer gets the first result and pays for nothing.
			expect(await compact()).toMatchObject({
				status: 200,
				body: { change: "compact", changed: true },
			})
			expect(fakeOpenAI.requests.length).toBe(sent + 1)
			expect(await get<Usage>(`${path}/usage`)).toEqual(after)

			// The summary is the session's, not the last run's, and the session goes on.
			expect((await get<Run>(`${path}/runs/${last.id}`)).cost).toEqual(last.cost)
			await say("[reply:Still here]")
		},
	)

	it(
		"triggers post-debit 2x runaway abort in settleWorkspaceBudgets and blocks subsequent calls via live workspaceBudgetAdmission",
		{ timeout: 60_000 },
		async () => {
			const wsCreated = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Runaway Fold Workspace" },
			})
			expect(wsCreated.status).toBe(201)
			const wsId = wsCreated.body.id
			const wsHeaders = { [WORKSPACE_HEADER]: wsId }

			const wsAgent = await apiJson<{ readonly id: string }>("/v1/agents", {
				method: "POST",
				headers: wsHeaders,
				body: {
					name: "Runaway Fold Agent",
					model: TEST_MODEL,
					system: "Follow scripted directives.",
				},
			})
			expect(wsAgent.status).toBe(201)

			const wsEnv = await apiJson<{ readonly id: string }>("/v1/environments", {
				method: "POST",
				headers: wsHeaders,
				body: { name: "Runaway Fold Env" },
			})
			expect(wsEnv.status).toBe(201)

			const wsSession = await apiJson<{ readonly id: string }>("/v1/sessions", {
				method: "POST",
				headers: wsHeaders,
				body: { agent: wsAgent.body.id, environment_id: wsEnv.body.id },
			})
			expect(wsSession.status).toBe(201)

			// Hard limit of 5 tokens means a single model call (>= 10 total tokens) crosses 2x runaway on post-debit evaluation.
			const tinyBudget = await apiJson<{ readonly id: string; readonly spent_units: number }>(
				"/v1/budgets",
				{
					method: "POST",
					headers: wsHeaders,
					body: {
						name: "Tiny Runaway Token Cap",
						scope_kind: "workspace",
						metric: "total_tokens",
						window_kind: "daily",
						soft_limit: 2,
						hard_limit: 5,
						action: "block",
					},
				},
			)
			expect(tinyBudget.status).toBe(201)
			await sleep(250)
			collector.reset()

			const sendTurn1 = await apiJson(`/v1/sessions/${wsSession.body.id}/events`, {
				method: "POST",
				headers: wsHeaders,
				body: {
					events: [
						{
							type: "user.message",
							content: [
								{
									type: "text",
									text: '[call:write {"path":"/workspace/notes/r.txt","content":"x"}][reply:Should abort before second step]',
								},
							],
						},
					],
				},
			})
			expect(sendTurn1.status).toBe(200)

			const deadline = Date.now() + 30_000
			let sessionStatus = "running"
			while (sessionStatus === "running" && Date.now() < deadline) {
				const poll = await apiJson<{ readonly status: string }>(
					`/v1/sessions/${wsSession.body.id}`,
					{ headers: wsHeaders },
				)
				sessionStatus = poll.body.status
				if (sessionStatus === "running") {
					await sleep(200)
				}
			}
			expect(sessionStatus).toBe("idle")
			// The stream says so too, well before the 10 seconds an abort may take.
			type Usage = { readonly input_tokens: number; readonly output_tokens: number }
			const idleEvents = async () =>
				(
					await apiJson<{
						readonly data: ReadonlyArray<{ readonly type: string; readonly usage?: Usage }>
					}>(`/v1/sessions/${wsSession.body.id}/events`, { headers: wsHeaders })
				).body.data.filter(({ type }) => type === "session.status_idle")
			await expect
				.poll(idleEvents, { timeout: 5000 })
				.toMatchObject([{ stop_reason: { type: "budget_reached" } }])
			await sleep(400)

			const telemetry = collector.snapshot()
			expect(
				telemetry.rpcByEdge["SessionDO->TenantDO.settleWorkspaceBudgets"] ?? 0,
			).toBeGreaterThanOrEqual(1)
			expect(telemetry.rpcByEdge["SessionDO->TenantDO.getMatchingActiveBudgetIds"] ?? 0).toBe(0)
			expect(telemetry.rpcByEdge["SessionDO->TenantDO.isRunawayOverWorkspaceBudget"] ?? 0).toBe(0)
			expect(telemetry.rpcByEdge["SessionDO->TenantDO.recordWorkspaceBudgetSpend"] ?? 0).toBe(0)

			const budgetAfter = await apiJson<{ readonly spent_units: number }>(
				`/v1/budgets/${tinyBudget.body.id}`,
				{ headers: wsHeaders },
			)
			expect(budgetAfter.status).toBe(200)
			expect(budgetAfter.body.spent_units).toBeGreaterThanOrEqual(10)

			// Subsequent turn on a fresh session in the same workspace is blocked immediately by live workspaceBudgetAdmission.
			const blockedSession = await apiJson<{ readonly id: string }>("/v1/sessions", {
				method: "POST",
				headers: wsHeaders,
				body: { agent: wsAgent.body.id, environment_id: wsEnv.body.id },
			})
			expect(blockedSession.status).toBe(201)
			await sleep(250)
			collector.reset()

			const sendTurn2 = await apiJson(`/v1/sessions/${blockedSession.body.id}/events`, {
				method: "POST",
				headers: wsHeaders,
				body: {
					events: [
						{
							type: "user.message",
							content: [{ type: "text", text: "[reply:Should be budget blocked]" }],
						},
					],
				},
			})
			expect(sendTurn2.status).toBe(200)

			const blockedDeadline = Date.now() + 30_000
			let blockedStatus = "running"
			while (blockedStatus === "running" && Date.now() < blockedDeadline) {
				const poll = await apiJson<{ readonly status: string }>(
					`/v1/sessions/${blockedSession.body.id}`,
					{ headers: wsHeaders },
				)
				blockedStatus = poll.body.status
				if (blockedStatus === "running") {
					await sleep(200)
				}
			}
			expect(blockedStatus).toBe("idle")
			await sleep(300)
			const blockedEvents = await apiJson<{
				readonly data: ReadonlyArray<{
					readonly type: string
					readonly stop_reason?: { readonly type?: string }
				}>
			}>(`/v1/sessions/${blockedSession.body.id}/events`, { headers: wsHeaders })
			const idleEvent = blockedEvents.body.data.find((ev) => ev.type === "session.status_idle")
			expect(idleEvent?.stop_reason?.type).toBe("budget_reached")
			expect(
				collector.snapshot().rpcByEdge["SessionDO->TenantDO.workspaceBudgetAdmission"] ?? 0,
			).toBeGreaterThanOrEqual(1)

			// The session, the budget and the workspace's usage count the same tokens, once.
			const spent = budgetAfter.body.spent_units
			const tokens = (usage: Usage | undefined) =>
				usage === undefined ? undefined : usage.input_tokens + usage.output_tokens
			const stopped = await apiJson<{ readonly usage: Usage }>(
				`/v1/sessions/${wsSession.body.id}`,
				{ headers: wsHeaders },
			)
			expect(tokens(stopped.body.usage)).toBe(spent)
			expect((await idleEvents()).map(({ usage }) => tokens(usage))).toEqual([spent])
			const counted = { totals: { requests: 1, total_tokens: spent } }
			await expect
				.poll(async () => (await apiJson("/v1/usage", { headers: wsHeaders })).body, {
					timeout: 20_000,
				})
				.toMatchObject(counted)
			for (const [group_by, key] of [
				["agent", wsAgent.body.id],
				["session", wsSession.body.id],
			]) {
				expect(
					(await apiJson(`/v1/usage?group_by=${group_by}`, { headers: wsHeaders })).body,
				).toMatchObject({ ...counted, groups: [{ key, ...counted.totals }] })
			}
			expect((await apiJson("/v1/usage/series", { headers: wsHeaders })).body).toMatchObject(
				counted,
			)
		},
	)

	it.each([
		{ reply: "a plain reply", cap: "session", from: "turn" },
		{ reply: "a plain reply", cap: "budget", from: "turn" },
		{ reply: "a call that needs approval", cap: "session", from: "approval" },
		{ reply: "a call that may run at once", cap: "session", from: "tool" },
		{ reply: "a subagent's reply", cap: "session", from: "subagent" },
		{ reply: "a subagent's reply", cap: "budget", from: "subagent" },
	] as const)(
		"reports the end of a turn once and on time when $reply crosses the $cap limit",
		{ timeout: 60_000 },
		async ({ cap, from }) => {
			const { id: wsId } = await createProbeResource("/v1/workspaces", { name: `${cap} ${from}` })
			const headers = { [WORKSPACE_HEADER]: wsId }
			const agent = await createProbeResource(
				"/v1/agents",
				{
					name: "Spender",
					model: TEST_MODEL,
					subagents: { max_concurrent: 1 },
					tools: [
						{
							type: "agent_toolset",
							configs: [
								{
									name: "write",
									permission_policy: { type: from === "tool" ? "always_allow" : "always_ask" },
								},
							],
						},
					],
				},
				headers,
			)
			const environment = await createProbeResource("/v1/environments", { name: "E" }, headers)
			const webhook = await createProbeResource(
				"/v1/webhooks",
				{ url: "https://hooks.example.com/idle", event_types: ["session.status_idled"] },
				headers,
			)
			if (cap === "budget") {
				await createProbeResource(
					"/v1/budgets",
					{
						name: "Tokens",
						scope_kind: "workspace",
						metric: "total_tokens",
						window_kind: "daily",
						hard_limit: 1000,
						action: "block",
					},
					headers,
				)
			}
			const { id } = await createProbeResource(
				"/v1/sessions",
				{
					agent: agent.id,
					environment_id: environment.id,
					...(cap === "session"
						? { model_spend_limit_micro_usd: from === "approval" || from === "tool" ? 1 : 1000 }
						: {}),
				},
				headers,
			)
			const send = async (text: string) => {
				const sent = await apiJson(`/v1/sessions/${id}/events`, {
					method: "POST",
					headers,
					body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
				})
				expect(sent.status).toBe(200)
			}
			const release = Promise.withResolvers<void>()
			const costly = `costly ${cap} ${from}`
			collector.reset()
			fakeOpenAI.setHandler(async ({ lastUserText, toolOutputs }) => {
				if (lastUserText === costly) {
					await release.promise
					return from === "approval" || from === "tool"
						? {
								kind: "tool_call",
								name: "write",
								arguments: { path: "/workspace/a.txt", content: "x" },
							}
						: { kind: "reply", text: "Paid answer", inputTokens: 100_000, outputTokens: 1 }
				}
				const child = /Started subagent (\w+)/u.exec(toolOutputs[0] ?? "")?.[1]
				return child === undefined
					? { kind: "tool_call", name: "subagent_start", arguments: { task: costly } }
					: { kind: "tool_call", name: "subagent_wait", arguments: { subagent_ids: [child] } }
			})
			try {
				await send(from === "subagent" ? "Delegate" : costly)
				await fakeOpenAI.waitForRequest(({ lastUserText }) => lastUserText === costly)
				await send("Queued")
				release.resolve()

				type Event = {
					readonly type: string
					readonly turn?: number
					readonly usage?: { readonly input_tokens: number }
				}
				const events = async (type: string) =>
					(
						await apiJson<{ readonly data: ReadonlyArray<Event> }>(`/v1/sessions/${id}/events`, {
							headers,
						})
					).body.data.filter((event) => event.type === type)
				const deliveries = async () =>
					(
						await apiJson<{ readonly data: ReadonlyArray<{ readonly event_type: string }> }>(
							`/v1/webhooks/${webhook.id}/deliveries`,
							{ headers },
						)
					).body.data
				// An abort may take 10 seconds; the end of the turn does not wait for it.
				await expect
					.poll(() => events("session.status_idle"), { timeout: 5000 })
					.toMatchObject([{ stop_reason: { type: "budget_reached" } }])
				await expect
					.poll(async () => (await deliveries()).length, { timeout: 5000 })
					.toBe(from === "subagent" ? 2 : 1)
				if (from === "turn") {
					expect(await events("agent.message")).toMatchObject([
						{ content: [{ type: "text", text: "Paid answer" }] },
					])
					expect(await events("session.status_idle")).toMatchObject([
						{ usage: { input_tokens: 100_000, output_tokens: 1 } },
					])
				}
				// The abort still runs behind it and must not report the turn again.
				await sleep(1500)
				expect(await events("session.status_idle")).toHaveLength(1)
				expect(await deliveries()).toHaveLength(from === "subagent" ? 2 : 1)
				// Nothing more of the turn ran, the calls in the reply that crossed the limit included.
				if (from !== "subagent") {
					expect(collector.snapshot().rpcByEdge["PiSession->SessionWorkspace.runTool"] ?? 0).toBe(0)
				}
				expect(
					fakeOpenAI.requests.filter(({ lastUserText }) => lastUserText === costly),
				).toHaveLength(1)
			} finally {
				release.resolve()
				fakeOpenAI.setHandler(makeScriptedOpenAIHandler())
			}
		},
	)

	it(
		"avoids SSE subscription leaks on invalid cursors or early cancels and skips N+1 getSnapshot RPCs during event_deltas catch-up",
		{ timeout: 60_000 },
		async () => {
			const session = await createSession()
			const streamPath = `/v1/sessions/${session.id}/events/stream`

			const sendTurnAndWaitIdle = async (replyText: string) => {
				const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
					method: "POST",
					body: {
						events: [
							{ type: "user.message", content: [{ type: "text", text: `[reply:${replyText}]` }] },
						],
					},
				})
				expect(sent.status).toBe(200)
				const deadline = Date.now() + 20_000
				while (Date.now() < deadline) {
					const head = await apiJson<{ readonly status: string }>(`/v1/sessions/${session.id}`)
					if (head.body.status === "idle") {
						return
					}
					await sleep(150)
				}
				throw new Error(`Timed out waiting for turn "${replyText}" to settle`)
			}

			// Seed 2 completed turns (~12 committed historical events) before reconnecting with event_deltas.
			await sendTurnAndWaitIdle("Historical turn one.")
			await sendTurnAndWaitIdle("Historical turn two.")
			await sleep(250)

			// 1. Invalid cursors (query and Last-Event-ID) must return 400 with 0 SessionDO.subscribeEvents RPCs.
			collector.reset()
			const badQuery = await fetch(`${baseUrl}${streamPath}?after=not-a-number`, {
				headers: AUTH_HEADERS,
			})
			expect(badQuery.status).toBe(400)
			const badHeader = await fetch(`${baseUrl}${streamPath}`, {
				headers: { ...AUTH_HEADERS, "last-event-id": "-5" },
			})
			expect(badHeader.status).toBe(400)
			await sleep(200)
			const badCursorTelemetry = collector.snapshot()
			expect(badCursorTelemetry.rpcByEdge["ApiWorker->SessionDO.subscribeEvents"] ?? 0).toBe(0)
			expect(badCursorTelemetry.rpcByEdge["ApiWorker->SessionDO.getLatestSeq"] ?? 0).toBe(0)

			// 2. Historical catch-up with event_deltas[]=agent.message must issue exactly 1 getSnapshot RPC (not 1 + 12).
			const openDeltaStream = async (qs: string) => {
				const res = await fetch(`${baseUrl}${streamPath}${qs}`, { headers: AUTH_HEADERS })
				const reader = res.body?.getReader()
				const decoder = new TextDecoder()
				let buf = ""
				const readUntilIdleCount = async (targetCount: number) => {
					const frames: Array<{ readonly id: string; readonly event: string }> = []
					let idles = 0
					const deadline = Date.now() + 20_000
					while (reader !== undefined && Date.now() < deadline) {
						const sep = buf.indexOf("\n\n")
						if (sep >= 0) {
							const block = buf.slice(0, sep)
							buf = buf.slice(sep + 2)
							const lines = block.split("\n")
							const id = lines.find((line) => line.startsWith("id: "))?.slice(4)
							const event = lines.find((line) => line.startsWith("event: "))?.slice(7)
							if (id !== undefined && event !== undefined) {
								frames.push({ id, event })
								if (event === "session.status_idle") {
									idles += 1
									if (idles >= targetCount) {
										return frames
									}
								}
							}
							continue
						}
						const part = await reader.read()
						if (part.done) {
							throw new Error(`SSE ended before ${targetCount} idles: ${JSON.stringify(frames)}`)
						}
						buf += decoder.decode(part.value, { stream: true })
					}
					throw new Error(`Timed out waiting for ${targetCount} idles: ${JSON.stringify(frames)}`)
				}
				return { res, readUntilIdleCount, cancel: () => reader?.cancel() }
			}

			collector.reset()
			const deltaStream = await openDeltaStream("?event_deltas%5B%5D=agent.message")
			expect(deltaStream.res.status).toBe(200)
			const historicalFrames = await deltaStream.readUntilIdleCount(2)
			expect(historicalFrames).toHaveLength(12)
			await sleep(250)
			const catchUpTelemetry = collector.snapshot()
			expect(catchUpTelemetry.rpcByEdge["ApiWorker->SessionDO.getSnapshot"] ?? 0).toBe(1)
			expect(catchUpTelemetry.rpcByEdge["ApiWorker->SessionDO.getLatestSeq"] ?? 0).toBe(0)
			expect(catchUpTelemetry.rpcByEdge["ApiWorker->SessionDO.subscribeEvents"] ?? 0).toBe(1)

			// 3. Post-catch-up live events on the same event_deltas stream still deliver in order and refresh snapshot.
			collector.reset()
			const liveSend = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: {
					events: [
						{ type: "user.message", content: [{ type: "text", text: "[reply:Live turn three.]" }] },
					],
				},
			})
			expect(liveSend.status).toBe(200)
			const liveFrames = await deltaStream.readUntilIdleCount(1)
			expect(liveFrames.map((frame) => frame.event)).toEqual([
				"user.message",
				"session.status_running",
				"span.model_request_start",
				"agent.message",
				"span.model_request_end",
				"session.status_idle",
			])
			expect(liveFrames.map((frame) => Number(frame.id))).toEqual([13, 14, 15, 16, 17, 18])
			await deltaStream.cancel()
			await sleep(250)
			const liveTelemetry = collector.snapshot()
			expect(liveTelemetry.rpcByEdge["ApiWorker->SessionDO.getSnapshot"] ?? 0).toBeGreaterThan(1)

			// 4. Cancelling streams immediately before reading releases SessionDO subscriptions cleanly.
			for (let attempt = 0; attempt < 8; attempt += 1) {
				const cancelledEarly = await fetch(`${baseUrl}${streamPath}?after=18`, {
					headers: AUTH_HEADERS,
				})
				expect(cancelledEarly.status).toBe(200)
				await cancelledEarly.body?.cancel()
			}
			const afterCancels = await openDeltaStream("?after=18")
			expect(afterCancels.res.status).toBe(200)
			const turnFourSend = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: {
					events: [
						{ type: "user.message", content: [{ type: "text", text: "[reply:Turn four live.]" }] },
					],
				},
			})
			expect(turnFourSend.status).toBe(200)
			const turnFourFrames = await afterCancels.readUntilIdleCount(1)
			expect(turnFourFrames.map((frame) => Number(frame.id))).toEqual([19, 20, 21, 22, 23, 24])
			await afterCancels.cancel()
		},
	)

	it(
		"skips all SessionWorkspace wake-ups on replies_only turns while recording empty outputs, and preserves Turn 2 zero-tool checkpoints on normal sessions",
		{ timeout: 90_000 },
		async () => {
			const repliesOnlyAgent = await createResource<{
				readonly id: string
				readonly replies_only?: true
			}>("/v1/agents", {
				name: "Replies-Only Fast Path Agent",
				model: TEST_MODEL,
				system: "Follow scripted directives.",
				tools: [],
				replies_only: true,
			})
			expect(repliesOnlyAgent.replies_only).toBe(true)

			const repliesSession = await createResource<{ readonly id: string }>("/v1/sessions", {
				agent: repliesOnlyAgent.id,
				environment_id: environmentId,
			})

			const skippedEdges = [
				"PiSession->SessionWorkspace.enter",
				"SessionDO->SessionHostWorker.prepareWorkspace",
				"SessionHostWorker->SessionWorkspace.prepare",
				"SessionDO->SessionHostWorker.checkpointWorkspace",
				"SessionHostWorker->SessionWorkspace.checkpoint",
				"SessionDO->SessionHostWorker.listOutputs",
				"SessionHostWorker->SessionWorkspace.listOutputs",
				"SessionDO->SessionHostWorker.recoverTurn",
				"SessionHostWorker->PiSession.recoverTurn",
				"SessionDO->TenantDO.getEnvironmentV2",
				"SessionDO->TenantDO.lookupEnvironmentWorkspace",
			] as const

			let repliesLastId: string | undefined
			for (const turn of [1, 2] as const) {
				if (turn > 1) {
					await sleep(3200)
				}
				const { snapshot: measured, lastEventId } = await runMeasuredTurnOn(
					repliesSession.id,
					`[reply:Replies-only turn ${turn}]`,
					`Replies-only turn ${turn}`,
					repliesLastId,
				)
				repliesLastId = lastEventId
				for (const edge of skippedEdges) {
					expect(
						measured.rpcByEdge[edge] ?? 0,
						`replies_only turn ${turn}: edge ${edge} must be 0 (actual edges: ${JSON.stringify(measured.rpcByEdge)})`,
					).toBe(0)
				}
				expect(
					measured.rpcByEdge["SessionHostWorker->PiSession.runTurn"] ?? 0,
					`replies_only turn ${turn}: PiSession.runTurn must still execute`,
				).toBe(1)

				const outputs = await outputsAt(repliesSession.id, turn)
				expect(outputs).toMatchObject({
					turn,
					status: "saved",
					files: [],
					skipped: [],
				})
			}

			// Normal (non-replies_only) session: Turn 1 zero-tool skips checkpointWorkspace,
			// while Turn 2 zero-tool MUST still checkpoint in case Turn 1 started background work.
			const normalSession = await createSession()
			const { snapshot: turn1, lastEventId: turn1LastId } = await runMeasuredTurnOn(
				normalSession.id,
				"[reply:Normal turn 1]",
				"Normal turn 1",
			)
			expect(turn1.rpcByEdge["SessionDO->SessionHostWorker.checkpointWorkspace"] ?? 0).toBe(0)
			expect(turn1.rpcByEdge["SessionHostWorker->SessionWorkspace.checkpoint"] ?? 0).toBe(0)
			expect(turn1.rpcByEdge["SessionDO->SessionHostWorker.recoverTurn"] ?? 0).toBe(0)
			expect(turn1.rpcByEdge["SessionHostWorker->PiSession.recoverTurn"] ?? 0).toBe(0)

			await sleep(3200)
			const { snapshot: turn2 } = await runMeasuredTurnOn(
				normalSession.id,
				"[reply:Normal turn 2]",
				"Normal turn 2",
				turn1LastId,
			)
			expect(turn2.rpcByEdge["SessionDO->SessionHostWorker.checkpointWorkspace"] ?? 0).toBe(1)
			expect(turn2.rpcByEdge["SessionHostWorker->SessionWorkspace.checkpoint"] ?? 0).toBe(1)
			expect(turn2.rpcByEdge["SessionDO->SessionHostWorker.recoverTurn"] ?? 0).toBe(0)
			expect(turn2.rpcByEdge["SessionHostWorker->PiSession.recoverTurn"] ?? 0).toBe(0)
		},
	)

	it(
		"preserves file, skill, and memory store context on replies_only turns while keeping 0 SessionWorkspace wake-ups",
		{ timeout: 90_000 },
		async () => {
			const uploadedRes = await fetch(
				`${baseUrl}/v1/files?filename=${encodeURIComponent("budget-notes.txt")}`,
				{
					method: "POST",
					headers: {
						...AUTH_HEADERS,
						"content-type": "text/plain",
					},
					body: "Attached notes for replies_only context test.",
				},
			)
			expect(uploadedRes.status).toBe(201)
			const uploaded = (await uploadedRes.json()) as { readonly id: string }

			const skill = await createResource<{ readonly id: string }>("/v1/artifacts", {
				name: "Budget Context Skill",
				files: [
					{
						path: "SKILL.md",
						content:
							"---\nname: budget-context-skill\ndescription: Summarize attached notes.\n---\n# Skill\n",
					},
				],
			})
			const memoryStore = await createResource<{ readonly id: string }>("/v1/memory_stores", {
				name: "Budget Context Memory",
				description: "Persistent facts for replies_only test.",
			})

			const repliesOnlyAgent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Replies-Only Attachments Agent",
				model: TEST_MODEL,
				system: "Follow scripted directives.",
				tools: [],
				replies_only: true,
			})
			const session = await createResource<{ readonly id: string }>("/v1/sessions", {
				agent: repliesOnlyAgent.id,
				environment_id: environmentId,
				resources: [
					{ type: "file", file_id: uploaded.id },
					{ type: "skill", artifact_id: skill.id },
					{ type: "memory_store", memory_store_id: memoryStore.id, access: "read_only" },
				],
			})

			const requestStart = fakeOpenAI.requests.length
			const { snapshot } = await runMeasuredTurnOn(
				session.id,
				"[reply:Attachments context ok]",
				"Attachments context ok",
			)
			const req = fakeOpenAI.requests[requestStart]
			const systemText = req?.messages.map((message) => message.text).join("\n") ?? ""
			expect(systemText).toContain("Files the user attached to this Session, read-only:")
			expect(systemText).toContain("budget-notes.txt")
			expect(systemText).toContain("Skills attached to this Session:")
			expect(systemText).toContain("budget-context-skill/SKILL.md")
			expect(systemText).toContain("Budget Context Memory")
			expect(req?.toolNames).toEqual([])

			for (const edge of [
				"PiSession->SessionWorkspace.enter",
				"SessionDO->SessionHostWorker.prepareWorkspace",
				"SessionHostWorker->SessionWorkspace.prepare",
				"SessionDO->SessionHostWorker.checkpointWorkspace",
				"SessionHostWorker->SessionWorkspace.checkpoint",
				"SessionDO->SessionHostWorker.listOutputs",
				"SessionHostWorker->SessionWorkspace.listOutputs",
				"SessionDO->SessionHostWorker.recoverTurn",
				"SessionHostWorker->PiSession.recoverTurn",
			]) {
				expect(snapshot.rpcByEdge[edge] ?? 0, edge).toBe(0)
			}

			const outputs = await outputsAt(session.id, 1)
			expect(outputs).toMatchObject({ turn: 1, status: "saved", files: [], skipped: [] })
		},
	)

	it(
		"checkpoints paused Turn 1 custom tool calls and runs recoverTurn + checkpoint when resuming segment 2",
		{ timeout: 90_000 },
		async () => {
			const customToolAgent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Custom Tool Pause Budget Agent",
				model: TEST_MODEL,
				system: "Follow scripted directives.",
				tools: [
					{
						type: "custom",
						name: "lookup_ticket",
						description: "Look up a ticket by id.",
						input_schema: {
							type: "object",
							properties: { id: { type: "string" } },
							required: ["id"],
						},
					},
				],
			})
			const session = await createResource<{ readonly id: string }>("/v1/sessions", {
				agent: customToolAgent.id,
				environment_id: environmentId,
			})
			await sleep(300)
			collector.reset()

			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.message",
							content: [
								{
									type: "text",
									text: '[call:lookup_ticket {"id":"T-42"}][reply:Ticket resolved]',
								},
							],
						},
					],
				},
			})
			expect(sent.status).toBe(200)

			// Wait for the turn to pause awaiting custom tool result.
			let pausedCallId: string | undefined
			const pauseDeadline = Date.now() + 30_000
			while (pausedCallId === undefined && Date.now() < pauseDeadline) {
				const evs = await apiJson<{
					readonly data: ReadonlyArray<{
						readonly type: string
						readonly tool_use_id?: string
						readonly stop_reason?: { readonly type?: string }
					}>
				}>(`/v1/sessions/${session.id}/events`)
				const requiresAction = evs.body.data.find(
					(ev) => ev.type === "session.status_idle" && ev.stop_reason?.type === "requires_action",
				)
				const toolUse = evs.body.data.find((ev) => ev.type === "agent.custom_tool_use")
				if (requiresAction !== undefined && toolUse?.tool_use_id !== undefined) {
					pausedCallId = toolUse.tool_use_id
					break
				}
				await sleep(150)
			}
			expect(pausedCallId).toBeDefined()
			await sleep(400)

			const pauseTelemetry = collector.snapshot()
			expect(pauseTelemetry.rpcByEdge["SessionDO->SessionHostWorker.recoverTurn"] ?? 0).toBe(0)
			expect(pauseTelemetry.rpcByEdge["SessionHostWorker->PiSession.recoverTurn"] ?? 0).toBe(0)
			expect(
				pauseTelemetry.rpcByEdge["SessionDO->SessionHostWorker.checkpointWorkspace"] ?? 0,
			).toBe(1)
			expect(pauseTelemetry.rpcByEdge["SessionHostWorker->SessionWorkspace.checkpoint"] ?? 0).toBe(
				1,
			)

			// Deliver custom tool result to resume segment 2: MUST call recoverTurn AND checkpointWorkspace.
			await sleep(3200)
			collector.reset()
			const resumed = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.custom_tool_result",
							custom_tool_use_id: pausedCallId,
							content: [{ type: "text", text: "status=open" }],
						},
					],
				},
			})
			expect(resumed.status).toBe(200)

			let settledReply = ""
			const resumeDeadline = Date.now() + 30_000
			while (settledReply.length === 0 && Date.now() < resumeDeadline) {
				const evs = await apiJson<{
					readonly data: ReadonlyArray<{
						readonly type: string
						readonly content?: ReadonlyArray<{ readonly text?: string }>
						readonly stop_reason?: { readonly type?: string }
					}>
				}>(`/v1/sessions/${session.id}/events`)
				const done = evs.body.data.find(
					(ev) => ev.type === "session.status_idle" && ev.stop_reason?.type === "end_turn",
				)
				if (done !== undefined) {
					settledReply =
						evs.body.data
							.filter((ev) => ev.type === "agent.message")
							.flatMap((ev) => ev.content ?? [])
							.map((part) => part.text ?? "")
							.join("") || "done"
					break
				}
				await sleep(150)
			}
			expect(settledReply).toContain("Ticket resolved")
			await sleep(400)

			const resumeTelemetry = collector.snapshot()
			expect(
				resumeTelemetry.rpcByEdge["SessionDO->SessionHostWorker.recoverTurn"] ?? 0,
			).toBeGreaterThanOrEqual(1)
			expect(
				resumeTelemetry.rpcByEdge["SessionHostWorker->PiSession.recoverTurn"] ?? 0,
			).toBeGreaterThanOrEqual(1)
			expect(
				resumeTelemetry.rpcByEdge["SessionDO->SessionHostWorker.checkpointWorkspace"] ?? 0,
			).toBe(1)
			expect(resumeTelemetry.rpcByEdge["SessionHostWorker->SessionWorkspace.checkpoint"] ?? 0).toBe(
				1,
			)
		},
	)
})
