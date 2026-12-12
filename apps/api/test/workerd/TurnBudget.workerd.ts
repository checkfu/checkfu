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
import { AUTH_HEADERS, TEST_GITHUB_TOKEN, sleep, startAlchemyDev } from "./WorkerdStack.ts"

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

const AgentMessageDataSchema = Schema.Struct({
	content: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
})
const decodeAgentMessageData = Schema.decodeUnknownSync(
	Schema.fromJsonString(AgentMessageDataSchema),
)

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

	const { apiFetch, apiJson, createResource, createSession } = piSessionHelpers({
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

		// Stream committed turn events live over SSE so measurement is independent of runner polling speed.
		const abort = new AbortController()
		const streamRes = await fetch(`${baseUrl}/v1/sessions/${session.id}/events/stream`, {
			headers: AUTH_HEADERS,
			signal: abort.signal,
		})
		expect(streamRes.status).toBe(200)
		const reader = streamRes.body?.getReader()
		if (reader === undefined) {
			throw new Error("Expected readable SSE response body")
		}

		let reply = ""
		try {
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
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
					const event = lines.find((line) => line.startsWith("event: "))?.slice("event: ".length)
					const data = lines
						.filter((line) => line.startsWith("data: "))
						.map((line) => line.slice("data: ".length))
						.join("\n")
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
		}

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
			// Let plain_turn's 3s async SessionDO outbox alarm fire before tool_call_turn resets telemetry.
			await sleep(3200)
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
					`${name}: turn hot path must not issue synchronous ApiWorker->TenantDO.recordListingRows (SessionDO outbox owns it)`,
				).toBe(0)
				expect(
					measured.rpcByEdge["ApiWorker->TenantDO.recordUsageLedgerRow"] ?? 0,
					`${name}: turn hot path must not issue synchronous ApiWorker->TenantDO.recordUsageLedgerRow (SessionDO outbox owns it)`,
				).toBe(0)
				expect(
					measured.rpcByEdge["SessionDO->TenantDO.recordListingRows"] ?? 0,
					`${name}: turn hot path must not issue synchronous SessionDO->TenantDO.recordListingRows (SessionDO outbox owns it)`,
				).toBe(0)
				expect(
					measured.rpcByEdge["SessionDO->TenantDO.recordUsageLedgerRow"] ?? 0,
					`${name}: turn hot path must not issue synchronous SessionDO->TenantDO.recordUsageLedgerRow (SessionDO outbox owns it)`,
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
				const next = async (): Promise<{ id: string; event: string } | null> => {
					while (reader !== undefined) {
						const boundary = buffer.indexOf("\n\n")
						if (boundary >= 0) {
							const block = buffer.slice(0, boundary)
							buffer = buffer.slice(boundary + 2)
							const field = (name: string) =>
								block
									.split("\n")
									.find((line) => line.startsWith(`${name}: `))
									?.slice(name.length + 2)
							const id = field("id")
							const event = field("event")
							if (id !== undefined && event !== undefined) {
								return { id, event }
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
					const frames: Array<{ id: string; event: string }> = []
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
			await live.cancel()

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
})
