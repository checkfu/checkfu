import { CONTEXT_CHANGE_REQUEST_PREFIX } from "@checkfu/pi/session-protocol"
import {
	DEFAULT_EXTENDED_CONTEXT,
	decodeSessionExtendedContext,
} from "../src/Session/SessionSnapshotCodec.ts"

import { DatabaseSync } from "node:sqlite"
import { Harness, SessionId, submittedSessionEventId } from "@checkfu/domain/Session"
import type { HarnessReply, HarnessTurnInput } from "@checkfu/domain/Session"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Latch from "effect/Latch"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as Scope from "effect/Scope"
import { describe, expect, it } from "vitest"
import {
	RECOVERY_JOB_ID,
	RECOVERY_JOB_KIND,
	makeSessionObjectController,
} from "../src/Session/Session.do.ts"
import type { SessionRecoveryDriverService } from "../src/Session/Session.do.ts"
import { SessionClient, makeSessionClientFromStores } from "../src/Session/SessionClient.ts"
import { SessionEventBusLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import type { SessionRunnerService } from "../src/Session/SessionRunner.ts"
import {
	RECOVERY_TICK_INTERVAL_MS,
	initialSessionCoreState,
	reduceSession,
} from "../src/Session/SessionState.ts"
import { makeSessionStore } from "../src/Session/SessionStore.ts"
import type { SessionStore } from "../src/Session/SessionStore.ts"
import { makeNodeDoSql } from "../src/Sqlite/NodeSqlStorage.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"

const WORKSPACE_ID = WorkspaceId.make("ws_correctness")

const makeReply = (text: string): HarnessReply => ({
	thinking: null,
	text,
	input_tokens: 10,
	output_tokens: 5,
	stop_reason: { type: "end_turn" },
})

const makeStubHarness = (
	onRunTurn: (args: HarnessTurnInput) => Effect.Effect<HarnessReply>,
): Harness["Service"] => ({
	runTurn: onRunTurn,
	interrupt: () => Effect.void,
	storeRepositoryToken: () => Effect.void,
	discardWorkspace: () => Effect.void,
	eraseSession: () => Effect.void,
})

const openTestSession = (runner: SessionRunnerService, sessionId: SessionId) =>
	runner.openSession({
		session_id: sessionId,
		workspace_id: WORKSPACE_ID,
		agent_id: "agnt_test",
		agent_version: 1,
		environment_id: "env_test",
		harness: "pi",
		agent_default_model_spend_limit_micro_usd: null,
		model: "openai/gpt-4o-mini",
		title: "Correctness Test",
		metadata_json: "{}",
		resources: [],
		mcp_server_credentials: [],
		machine_credentials: [],
		vault_ids: [],
	})

const makeIsolatedRunner = (
	sessionClientLayer: Layer.Layer<SessionClient>,
	tenantClientLayer: ReturnType<typeof makeTenantClientMemory>["layer"],
	harness: Harness["Service"],
) =>
	Effect.gen(function* () {
		const scope = yield* Scope.make()
		const layer = SessionRunnerLive.pipe(
			Layer.provide([
				sessionClientLayer,
				tenantClientLayer,
				SessionEventBusLive,
				Layer.succeed(Harness, harness),
			]),
		)
		const services = yield* Layer.buildWithScope(layer, scope)
		const runner = yield* SessionRunner.pipe(Effect.provide(services))
		return { runner, scope }
	})

const waitUntilCondition = (
	check: () => boolean,
	label: string,
	timeoutMs = 5000,
): Effect.Effect<void> =>
	Effect.gen(function* () {
		const deadline = (yield* Clock.currentTimeMillis) + timeoutMs
		while ((yield* Clock.currentTimeMillis) < deadline) {
			if (check()) {
				return
			}
			yield* Effect.sleep("10 millis")
		}
		throw new Error(`Timed out waiting for: ${label}`)
	})

describe("Session correctness (cross-isolate lock, SQLite queue, autonomous recovery alarm)", () => {
	it("serializes concurrent cross-isolate start_turn races without duplicate turn 1 or dropped messages", async () => {
		// 1. Pure reducer contract: turnStarted is true ONLY when idle -> running for caller's runId.
		const idle = initialSessionCoreState()
		const winner = reduceSession(idle, { type: "start_turn", runId: "run-winner" })
		expect(winner.turnStarted).toBe(true)
		expect(winner.state.status).toBe("running")
		expect(winner.state.turn).toBe(1)
		expect(winner.state.activeRunId).toBe("run-winner")

		const loser = reduceSession(winner.state, { type: "start_turn", runId: "run-loser" })
		expect(loser.turnStarted).toBe(false)
		expect(loser.state.turn).toBe(1)
		expect(loser.state.activeRunId).toBe("run-winner")

		const nonStart = reduceSession(winner.state, { type: "complete_turn", stopReason: "end_turn" })
		expect(nonStart.turnStarted).toBe(false)

		// 2. Two separate SessionRunner isolates sharing one SQLite SessionDO database.
		const db = new DatabaseSync(":memory:")
		const sql = makeNodeDoSql(db)
		const fixedClock = 1_700_000_000_000
		const store: SessionStore = makeSessionStore(sql, { now: () => fixedClock })
		const sharedClient = makeSessionClientFromStores(() => store)
		const sessionClientLayer = Layer.succeed(SessionClient, sharedClient)
		const tenantMem = makeTenantClientMemory(() => fixedClock)

		const turn1Started = Latch.makeUnsafe(false)
		const releaseTurn1 = Latch.makeUnsafe(false)
		const executedTurns: Array<{
			readonly turn: number
			readonly input: ReadonlyArray<string>
		}> = []

		const harness = makeStubHarness((args) =>
			Effect.gen(function* () {
				executedTurns.push({ turn: args.turn, input: args.input })
				if (args.turn === 1) {
					yield* turn1Started.open
					yield* releaseTurn1.await
				}
				return makeReply(`Echo: ${args.input.join(" + ")}`)
			}),
		)

		const sessionId = SessionId.make("sesn_race_01")
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const isoA = yield* makeIsolatedRunner(sessionClientLayer, tenantMem.layer, harness)
					const isoB = yield* makeIsolatedRunner(sessionClientLayer, tenantMem.layer, harness)
					try {
						yield* openTestSession(isoA.runner, sessionId)

						const [resA, resB] = yield* Effect.all(
							[
								isoA.runner.sendUserMessage({
									session_id: sessionId,
									workspace_id: WORKSPACE_ID,
									text: "M1",
								}),
								isoB.runner.sendUserMessage({
									session_id: sessionId,
									workspace_id: WORKSPACE_ID,
									text: "M2",
								}),
							],
							{ concurrency: "unbounded" },
						)

						expect(resA.status).toBe("ok")
						expect(resB.status).toBe("ok")
						if (resA.status !== "ok" || resB.status !== "ok") {
							throw new Error("Expected both user messages to be accepted")
						}

						// Exactly one isolate wins turn 1; the other queues into turn 2.
						const results = [resA, resB]
						const starters = results.filter((r) => r.started)
						const queuers = results.filter((r) => !r.started)
						expect(starters).toHaveLength(1)
						expect(queuers).toHaveLength(1)
						expect(starters[0]?.turn).toBe(1)
						expect(queuers[0]?.turn).toBe(2)

						yield* turn1Started.await

						// Event log must NEVER append both messages under turn 1.
						const userMessages = store
							.listEvents({ types: ["user.message"] })
							.data.map((row) => ({ turn: row.turn, eventId: row.eventId }))
						expect(userMessages.map((m) => m.turn).toSorted((a, b) => a - b)).toEqual([1, 2])

						// Queued message must live in SQLite pending_inputs (NOT isolate RAM).
						const pendingRow = db.prepare("SELECT COUNT(*) AS c FROM pending_inputs").get() as {
							readonly c: number
						}
						expect(pendingRow.c).toBe(1)

						// Active runId must be collision-free UUID (not timestamp-based).
						const runRow = db.prepare("SELECT run_id, status FROM runs WHERE turn = 1").get() as
							| { readonly run_id: string; readonly status: string }
							| undefined
						expect(runRow).toBeDefined()
						expect(runRow?.status).toBe("running")
						expect(runRow?.run_id).toMatch(
							/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
						)

						// Release Turn 1 -> winning isolate drains Turn 2 automatically from SQLite.
						yield* releaseTurn1.open
						yield* waitUntilCondition(() => {
							const s = store.getState()
							return s.status === "idle" && s.turn === 2
						}, "turn 2 to settle idle after draining SQLite pending_inputs")

						expect(executedTurns).toHaveLength(2)
						expect(executedTurns[0]?.turn).toBe(1)
						expect(executedTurns[1]?.turn).toBe(2)
						expect(executedTurns.flatMap((t) => t.input).toSorted()).toEqual(["M1", "M2"])

						const pendingAfter = db.prepare("SELECT COUNT(*) AS c FROM pending_inputs").get() as {
							readonly c: number
						}
						expect(pendingAfter.c).toBe(0)
					} finally {
						yield* releaseTurn1.open
						yield* Scope.close(isoA.scope, Exit.void)
						yield* Scope.close(isoB.scope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
		}
	})

	it("holds the summary of an idle session to its spend limit and counts it in no run", () => {
		const db = new DatabaseSync(":memory:")
		const store: SessionStore = makeSessionStore(makeNodeDoSql(db), {
			now: () => 1_700_000_000_000,
		})
		const begin = (request_id: string) =>
			store.admitModelRequest({ request_id, turn: 1, provider: "openai", model: "gpt-4o-mini" })
		const settle = (request_id: string, cost_micro_usd: number) =>
			store.settleModelRequest({
				request_id,
				status: "settled",
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				cost_micro_usd,
				priced: true,
			})
		const summary = (n: number) => `${CONTEXT_CHANGE_REQUEST_PREFIX}${n}`
		try {
			store.initSession({
				sessionId: "sesn_summary",
				tenantId: "wksp_summary",
				agentId: "agnt_summary",
				agentVersion: 1,
				environmentId: "env_summary",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			store.applyAction({ type: "set_spend_limit", limitMicroUsd: 100 })
			store.applyAction({ type: "start_turn", runId: "run_1" })
			expect(begin("req_turn")).toEqual({ allowed: true, capped: true })
			settle("req_turn", 40)
			// What stopped a turn that is over does not stop a summary once there is room.
			store.applyAction({ type: "tenant_budget_stop" })
			store.applyAction({ type: "complete_turn", stopReason: "budget_reached" })

			expect(begin("req_late")).toEqual({ allowed: false, reason: "turn_ended" })
			expect(begin(summary(1))).toEqual({ allowed: true, capped: true })
			expect(begin(summary(1))).toEqual({ allowed: true, capped: true })
			settle(summary(1), 60)
			expect(settle(summary(1), 60)).toBeNull()
			expect(store.getState()).toMatchObject({
				status: "idle",
				spend: { settledMicroUsd: 100, requestsStarted: 2, requestsSettled: 2 },
			})
			expect(store.turnModelSpend(1)).toBe(40)
			expect(begin(summary(2))).toEqual({ allowed: false, reason: "budget_reached" })
		} finally {
			db.close()
		}
	})

	it("compares the sender of the handed-over message itself when a waiting turn holds two senders", async () => {
		const db = new DatabaseSync(":memory:")
		const store: SessionStore = makeSessionStore(makeNodeDoSql(db), {
			now: () => 1_700_000_000_000,
		})
		const tenantMem = makeTenantClientMemory(() => 1_700_000_000_000)
		const entered = Latch.makeUnsafe(false)
		const release = Latch.makeUnsafe(false)
		const harness = makeStubHarness(() =>
			Effect.gen(function* () {
				yield* entered.open
				yield* release.await
				return makeReply("Done")
			}),
		)
		const sessionId = SessionId.make("sesn_two_senders_01")
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { runner, scope } = yield* makeIsolatedRunner(
						Layer.succeed(
							SessionClient,
							makeSessionClientFromStores(() => store),
						),
						tenantMem.layer,
						harness,
					)
					try {
						yield* openTestSession(runner, sessionId)
						const send = (text: string, actor: string) =>
							runner.sendUserMessage({
								session_id: sessionId,
								workspace_id: WORKSPACE_ID,
								text,
								actor,
							})
						yield* send("Hold", "alice")
						yield* entered.await
						yield* send("From Bob", "bob")
						yield* send("From Alice", "alice")
						// v0.0.9 gave every waiting message the next turn.
						db.exec("UPDATE events SET turn = 2 WHERE turn = 3")
						db.exec("UPDATE pending_inputs SET payload_json = json_set(payload_json, '$.turn', 2)")
						const [bob, alice] = store.listPendingInputs()
						const steer = (inputId: string | undefined) =>
							runner.steerQueuedMessage({
								session_id: sessionId,
								workspace_id: WORKSPACE_ID,
								input_id: inputId ?? "",
							})
						expect(yield* steer(bob?.inputId)).toEqual({ status: "other_sender" })
						// Alice's passes the sender check; this runner has no engine that can take it.
						expect(yield* steer(alice?.inputId)).toEqual({ status: "no_turn" })
						expect(store.listPendingInputs()).toHaveLength(2)
					} finally {
						yield* release.open
						yield* Scope.close(scope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
		}
	})

	it("persists cross-isolate queued messages in SQLite, drains on completion, and records zero false strikes on ensureTurnActive", async () => {
		const db = new DatabaseSync(":memory:")
		const sql = makeNodeDoSql(db)
		const nowMs = 1_700_000_100_000
		const store: SessionStore = makeSessionStore(sql, { now: () => nowMs })
		const sharedClient = makeSessionClientFromStores(() => store)
		const sessionClientLayer = Layer.succeed(SessionClient, sharedClient)
		const tenantMem = makeTenantClientMemory(() => nowMs)

		const turn1Started = Latch.makeUnsafe(false)
		const releaseTurn1 = Latch.makeUnsafe(false)
		const executedTurns: Array<{
			readonly turn: number
			readonly input: ReadonlyArray<string>
		}> = []

		const harness = makeStubHarness((args) =>
			Effect.gen(function* () {
				executedTurns.push({ turn: args.turn, input: args.input })
				if (args.turn === 1) {
					yield* turn1Started.open
					yield* releaseTurn1.await
				}
				return makeReply(`Done: ${args.input.join(" + ")}`)
			}),
		)

		const sessionId = SessionId.make("sesn_queue_strikes_01")
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const isoA = yield* makeIsolatedRunner(sessionClientLayer, tenantMem.layer, harness)
					const isoB = yield* makeIsolatedRunner(sessionClientLayer, tenantMem.layer, harness)
					try {
						yield* openTestSession(isoA.runner, sessionId)

						const m1 = yield* isoA.runner.sendUserMessage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							text: "M1",
						})
						expect(m1.status).toBe("ok")
						if (m1.status === "ok") {
							expect(m1.started).toBe(true)
							expect(m1.turn).toBe(1)
						}
						yield* turn1Started.await

						// Isolate B handles 5 HTTP reads calling ensureTurnActive while Isolate A holds Turn 1.
						for (let i = 0; i < 5; i += 1) {
							yield* isoB.runner.ensureTurnActive(sessionId, WORKSPACE_ID)
						}

						// Isolate B also accepts M2 while Isolate A is still running Turn 1.
						const m2 = yield* isoB.runner.sendUserMessage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							text: "M2",
						})
						expect(m2.status).toBe("ok")
						if (m2.status === "ok") {
							expect(m2.started).toBe(false)
							expect(m2.turn).toBe(2)
						}

						// Assert 0 recovery strikes, 0 duplicate turn executions, and M2 persisted in SQLite.
						expect(store.getState().recoveryStrikes).toEqual([])
						expect(executedTurns).toHaveLength(1)
						const pendingRow = db.prepare("SELECT COUNT(*) AS c FROM pending_inputs").get() as {
							readonly c: number
						}
						expect(pendingRow.c).toBe(1)

						// Isolate A reads queued messages directly from SQLite (not isolate RAM).
						const queuedSeenOnA = yield* isoA.runner.getQueuedMessages(sessionId)
						expect(queuedSeenOnA.map((m) => m.text)).toEqual(["M2"])

						// Release Turn 1 on Isolate A -> Isolate A drains M2 from SQLite and completes Turn 2.
						yield* releaseTurn1.open
						yield* waitUntilCondition(() => {
							const s = store.getState()
							return s.status === "idle" && s.turn === 2
						}, "Isolate A to drain M2 from SQLite and settle Turn 2")

						expect(executedTurns).toEqual([
							{ turn: 1, input: ["M1"] },
							{ turn: 2, input: ["M2"] },
						])
						expect(store.getState().recoveryStrikes).toEqual([])
						const pendingAfter = db.prepare("SELECT COUNT(*) AS c FROM pending_inputs").get() as {
							readonly c: number
						}
						expect(pendingAfter.c).toBe(0)
					} finally {
						yield* releaseTurn1.open
						yield* Scope.close(isoA.scope, Exit.void)
						yield* Scope.close(isoB.scope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
		}
	})

	it("drives autonomous SessionDO recovery alarms with alarm-only strikes, survives isolate replacement, and seals after 3 strikes in 15m", async () => {
		const db = new DatabaseSync(":memory:")
		const sql = makeNodeDoSql(db)
		let clockMs = 1_700_000_200_000
		let scheduledAlarmAt: number | null = null
		let activeRecoveryDriver: SessionRecoveryDriverService | undefined

		const controller = makeSessionObjectController({
			sql,
			alarmPlatform: {
				setAlarm: (atMs) => {
					scheduledAlarmAt = atMs
				},
				deleteAlarm: () => {
					scheduledAlarmAt = null
				},
			},
			now: () => clockMs,
			recoveryDriver: {
				recoverSession: (sid, wid) =>
					activeRecoveryDriver === undefined
						? Effect.void
						: activeRecoveryDriver.recoverSession(sid, wid),
			},
			recoveryTickMs: RECOVERY_TICK_INTERVAL_MS,
		})

		const sessionClientLayer = Layer.succeed(SessionClient, {
			forSession: () => controller,
		})
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const sessionId = SessionId.make("sesn_alarm_recovery_01")

		const turn1StartedOnA = Latch.makeUnsafe(false)
		const neverResolvesOnA = Latch.makeUnsafe(false)
		const harnessA = makeStubHarness((args) =>
			Effect.gen(function* () {
				if (args.turn === 1) {
					yield* turn1StartedOnA.open
					yield* neverResolvesOnA.await
				}
				return makeReply("never-returned-from-dead-isolate")
			}),
		)

		const recoveredTurns: Array<{
			readonly turn: number
			readonly input: ReadonlyArray<string>
		}> = []
		const harnessB = makeStubHarness((args) =>
			Effect.sync(() => {
				recoveredTurns.push({ turn: args.turn, input: args.input })
				return makeReply(`Recovered: ${args.input.join(" + ")}`)
			}),
		)

		const readRecoveryJob = () =>
			db
				.prepare("SELECT job_id, kind, due_at FROM alarm_jobs WHERE job_id = ?")
				.get(RECOVERY_JOB_ID) as
				| { readonly job_id: string; readonly kind: string; readonly due_at: number }
				| undefined

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					// Part A: Isolate A starts Turn 1 & queues M2, then dies (scope closed, RAM discarded).
					const isoA = yield* makeIsolatedRunner(sessionClientLayer, tenantMem.layer, harnessA)
					yield* openTestSession(isoA.runner, sessionId)

					const m1 = yield* isoA.runner.sendUserMessage({
						session_id: sessionId,
						workspace_id: WORKSPACE_ID,
						text: "M1",
					})
					expect(m1.status).toBe("ok")
					yield* turn1StartedOnA.await

					const m2 = yield* isoA.runner.sendUserMessage({
						session_id: sessionId,
						workspace_id: WORKSPACE_ID,
						text: "M2",
					})
					expect(m2.status).toBe("ok")

					// Verify SessionDO armed RECOVERY_JOB_ID for T0 + RECOVERY_TICK_INTERVAL_MS.
					const initialJob = readRecoveryJob()
					expect(initialJob).toEqual({
						job_id: RECOVERY_JOB_ID,
						kind: RECOVERY_JOB_KIND,
						due_at: clockMs + RECOVERY_TICK_INTERVAL_MS,
					})
					expect(scheduledAlarmAt).not.toBeNull()

					const activeRunId = controller.store.getState().activeRunId
					expect(activeRunId).not.toBeNull()

					// Discard Isolate A completely (simulates deploy replacing isolate; zero HTTP requests arrive).
					yield* Scope.close(isoA.scope, Exit.void)

					// Spin up fresh Isolate B with empty RAM as the SessionRecoveryDriver.
					const isoB = yield* makeIsolatedRunner(sessionClientLayer, tenantMem.layer, harnessB)
					try {
						activeRecoveryDriver = {
							recoverSession: (sid, wid) =>
								isoB.runner.recoverSessionFromAlarm(SessionId.make(sid), WorkspaceId.make(wid)),
						}

						// Heartbeat refreshed at T0 + 15s -> firing scheduled RECOVERY_JOB_KIND at T0 + 30s
						// sees fresh heartbeat (< 30s), records 0 strikes, and reschedules to T0 + 45s.
						clockMs += 15_000
						const heartbeatOk = yield* controller.heartbeatRun(activeRunId!)
						expect(heartbeatOk).toBe(true)

						clockMs += 15_000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(controller.store.getState().recoveryStrikes).toEqual([])
						expect(recoveredTurns).toEqual([])
						expect(readRecoveryJob()?.due_at).toBe(clockMs + 15_000)

						// Advance to T0 + 45s (heartbeat now stale >= 30s) and fire alarm:
						// records 1 strike, drives recovery on fresh Isolate B, recovers Turn 1,
						// AND drains M2 from SQLite pending_inputs into Turn 2 with ZERO HTTP requests!
						clockMs += 15_000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))

						yield* waitUntilCondition(() => {
							const s = controller.store.getState()
							return s.status === "idle" && s.turn === 2
						}, "SessionDO alarm to recover Turn 1 and drain M2 into Turn 2 on fresh Isolate B")

						expect(recoveredTurns).toEqual([
							{ turn: 1, input: ["M1"] },
							{ turn: 2, input: ["M2"] },
						])
						const pendingAfter = db.prepare("SELECT COUNT(*) AS c FROM pending_inputs").get() as {
							readonly c: number
						}
						expect(pendingAfter.c).toBe(0)
						expect(readRecoveryJob()).toBeUndefined()

						// Part B: 3 stale recovery alarms within 15 minutes seal with recovery_exhausted.
						activeRecoveryDriver = undefined
						const hungHarness = makeStubHarness(() => Effect.never)
						const isoHung = yield* makeIsolatedRunner(
							sessionClientLayer,
							tenantMem.layer,
							hungHarness,
						)
						try {
							const m3 = yield* isoHung.runner.sendUserMessage({
								session_id: sessionId,
								workspace_id: WORKSPACE_ID,
								text: "M3-crash-loop",
							})
							expect(m3.status).toBe("ok")
							yield* waitUntilCondition(
								() => controller.store.getDetails().open_model_request_id !== null,
								"Turn 3 open_model_request_id to be recorded",
							)
						} finally {
							// Crash the hung isolate before firing 3 stale recovery ticks.
							yield* Scope.close(isoHung.scope, Exit.void)
						}

						// Strike 1
						clockMs += RECOVERY_TICK_INTERVAL_MS
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(controller.store.getState().recoveryStrikes).toHaveLength(1)
						expect(controller.store.getState().status).toBe("running")

						// Strike 2
						clockMs += RECOVERY_TICK_INTERVAL_MS
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(controller.store.getState().recoveryStrikes).toHaveLength(2)
						expect(controller.store.getState().status).toBe("running")

						// Strike 3 -> seals directly in SessionDO even with no recovery driver!
						clockMs += RECOVERY_TICK_INTERVAL_MS
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						const sealedState = controller.store.getState()
						expect(sealedState.status).toBe("idle")
						expect(sealedState.lastStopReason).toBe("recovery_exhausted")
						expect(sealedState.recoveryStrikes).toHaveLength(3)
						expect(controller.store.getDetails().open_model_request_id).toBeNull()
						expect(readRecoveryJob()).toBeUndefined()

						const events = controller.store.listEvents({ limit: 200 }).data
						const turn3Error = events.findLast((e) => e.turn === 3 && e.type === "session.error")
						const turn3Idle = events.findLast(
							(e) => e.turn === 3 && e.type === "session.status_idle",
						)
						expect(turn3Error).toBeDefined()
						expect(JSON.parse(turn3Error!.payloadJson)).toMatchObject({
							type: "session.error",
							error: { type: "recovery_exhausted" },
						})
						expect(turn3Idle).toBeDefined()
						expect(JSON.parse(turn3Idle!.payloadJson)).toMatchObject({
							type: "session.status_idle",
							stop_reason: { type: "retries_exhausted" },
						})
						expect(controller.store.countPendingOutbox()).toBeGreaterThan(0)
					} finally {
						yield* Scope.close(isoB.scope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
		}
	})
})

describe("a session's context", () => {
	/** Follows each read and each stored event with a write to the context, due as soon as the runner pauses. */
	const writesAlongside = (store: ReturnType<typeof makeSessionStore>) => {
		const client = makeSessionClientFromStores(() => store)
		const written: Record<string, number> = {}
		/** Whether each write found the system message in the context. */
		const foundMessage: Array<boolean> = []
		const contextNow = () => decodeSessionExtendedContext(store.getDetails().system_context_json)
		const write = Effect.sync(() => {
			const turn = String(Object.keys(written).length + 1)
			written[turn] = 1
			queueMicrotask(() => {
				const context = contextNow()
				foundMessage.push(context.system_messages !== undefined)
				store.patchDetails({
					system_context_json: JSON.stringify({
						...context,
						turn_completed_at: { ...context.turn_completed_at, [turn]: 1 },
					}),
				})
			})
		})
		const layer = Layer.succeed(SessionClient, {
			...client,
			forSession: (id) => {
				const stub = client.forSession(id)
				return {
					...stub,
					getSnapshot: () => Effect.tap(stub.getSnapshot(), () => write),
					appendEvent: (input) => Effect.tap(stub.appendEvent(input), () => write),
				}
			},
		})
		return { layer, written, foundMessage, contextNow }
	}

	it("keeps what another fiber writes to it while a system message is added", async () => {
		using db = new DatabaseSync(":memory:")
		const { layer, written, foundMessage, contextNow } = writesAlongside(
			makeSessionStore(makeNodeDoSql(db)),
		)
		const tenants = makeTenantClientMemory()
		const sessionId = SessionId.make("sesn_context_write")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { runner, scope } = yield* makeIsolatedRunner(
					layer,
					tenants.layer,
					makeStubHarness(() => Effect.never),
				)
				yield* openTestSession(runner, sessionId)
				yield* Effect.promise(() => Promise.resolve())
				foundMessage.length = 0
				const added = yield* runner
					.sendSystemMessage({
						session_id: sessionId,
						workspace_id: WORKSPACE_ID,
						text: "Answer in French.",
					})
					.pipe(Effect.provideService(References.MaxOpsBeforeYield, 1))
				expect(added.status).toBe("ok")
				yield* Effect.promise(() => Promise.resolve())
				yield* Scope.close(scope, Exit.void)
			}),
		).finally(() => tenants.close())
		expect(Object.keys(written).length).toBeGreaterThan(0)
		expect(foundMessage).toContain(false)
		expect(foundMessage).toContain(true)
		expect(contextNow()).toMatchObject({
			system_messages: ["Answer in French."],
			turn_completed_at: written,
		})
	})

	it("keeps what another fiber writes to it while a turn asks the model", async () => {
		using db = new DatabaseSync(":memory:")
		const { layer, written, contextNow } = writesAlongside(makeSessionStore(makeNodeDoSql(db)))
		const tenants = makeTenantClientMemory()
		const sessionId = SessionId.make("sesn_context_turn")
		await Effect.runPromise(
			Effect.gen(function* () {
				const asked = yield* Latch.make()
				const { runner, scope } = yield* makeIsolatedRunner(
					layer,
					tenants.layer,
					makeStubHarness(() => Effect.andThen(asked.open, Effect.never)),
				)
				yield* openTestSession(runner, sessionId)
				const sent = yield* runner
					.sendUserMessage({ session_id: sessionId, workspace_id: WORKSPACE_ID, text: "Go." })
					.pipe(Effect.provideService(References.MaxOpsBeforeYield, 1))
				expect(sent.status).toBe("ok")
				yield* asked.await
				yield* Effect.promise(() => Promise.resolve())
				expect(contextNow().preview.request_id).toEqual(expect.any(String))
				expect(contextNow().turn_completed_at).toEqual(written)
				yield* Scope.close(scope, Exit.void)
			}),
		).finally(() => tenants.close())
		expect(Object.keys(written).length).toBeGreaterThan(0)
	})
})

it("refuses the outputs of a turn once the session's data is erased", () => {
	using db = new DatabaseSync(":memory:")
	const store = makeSessionStore(makeNodeDoSql(db))
	store.initSession({
		sessionId: "sess_1",
		tenantId: "ws_1",
		agentId: "agnt_1",
		agentVersion: 1,
		environmentId: "env_1",
		harness: "pi",
		model: "model",
	})
	const outputs = { turn: 1, saved_json: "[]", skipped_json: "[]" }
	expect(store.putSessionOutputs(outputs).webhook).toMatchObject({
		sessionId: "sess_1",
		workspaceId: "ws_1",
	})
	store.eraseAll()
	expect(() => store.putSessionOutputs(outputs)).toThrow("has not been initialized")
	expect(store.getSessionOutputs(1)).toBeNull()
	expect(store.countPendingOutbox()).toBe(0)
})

it("sends a turn's outputs webhook from the outbox when its first send fails", async () => {
	using db = new DatabaseSync(":memory:")
	const tenant = makeTenantClientMemory(() => 1000)
	let reachable = false
	const unanswered = Promise.withResolvers<void>()
	const published: Array<string> = []
	const sends: Array<Promise<unknown>> = []
	const controller = makeSessionObjectController({
		sql: makeNodeDoSql(db),
		now: () => 1000,
		alarmPlatform: { setAlarm: () => {}, deleteAlarm: () => {} },
		tenants: tenant.service,
		waitUntil: (sending) => {
			sends.push(sending)
		},
		webhookEvents: {
			publish: (event) =>
				Effect.suspend(() => {
					if (!reachable) {
						// No answer while the test runs, then a failure.
						return Effect.andThen(
							Effect.promise(() => unanswered.promise),
							Effect.die(new Error("The webhook store is unavailable")),
						)
					}
					published.push(`${event.event_type} ${event.event_id}`)
					return Effect.void
				}),
		},
	})
	const queued = () =>
		db.prepare("SELECT count(*) AS n FROM tenant_outbox WHERE kind = 'outputs_webhook'").get()
	try {
		controller.store.initSession({
			sessionId: "sess_1",
			tenantId: "ws_1",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "model",
		})
		const outputs = { turn: 1, saved_json: "[]", skipped_json: "[]" }
		// The record is answered while the send has no answer yet.
		expect(await Effect.runPromise(controller.putSessionOutputs(outputs))).toMatchObject(outputs)
		expect(published).toEqual([])
		expect(queued()).toMatchObject({ n: 1 })
		reachable = true
		await controller.fireAlarm(5000)
		expect(published).toEqual(["session.outputs_recorded evt_session_outputs_sess_1_1"])
		expect(queued()).toMatchObject({ n: 0 })
		await controller.fireAlarm(60_000)
		expect(published).toHaveLength(1)
		// A send that succeeds at once leaves nothing for the alarm.
		await Effect.runPromise(controller.putSessionOutputs({ ...outputs, turn: 2 }))
		await sends.at(-1)
		expect(published.at(-1)).toBe("session.outputs_recorded evt_session_outputs_sess_1_2")
		expect(queued()).toMatchObject({ n: 0 })
	} finally {
		unanswered.resolve()
		await Promise.all(sends)
		tenant.close()
	}
})

for (const cause of ["recovery_strike", "abandon_interrupted_turn"] as const) {
	it.each([null, "request"])(
		"commits " + cause + " exactly once for request %s",
		async (openRequestId) => {
			using db = new DatabaseSync(":memory:")
			const sql = makeNodeDoSql(db)
			const getStore = () => makeSessionStore(sql, { now: () => 1000 })
			const published: Array<string> = []
			const tenant = makeTenantClientMemory(() => 1000)
			const controller = () =>
				makeSessionObjectController({
					sql,
					now: () => 1000,
					alarmPlatform: { setAlarm: () => {}, deleteAlarm: () => {} },
					tenants: tenant.service,
					webhookEvents: {
						publish: (event) =>
							Effect.sync(() => {
								published.push(event.event_id)
							}),
					},
				})
			const first = controller()
			const store = first.store
			store.initSession({
				sessionId: "sess_1",
				tenantId: "ws_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "model",
			})
			await Effect.runPromise(first.applyAction({ type: "start_turn", runId: "first" }))
			await first.fireAlarm(5000)
			await store.appendEvent({
				turn: 1,
				eventId: "start",
				type: "session.status_running",
				payload: { type: "session.status_running", turn: 1 },
			})
			const usage = { input_tokens: 14, output_tokens: 7 }
			store.patchDetails({
				model_requests_started: 2,
				open_model_request_id: openRequestId,
				interrupted: cause === "abandon_interrupted_turn",
				system_context_json: JSON.stringify({ ...DEFAULT_EXTENDED_CONTEXT, turn_usage: usage }),
			})
			if (openRequestId !== null) {
				store.putToolConfirmation({
					turn: 1,
					id: "confirmation",
					tool_use_id: "call",
					tool_name: "tool",
					input_json: "{}",
					kind: "confirmation",
				})
			}
			const fence = { turn: 1, segment: 2, openRequestId }
			expect(store.failRunningTurn({ ...fence, segment: 1 }, cause)).toBeNull()
			expect(store.failRunningTurn({ ...fence, openRequestId: "old" }, cause)).toBeNull()
			expect(store.getState().recoveryStrikes).toEqual([])
			if (cause === "recovery_strike") {
				store.failRunningTurn(fence, cause, 100)
				store.failRunningTurn(fence, cause, 200)
			}
			db.exec(
				"CREATE TEMP TRIGGER crash BEFORE INSERT ON tenant_outbox WHEN NEW.kind = 'idle_webhook' BEGIN SELECT RAISE(ABORT, 'crash'); END",
			)
			expect(() => store.failRunningTurn(fence, cause)).toThrow("crash")
			db.exec("DROP TRIGGER crash")
			expect(store.getState().status).toBe("running")
			expect(store.listPendingToolConfirmations()).toHaveLength(openRequestId === null ? 0 : 1)
			expect(store.getLatestSeq()).toBe(1)
			getStore().failRunningTurn(fence, cause)
			const reopened = getStore()
			expect(reopened.failRunningTurn(fence, cause)).toBeNull()
			expect(reopened.getState().status).toBe("idle")
			expect(reopened.listPendingToolConfirmations()).toHaveLength(0)
			const rows = reopened.listEvents({ limit: 20 }).data
			expect(rows.map((row) => row.type)).toEqual([
				"session.status_running",
				...(openRequestId === null ? [] : ["span.model_request_end"]),
				...(cause === "recovery_strike" ? ["session.error"] : []),
				"session.status_idle",
			])
			if (cause === "recovery_strike") {
				expect(JSON.parse(rows.at(-2)!.payloadJson)).toMatchObject({
					error: { type: "recovery_exhausted" },
				})
			}
			expect(JSON.parse(rows.at(-1)!.payloadJson)).toMatchObject({
				usage,
				stop_reason: { type: cause === "recovery_strike" ? "retries_exhausted" : "interrupted" },
				...(openRequestId === null ? {} : { event_ids: ["call"] }),
			})
			expect(rows.at(-1)?.eventId).toBe(submittedSessionEventId("sess_1", "idle:1:2"))
			expect(
				db.prepare("SELECT count(*) AS n FROM tenant_outbox WHERE kind = 'run_summary'").get(),
			).toMatchObject({ n: 1 })
			expect(reopened.blocksErasure()).toBe(true)
			const fresh = controller()
			try {
				await fresh.fireAlarm(1000 + RECOVERY_TICK_INTERVAL_MS)
				await fresh.fireAlarm(6000 + RECOVERY_TICK_INTERVAL_MS)
				await fresh.fireAlarm(12_000 + RECOVERY_TICK_INTERVAL_MS)
				expect(published).toEqual(["evt_session_sess_1_" + rows.at(-1)?.seq])
				expect(reopened.blocksErasure()).toBe(false)
			} finally {
				tenant.close()
			}
			reopened.applyAction({ type: "start_turn", runId: "next" })
			expect(reopened.failRunningTurn(fence, cause)).toBeNull()
			expect(reopened.getState()).toMatchObject({ turn: 2, status: "running" })
		},
	)
}
