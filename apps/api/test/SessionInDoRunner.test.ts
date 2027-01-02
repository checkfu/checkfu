import { DatabaseSync } from "node:sqlite"
import { SessionId, toolConfirmationId } from "@checkfu/domain/Session"
import type { Harness, HarnessReply, HarnessTurnInput, TurnFailed } from "@checkfu/domain/Session"
import { turnOperationId } from "@checkfu/pi/session-protocol"
import { emptyTokenCounts } from "@checkfu/pi/usage"
import { ADMISSION_WAIT_MS } from "@checkfu/sdk/Limits"
import { BudgetId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Latch from "effect/Latch"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import { describe, expect, it, vi } from "vitest"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeSessionObjectController } from "../src/Session/Session.do.ts"
import type { SessionObjectController, SessionObjectShape } from "../src/Session/Session.do.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionClientService, SessionStub } from "../src/Session/SessionClient.ts"
import { SessionEventBus, SessionEventBusRemoteLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerRemoteLive } from "../src/Session/SessionRunner.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "../src/Session/SessionState.ts"
import { MAX_OUTBOX_FLUSH_BATCH } from "../src/Session/SessionStore.ts"
import type { EndTurnSegmentInput, SessionEventRow } from "../src/Session/SessionStore.ts"
import { makeNodeDoSql } from "../src/Sqlite/NodeSqlStorage.ts"
import type { DoSql } from "../src/Sqlite/SqlStorage.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { killedAtWrite } from "./helpers/KilledWrites.ts"

const WORKSPACE_ID = WorkspaceId.make("wksp_in_do_runner")
const NOOP_ALARM = { setAlarm: () => {}, deleteAlarm: () => {} }

const makeReply = (text: string): HarnessReply => ({
	thinking: null,
	text,
	input_tokens: 12,
	output_tokens: 8,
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

/**
 * Simulates the real Cloudflare DO JSRPC boundary:
 * 1. Fresh per-RPC `Scope` closed immediately when the RPC returns (Pitfall 1).
 * 2. `structuredClone` on wire args and return values (Pitfall 3).
 * 3. Eager `Stream.peel(..., Sink.head())` on `subscribeEvents` matching Alchemy's `toRpcStream` (Pitfall 2).
 */
const makeSimulatedDoRpcClient = (getController: (sessionId: string) => SessionObjectShape) => {
	const rpcCounts = new Map<string, number>()
	const record = (method: string) => rpcCounts.set(method, (rpcCounts.get(method) ?? 0) + 1)

	const runInPerRpcScope = <A>(effect: Effect.Effect<A>): Effect.Effect<A> =>
		Effect.gen(function* () {
			const perRpcScope = Scope.makeUnsafe()
			try {
				return structuredClone(yield* effect.pipe(Effect.provideService(Scope.Scope, perRpcScope)))
			} finally {
				yield* Scope.close(perRpcScope, Exit.void)
			}
		})

	const service: SessionClientService = {
		forSession: (sessionId) => {
			const c = getController(sessionId)
			const w0 =
				<A>(name: keyof SessionObjectShape & string, fn: () => Effect.Effect<A>) =>
				() =>
					Effect.suspend(() => {
						record(name)
						return runInPerRpcScope(fn())
					})
			const w1 =
				<T, A>(name: keyof SessionObjectShape & string, fn: (a: T) => Effect.Effect<A>) =>
				(a: T) =>
					Effect.suspend(() => {
						record(name)
						return runInPerRpcScope(fn(structuredClone(a)))
					})
			const w2 =
				<T1, T2, A>(
					name: keyof SessionObjectShape & string,
					fn: (a: T1, b: T2) => Effect.Effect<A>,
				) =>
				(a: T1, b: T2) =>
					Effect.suspend(() => {
						record(name)
						return runInPerRpcScope(fn(structuredClone(a), structuredClone(b)))
					})
			const w3 =
				<T1, T2, T3, A>(
					name: keyof SessionObjectShape & string,
					fn: (a: T1, b: T2, d: T3) => Effect.Effect<A>,
				) =>
				(a: T1, b: T2, d: T3) =>
					Effect.suspend(() => {
						record(name)
						return runInPerRpcScope(fn(structuredClone(a), structuredClone(b), structuredClone(d)))
					})
			return {
				init: w1("init", c.init),
				getMeta: w0("getMeta", c.getMeta),
				getState: w0("getState", c.getState),
				getSnapshot: w0("getSnapshot", c.getSnapshot),
				getUnreportedSpend: w0("getUnreportedSpend", c.getUnreportedSpend),
				slot: w0("slot", c.slot),
				archive: w0("archive", c.archive),
				applyAction: w1("applyAction", c.applyAction),
				failInterruptedTurn: w1("failInterruptedTurn", c.failInterruptedTurn),
				endTurnSegment: w1("endTurnSegment", c.endTurnSegment),
				submitUserInput: w1("submitUserInput", c.submitUserInput),
				listPendingInputs: w0("listPendingInputs", c.listPendingInputs),
				cancelPendingInput: w1("cancelPendingInput", c.cancelPendingInput),
				moveAgentVersion: w1("moveAgentVersion", c.moveAgentVersion),
				agentVersionAt: w1("agentVersionAt", c.agentVersionAt),
				steerPendingInput: w2("steerPendingInput", c.steerPendingInput),
				listScheduledInputs: w0("listScheduledInputs", c.listScheduledInputs),
				scheduleUserMessage: w1("scheduleUserMessage", c.scheduleUserMessage),
				wakeForProcess: w1("wakeForProcess", c.wakeForProcess),
				resultTakenBy: w1("resultTakenBy", c.resultTakenBy),
				countPendingInputs: w0("countPendingInputs", c.countPendingInputs),
				recordSubagentSession: w2("recordSubagentSession", c.recordSubagentSession),
				listSubagentSessions: w0("listSubagentSessions", c.listSubagentSessions),
				importHistory: w1("importHistory", c.importHistory),
				drainPendingInputs: w1("drainPendingInputs", c.drainPendingInputs),
				heartbeatRun: w1("heartbeatRun", c.heartbeatRun),
				appendEvent: w1("appendEvent", c.appendEvent),
				listEvents: w1("listEvents", c.listEvents),
				archiveTurns: w1("archiveTurns", c.archiveTurns),
				getLatestSeq: w0("getLatestSeq", c.getLatestSeq),
				historyScope: w1("historyScope", c.historyScope),
				historyPassages: w1("historyPassages", c.historyPassages),
				searchHistory: w1("searchHistory", c.searchHistory),
				readHistory: w1("readHistory", c.readHistory),
				getRun: w1("getRun", c.getRun),
				getRunForEvent: w1("getRunForEvent", c.getRunForEvent),
				findInput: w1("findInput", c.findInput),
				getTurnActor: w1("getTurnActor", c.getTurnActor),
				getRunBudgetReport: w2("getRunBudgetReport", c.getRunBudgetReport),
				getTurnOpener: w1("getTurnOpener", c.getTurnOpener),
				getFirstTurn: w0("getFirstTurn", c.getFirstTurn),
				readTurnEvents: w2("readTurnEvents", c.readTurnEvents),
				getRunCommits: w1("getRunCommits", c.getRunCommits),
				listRuns: w1("listRuns", c.listRuns),
				subscribeEvents: (sid) =>
					Stream.unwrap(
						Effect.gen(function* () {
							record("subscribeEvents")
							const streamScope = Scope.makeUnsafe()
							const [head, rest] = yield* Stream.peel(
								c.subscribeEvents(structuredClone(sid)),
								Sink.head(),
							).pipe(
								Effect.provideService(Scope.Scope, streamScope),
								Effect.onError((cause) => Scope.close(streamScope, Exit.failCause(cause))),
							)
							const reassembled = Option.isSome(head)
								? Stream.concat(Stream.succeed(head.value), rest)
								: rest
							return reassembled.pipe(
								Stream.map((chunk) => structuredClone(chunk)),
								Stream.ensuring(Scope.close(streamScope, Exit.void)),
							)
						}),
					),
				recordStep: w1("recordStep", c.recordStep),
				exportForkSnapshot: w2("exportForkSnapshot", c.exportForkSnapshot),
				importForkEvents: w3("importForkEvents", c.importForkEvents),
				receiveTenantBudgetStop: w0("receiveTenantBudgetStop", c.receiveTenantBudgetStop),
				getDetails: w0("getDetails", c.getDetails),
				patchDetails: w1("patchDetails", c.patchDetails),
				patchSettings: w2("patchSettings", c.patchSettings),
				selectRuntime: w1("selectRuntime", c.selectRuntime),
				changeMount: w1("changeMount", c.changeMount),
				putToolConfirmation: w1("putToolConfirmation", c.putToolConfirmation),
				getToolConfirmation: w1("getToolConfirmation", c.getToolConfirmation),
				callToolUrl: w1("callToolUrl", c.callToolUrl),
				answerToolCallback: w1("answerToolCallback", c.answerToolCallback),
				commitToolAnswer: w1("commitToolAnswer", c.commitToolAnswer),
				resolveToolConfirmation: w1("resolveToolConfirmation", c.resolveToolConfirmation),
				listPendingToolConfirmations: w1(
					"listPendingToolConfirmations",
					c.listPendingToolConfirmations,
				),
				putSessionOutputs: w1("putSessionOutputs", c.putSessionOutputs),
				getSessionOutputs: w1("getSessionOutputs", c.getSessionOutputs),
				listSessionOutputs: w1("listSessionOutputs", c.listSessionOutputs),
				admitModelRequest: w1("admitModelRequest", c.admitModelRequest),
				admitSubagentRequest: w1("admitSubagentRequest", c.admitSubagentRequest),
				recordSubagentSpend: w1("recordSubagentSpend", c.recordSubagentSpend),
				spentLimit: w1("spentLimit", c.spentLimit),
				settleModelRequest: w1("settleModelRequest", c.settleModelRequest),
				getModelRequest: w1("getModelRequest", c.getModelRequest),
				listModelRequests: w1("listModelRequests", c.listModelRequests),
				getUsageSummary: w0("getUsageSummary", c.getUsageSummary),
				forkAttempt: w1("forkAttempt", c.forkAttempt),
				readIdempotency: w1("readIdempotency", c.readIdempotency),
				claimIdempotency: w1("claimIdempotency", c.claimIdempotency),
				flushTenantOutbox: w0("flushTenantOutbox", c.flushTenantOutbox),
				expediteTurnEndSync: w0("expediteTurnEndSync", c.expediteTurnEndSync),
				pendingOutboxCount: w0("pendingOutboxCount", c.pendingOutboxCount),
				requestDeletion: w1("requestDeletion", c.requestDeletion),
				beginDeletion: w1("beginDeletion", c.beginDeletion),
				driveDeletionCleanup: w0("driveDeletionCleanup", c.driveDeletionCleanup),
				settleArchiveWebhook: w0("settleArchiveWebhook", c.settleArchiveWebhook),
				driveArchiveTeardown: w0("driveArchiveTeardown", c.driveArchiveTeardown),
				beginPublish: w1("beginPublish", c.beginPublish),
				finishPublish: w0("finishPublish", c.finishPublish),
				abandonFork: w0("abandonFork", c.abandonFork),
				abandonOpen: w1("abandonOpen", c.abandonOpen),
				erase: w0("erase", c.erase),
				runnerOpenSession: w1("runnerOpenSession", c.runnerOpenSession),
				runnerSendInitialMessages: w1("runnerSendInitialMessages", c.runnerSendInitialMessages),
				runnerSendUserMessage: w1("runnerSendUserMessage", c.runnerSendUserMessage),
				runnerSteerQueuedMessage: w1("runnerSteerQueuedMessage", c.runnerSteerQueuedMessage),
				runnerSendSystemMessage: w1("runnerSendSystemMessage", c.runnerSendSystemMessage),
				runnerChangeContext: w1("runnerChangeContext", c.runnerChangeContext),
				runnerSendUserInterrupt: w1("runnerSendUserInterrupt", c.runnerSendUserInterrupt),
				runnerAnswerToolConfirmation: w1(
					"runnerAnswerToolConfirmation",
					c.runnerAnswerToolConfirmation,
				),
				runnerReturnCustomToolResult: w1(
					"runnerReturnCustomToolResult",
					c.runnerReturnCustomToolResult,
				),
				runnerArchiveSession: w2("runnerArchiveSession", c.runnerArchiveSession),
				runnerDeleteSession: w2("runnerDeleteSession", c.runnerDeleteSession),
				runnerWaitForTurnSettlement: w3(
					"runnerWaitForTurnSettlement",
					c.runnerWaitForTurnSettlement,
				),
				awaitAdmission: w1("awaitAdmission", c.awaitAdmission),
				dropLateInputs: w1("dropLateInputs", c.dropLateInputs),
				runnerBeginModelUsage: w1("runnerBeginModelUsage", c.runnerBeginModelUsage),
				runnerSettleModelUsage: w1("runnerSettleModelUsage", c.runnerSettleModelUsage),
			} satisfies SessionStub
		},
	}

	return {
		service,
		layer: Layer.succeed(SessionClient, service),
		countOf: (method: string): number => rpcCounts.get(method) ?? 0,
		resetCounts: () => rpcCounts.clear(),
	}
}

const makeOpenSessionInput = (sessionId: SessionId) => ({
	session_id: sessionId,
	workspace_id: WORKSPACE_ID,
	agent_id: "agnt_in_do",
	agent_version: 1,
	environment_id: "env_in_do",
	harness: "pi",
	agent_default_model_spend_limit_micro_usd: null,
	model: "openai/gpt-4o-mini",
	title: "In-DO Runner Test",
	metadata_json: "{}",
	resources: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	vault_ids: [],
})

const buildRemoteRunner = (
	rpcLayer: Layer.Layer<SessionClient>,
	repoLayer: ReturnType<typeof makeRepoClientMemory>["layer"],
	scope: Scope.Scope,
) =>
	Layer.buildWithScope(
		SessionRunnerRemoteLive.pipe(
			Layer.provide([rpcLayer, repoLayer, makeTenantClientMemory().layer]),
		),
		scope,
	).pipe(Effect.flatMap((services) => SessionRunner.pipe(Effect.provide(services))))

const buildRemoteBus = (rpcLayer: Layer.Layer<SessionClient>, scope: Scope.Closeable) =>
	Layer.buildWithScope(SessionEventBusRemoteLive.pipe(Layer.provide(rpcLayer)), scope).pipe(
		Effect.flatMap((services) => SessionEventBus.pipe(Effect.provide(services))),
	)

describe("In-DO SessionRunner and cross-isolate SSE event fan-out", () => {
	it("delivers committed events across isolates without deadlocking idle SSE subscribers and executes turns inside SessionDO with 0 internal RPC hops", async () => {
		const db = new DatabaseSync(":memory:")
		const clockMs = 1_700_500_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const turnStarted = Latch.makeUnsafe(false)
		const releaseTurn = Latch.makeUnsafe(false)
		const harnessCalls: Array<HarnessTurnInput> = []

		const controller = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: tenantMem.service,
			repos: repoMem.service,
			harness: makeStubHarness((args) =>
				Effect.gen(function* () {
					harnessCalls.push(args)
					yield* turnStarted.open
					yield* releaseTurn.await
					return makeReply(`In-DO reply to: ${args.input.join(" + ")}`)
				}),
			),
		})
		const remoteRpc = makeSimulatedDoRpcClient(() => controller)
		const sessionId = SessionId.make("sesn_in_do_sse_01")

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const sseScope = yield* Scope.make()
					const callerScope = yield* Scope.make()
					// Isolate A: SSE subscriber isolate; Isolate B: remote API caller isolate.
					const sseBus = yield* buildRemoteBus(remoteRpc.layer, sseScope)
					const callerRunner = yield* buildRemoteRunner(remoteRpc.layer, repoMem.layer, callerScope)

					try {
						// 1. Open session from Isolate B via single runnerOpenSession RPC; verify DateTime.Utc rebuilt cleanly.
						const opened = yield* callerRunner.openSession(makeOpenSessionInput(sessionId))
						expect(opened.id).toBe(sessionId)
						expect(opened.status).toBe("idle")
						expect(DateTime.isUtc(opened.created_at)).toBe(true)
						expect(DateTime.isUtc(opened.updated_at)).toBe(true)

						// 2. Idle session MUST NOT deadlock subscribeEvents() / SessionEventBusRemoteLive.open().
						const idleSubOpt = yield* sseBus
							.open(sessionId)
							.pipe(Effect.timeoutOption("500 millis"))
						expect(Option.isSome(idleSubOpt)).toBe(true)
						if (Option.isNone(idleSubOpt)) {
							throw new Error("Expected idle SSE subscription to open without deadlocking")
						}
						const liveSub = idleSubOpt.value
						const collectedFiber = yield* Effect.forkChild(
							liveSub.stream.pipe(
								Stream.takeUntil((row) => row.type === "session.status_idle"),
								Stream.runCollect,
							),
						)

						// 3. Isolate B triggers turn 1 via runnerSendUserMessage (per-RPC scope closes right after return!).
						remoteRpc.resetCounts()
						const sent = yield* callerRunner.sendUserMessage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							text: "hello in-do runner",
						})
						expect(sent.status).toBe("ok")
						if (sent.status !== "ok") {
							throw new Error("Expected sendUserMessage to succeed")
						}
						expect(sent.started).toBe(true)
						expect(sent.turn).toBe(1)

						// Forked turn fiber MUST survive past runnerSendUserMessage's closed per-RPC scope.
						const startedInTime = yield* turnStarted.await.pipe(Effect.timeoutOption("1 second"))
						expect(Option.isSome(startedInTime)).toBe(true)
						expect(harnessCalls).toHaveLength(1)
						expect(harnessCalls[0]?.input).toEqual(["hello in-do runner"])

						// Model usage RPCs for the running turn fold into 1 DO RPC each with 0 internal SessionStore hops.
						const begun = yield* callerRunner.beginModelUsage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							request_id: "req_in_do_1",
							turn: 1,
							provider: "openai",
							model: "gpt-4o-mini",
						})
						expect(begun).toEqual({ allowed: true })
						expect(remoteRpc.countOf("runnerBeginModelUsage")).toBe(1)
						expect(remoteRpc.countOf("getMeta")).toBe(0)
						expect(remoteRpc.countOf("getSnapshot")).toBe(0)
						expect(remoteRpc.countOf("applyAction")).toBe(0)
						expect(remoteRpc.countOf("admitModelRequest")).toBe(0)

						const settled = yield* callerRunner.settleModelUsage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							agent_id: "agnt_in_do",
							request_id: "req_in_do_1",
							status: "settled",
							input_tokens: 12,
							output_tokens: 8,
							total_tokens: 20,
							cost_micro_usd: 15,
							priced: true,
						})
						expect(settled).toEqual({ ok: true, abortRunaway: false })
						expect(remoteRpc.countOf("runnerSettleModelUsage")).toBe(1)
						expect(remoteRpc.countOf("settleModelRequest")).toBe(0)
						expect(remoteRpc.countOf("applyAction")).toBe(0)
						expect(remoteRpc.countOf("getState")).toBe(0)

						yield* releaseTurn.open
						const receivedOpt = yield* Fiber.join(collectedFiber).pipe(
							Effect.timeoutOption("2 seconds"),
						)
						expect(Option.isSome(receivedOpt)).toBe(true)
						if (Option.isNone(receivedOpt)) {
							throw new Error("Expected Isolate A SSE stream to receive committed turn events")
						}
						const receivedRows: ReadonlyArray<SessionEventRow> = receivedOpt.value
						expect(receivedRows.map((row) => row.type)).toEqual([
							"user.message",
							"session.status_running",
							"span.model_request_start",
							"agent.message",
							"span.model_request_end",
							"session.status_idle",
						])
						expect(receivedRows.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6])

						// 4. Assert 0 remote RPC hops for internal SessionStore reads/writes during the entire turn.
						expect(remoteRpc.countOf("runnerSendUserMessage")).toBe(1)
						for (const internalMethod of [
							"getMeta",
							"getState",
							"getSnapshot",
							"getUnreportedSpend",
							"getDetails",
							"patchDetails",
							"applyAction",
							"submitUserInput",
							"listPendingInputs",
							"cancelPendingInput",
							"moveAgentVersion",
							"agentVersionAt",
							"listScheduledInputs",
							"scheduleUserMessage",
							"wakeForProcess",
							"countPendingInputs",
							"recordSubagentSession",
							"listSubagentSessions",
							"importHistory",
							"drainPendingInputs",
							"heartbeatRun",
							"appendEvent",
							"listEvents",
							"recordStep",
							"readIdempotency",
							"claimIdempotency",
							"admitModelRequest",
							"settleModelRequest",
							"getToolConfirmation",
							"resolveToolConfirmation",
							"listPendingToolConfirmations",
						]) {
							expect(
								remoteRpc.countOf(internalMethod),
								`Internal SessionStore RPC ${internalMethod} must be 0 during in-DO turn`,
							).toBe(0)
						}

						// Once the turn has ended, a model request for it is refused and nothing settles.
						remoteRpc.resetCounts()
						const late = {
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							request_id: "req_in_do_late",
							turn: 1,
							provider: "openai",
							model: "gpt-4o-mini",
						}
						expect(yield* callerRunner.beginModelUsage(late)).toEqual({
							allowed: false,
							reason: "turn_ended",
						})
						expect(remoteRpc.countOf("runnerBeginModelUsage")).toBe(1)
						expect(remoteRpc.countOf("admitModelRequest")).toBe(0)
						expect(
							yield* callerRunner.settleModelUsage({
								...late,
								agent_id: "agnt_in_do",
								status: "settled",
								input_tokens: 1,
								output_tokens: 1,
								total_tokens: 2,
								cost_micro_usd: 1,
								priced: true,
							}),
						).toEqual({ ok: false, abortRunaway: false })

						yield* liveSub.close
					} finally {
						yield* releaseTurn.open
						yield* Scope.close(sseScope, Exit.void)
						yield* Scope.close(callerScope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it("stops the run of a session made for one request and deletes it when the request never did", async () => {
		const db = new DatabaseSync(":memory:")
		let clockMs = 1_700_550_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const turnStarted = Latch.makeUnsafe(false)
		const interrupted: Array<number> = []
		const controller = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: tenantMem.service,
			repos: repoMem.service,
			harness: {
				...makeStubHarness(() => Effect.andThen(turnStarted.open, Effect.never)),
				interrupt: ({ turn }) => Effect.sync(() => void interrupted.push(turn)),
			},
		})
		const rpc = makeSimulatedDoRpcClient(() => controller)
		const sessionId = SessionId.make("sesn_in_do_ends")
		const archiveAt = clockMs + 90_000
		const deleteAt = clockMs + 24 * 60 * 60 * 1000
		const fireAt = (atMs: number) =>
			Effect.promise(() => {
				clockMs = atMs
				return controller.fireAlarm(atMs)
			})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
					const unset = yield* Effect.flip(
						runner.openSession({ ...makeOpenSessionInput(sessionId), model: "workspace-fast" }),
					)
					expect(unset.message).toContain("no default_fast_model")
					expect(yield* controller.getSnapshot()).toBeNull()
					yield* runner.openSession({
						...makeOpenSessionInput(sessionId),
						ends: { archive_at: archiveAt, delete_at: deleteAt },
					})
					const sent = yield* runner.sendUserMessage({
						session_id: sessionId,
						workspace_id: WORKSPACE_ID,
						text: "answer me",
						event_id: "sevt_ends",
					})
					expect(sent.status).toBe("ok")
					yield* turnStarted.await.pipe(Effect.timeout("2 seconds"))

					yield* fireAt(archiveAt - 1)
					expect(yield* controller.slot()).toBe("live")
					expect((yield* controller.getState()).status).toBe("running")

					yield* fireAt(archiveAt)
					expect(yield* controller.slot()).toBe("archived")
					expect((yield* controller.getState()).status).toBe("terminated")
					expect(interrupted).toContain(1)

					yield* fireAt(deleteAt - 1)
					expect(yield* controller.slot()).toBe("archived")
					yield* fireAt(deleteAt)
					expect(yield* controller.slot()).toBe("deleted")
				}).pipe(Effect.scoped),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it("archives the subagents of a session its timer ends, again after a restart, and before the timer deletes it", async () => {
		let clockMs = 1_700_900_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const databases = new Map<string, DatabaseSync>()
		const objects = new Map<string, SessionObjectController>()
		let unreachable: SessionId | undefined
		const boot = (id: SessionId) => {
			const db = databases.get(id) ?? new DatabaseSync(":memory:")
			databases.set(id, db)
			const object = makeSessionObjectController({
				sql: makeNodeDoSql(db),
				alarmPlatform: NOOP_ALARM,
				now: () => clockMs,
				tenants: tenantMem.service,
				repos: repoMem.service,
				harness: makeStubHarness(() => Effect.never),
				sessionClient: {
					forSession: (other) => {
						const target = objects.get(other)
						if (target === undefined || other === unreachable) {
							throw new Error(`${other} is out of reach`)
						}
						return target
					},
				},
			})
			objects.set(id, object)
			return object
		}
		const parent = SessionId.make("sesn_timer_parent")
		const child = SessionId.make("sesn_timer_child")
		const second = SessionId.make("sesn_timer_second")
		const nested = SessionId.make("sesn_timer_nested")
		const late = SessionId.make("sesn_timer_late")
		const rpc = makeSimulatedDoRpcClient((id) => objects.get(id) ?? boot(SessionId.make(id)))
		const archiveAt = clockMs + 90_000
		const deleteAt = clockMs + 24 * 60 * 60 * 1000
		const fireParentAt = (atMs: number) =>
			Effect.promise(() => {
				clockMs = atMs
				return objects.get(parent)?.fireAlarm(atMs) ?? Promise.resolve()
			})
		const slotOf = (id: SessionId) => objects.get(id)?.slot() ?? Effect.succeed(null)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
					for (const id of [parent, child, second, nested, late]) {
						yield* runner.openSession({
							...makeOpenSessionInput(id),
							...(id === parent ? { ends: { archive_at: archiveAt, delete_at: deleteAt } } : {}),
						})
					}
					yield* boot(parent).recordSubagentSession(child, 1)
					yield* boot(parent).recordSubagentSession(second, 1)
					yield* boot(child).recordSubagentSession(nested, 1)

					unreachable = child
					yield* fireParentAt(archiveAt)
					expect(yield* slotOf(parent)).toBe("archived")
					expect(yield* slotOf(child)).toBe("live")
					expect(yield* slotOf(second)).toBe("archived")

					unreachable = undefined
					boot(parent)
					yield* fireParentAt(archiveAt + 60 * 60 * 1000)
					expect(yield* slotOf(child)).toBe("archived")
					expect(yield* slotOf(nested)).toBe("archived")
					expect(yield* slotOf(late)).toBe("live")

					yield* boot(parent).recordSubagentSession(late, 1)
					yield* fireParentAt(deleteAt)
					expect(yield* slotOf(late)).toBe("archived")
					expect(yield* slotOf(parent)).toBe("deleted")
				}).pipe(Effect.scoped),
			)
		} finally {
			for (const db of databases.values()) {
				db.close()
			}
			tenantMem.close()
			repoMem.close()
		}
	})

	it("settles SessionRunnerRemoteLive.waitForTurnSettlement across isolates without isolate-local SessionEventBus", async () => {
		const db = new DatabaseSync(":memory:")
		const clockMs = 1_700_600_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const turnStarted = Latch.makeUnsafe(false)
		const releaseTurn = Latch.makeUnsafe(false)

		const controller = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: tenantMem.service,
			repos: repoMem.service,
			harness: makeStubHarness(() =>
				Effect.gen(function* () {
					yield* turnStarted.open
					yield* releaseTurn.await
					return makeReply("settled cross-isolate")
				}),
			),
		})
		const remoteRpc = makeSimulatedDoRpcClient(() => controller)
		const sessionId = SessionId.make("sesn_in_do_wait_01")

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scopeB = yield* Scope.make()
					const scopeC = yield* Scope.make()
					const runnerB = yield* buildRemoteRunner(remoteRpc.layer, repoMem.layer, scopeB)
					const runnerC = yield* buildRemoteRunner(remoteRpc.layer, repoMem.layer, scopeC)

					try {
						yield* runnerB.openSession(makeOpenSessionInput(sessionId))
						const sent = yield* runnerB.sendUserMessage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							text: "wait across isolates",
						})
						expect(sent.status).toBe("ok")
						yield* turnStarted.await

						const waiterFiber = yield* Effect.forkChild(
							runnerC.waitForTurnSettlement(sessionId, 1, "5 seconds"),
						)
						yield* Effect.sleep("25 millis")
						yield* releaseTurn.open

						const waitedOpt = yield* Fiber.join(waiterFiber).pipe(Effect.timeoutOption("2 seconds"))
						expect(Option.isSome(waitedOpt)).toBe(true)
						if (Option.isNone(waitedOpt) || waitedOpt.value.snapshot === null) {
							throw new Error("Expected waitForTurnSettlement to resolve with a snapshot")
						}
						expect(waitedOpt.value.settled).toBe(true)
						expect(waitedOpt.value.snapshot.status).toBe("idle")
						expect(waitedOpt.value.snapshot.turn).toBe(1)
						expect(DateTime.isUtc(waitedOpt.value.snapshot.created_at)).toBe(true)

						const immediateOpt = yield* runnerC
							.waitForTurnSettlement(sessionId, 1, "500 millis")
							.pipe(Effect.timeoutOption("300 millis"))
						expect(Option.isSome(immediateOpt)).toBe(true)
						if (Option.isSome(immediateOpt)) {
							expect(immediateOpt.value.settled).toBe(true)
							expect(immediateOpt.value.snapshot?.status).toBe("idle")
						}
					} finally {
						yield* releaseTurn.open
						yield* Scope.close(scopeB, Exit.void)
						yield* Scope.close(scopeC, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it("drives stale-turn recovery directly via its lazy in-DO SessionRunner when no external recoveryDriver is configured", async () => {
		const db = new DatabaseSync(":memory:")
		let clockMs = 1_700_700_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const turnStarted = Latch.makeUnsafe(false)

		const hungController = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: tenantMem.service,
			repos: repoMem.service,
			harness: makeStubHarness(() =>
				Effect.gen(function* () {
					yield* turnStarted.open
					return yield* Effect.never
				}),
			),
		})
		const sessionId = SessionId.make("sesn_in_do_recovery_01")

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scopeA = yield* Scope.make()
					const rpcA = makeSimulatedDoRpcClient(() => hungController)
					const runnerA = yield* buildRemoteRunner(rpcA.layer, repoMem.layer, scopeA)
					try {
						yield* runnerA.openSession(makeOpenSessionInput(sessionId))
						yield* runnerA.sendUserMessage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							text: "recover me in-DO",
						})
						yield* turnStarted.await
					} finally {
						yield* Scope.close(scopeA, Exit.void)
					}

					const recoveredInputs: Array<ReadonlyArray<string>> = []
					const restartedController = makeSessionObjectController({
						sql: makeNodeDoSql(db),
						alarmPlatform: NOOP_ALARM,
						now: () => clockMs,
						tenants: tenantMem.service,
						repos: repoMem.service,
						harness: makeStubHarness((args) =>
							Effect.sync(() => {
								recoveredInputs.push(args.input)
								return makeReply("recovered in-DO")
							}),
						),
					})

					const rpcB = makeSimulatedDoRpcClient(() => restartedController)
					const scopeB = yield* Scope.make()
					const runnerB = yield* buildRemoteRunner(rpcB.layer, repoMem.layer, scopeB)
					const busB = yield* buildRemoteBus(rpcB.layer, scopeB)

					try {
						const sub = yield* busB.open(sessionId)
						const idleFiber = yield* Effect.forkChild(
							sub.stream.pipe(
								Stream.filter((row) => row.type === "session.status_idle"),
								Stream.take(1),
								Stream.runCollect,
							),
						)
						clockMs += RECOVERY_TICK_INTERVAL_MS
						yield* Effect.promise(() => restartedController.fireAlarm(clockMs))

						const settled = yield* runnerB.waitForTurnSettlement(sessionId, 1, "2 seconds")
						expect(settled.settled).toBe(true)
						expect(settled.snapshot?.status).toBe("idle")
						expect(recoveredInputs).toEqual([["recover me in-DO"]])
						expect(
							Option.isSome(yield* Fiber.join(idleFiber).pipe(Effect.timeoutOption("2 seconds"))),
						).toBe(true)
						yield* sub.close
					} finally {
						yield* Scope.close(scopeB, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it("runs a turn for the person who opened it, looking that person up only after a restart", async () => {
		const db = new DatabaseSync(":memory:")
		let clockMs = 1_700_700_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const sessionId = SessionId.make("sesn_in_do_turn_actor")
		const nodeSql = makeNodeDoSql(db)
		let lookups = 0
		const sql: typeof nodeSql = {
			...nodeSql,
			exec: (query, ...bindings) => {
				if (query.startsWith("SELECT json_extract(payload_json, '$.actor') AS actor")) {
					lookups += 1
				}
				return nodeSql.exec(query, ...bindings)
			},
		}
		const ranFor: Array<string | undefined> = []
		const hung = Latch.makeUnsafe(false)
		const open = (hangs: (turn: number) => boolean) =>
			makeSessionObjectController({
				sql,
				alarmPlatform: NOOP_ALARM,
				now: () => clockMs,
				tenants: tenantMem.service,
				repos: repoMem.service,
				harness: makeStubHarness((args) =>
					Effect.gen(function* () {
						ranFor.push(args.actor)
						if (hangs(args.turn)) {
							yield* hung.open
							return yield* Effect.never
						}
						return makeReply("done")
					}),
				),
			})
		const send = (runner: SessionRunner["Service"], actor?: string) =>
			runner.sendUserMessage({
				session_id: sessionId,
				workspace_id: WORKSPACE_ID,
				text: "Go on",
				...(actor === undefined ? {} : { actor }),
			})
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const scope = yield* Scope.Scope
						const first = open((turn) => turn === 4)
						const runner = yield* buildRemoteRunner(
							makeSimulatedDoRpcClient(() => first).layer,
							repoMem.layer,
							scope,
						)
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						for (const [index, actor] of ["alice", "bob", undefined].entries()) {
							yield* send(runner, actor)
							expect(
								(yield* runner.waitForTurnSettlement(sessionId, index + 1, "2 seconds")).settled,
							).toBe(true)
							expect((yield* first.getRun(index + 1))?.actor).toBe(actor ?? null)
						}
						expect(ranFor).toEqual(["alice", "bob", undefined])
						expect(lookups).toBe(0)

						yield* send(runner, "carol")
						yield* hung.await
						yield* first.appendEvent({
							eventId: "evt_later_message",
							turn: 4,
							type: "user.message",
							payload: {
								type: "user.message",
								content: [{ type: "text", text: "And this" }],
								actor: "dave",
							},
						})
						const restarted = open(() => false)
						const next = yield* buildRemoteRunner(
							makeSimulatedDoRpcClient(() => restarted).layer,
							repoMem.layer,
							scope,
						)
						clockMs += RECOVERY_TICK_INTERVAL_MS
						yield* Effect.promise(() => restarted.fireAlarm(clockMs))
						expect((yield* next.waitForTurnSettlement(sessionId, 4, "2 seconds")).settled).toBe(
							true,
						)
						expect(ranFor.slice(3)).toEqual(["carol", "carol"])
						expect((yield* restarted.getRun(4))?.actor).toBe("carol")
						expect(lookups).toBe(1)
					}),
				),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it.each([
		{ after: "a reply", crash: false, harness: "replies" },
		{
			after: "an abort the harness answers without ending the turn",
			crash: false,
			harness: "hangs",
		},
		{ after: "a crash that left a reply", crash: true, harness: "replies" },
		{ after: "a crash that left a harness nobody reaches", crash: true, harness: "gone" },
		{
			after: "a crash of v0.0.9, which made the session idle",
			crash: true,
			harness: "replies",
			old: true,
		},
	] as const)(
		"ends a turn spend stopped once, and admits nothing more into it, after $after",
		async ({ crash, harness, ...rest }) => {
			const db = new DatabaseSync(":memory:")
			let clockMs = 1_700_700_000_000
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const repoMem = makeRepoClientMemory(() => clockMs)
			const started = Latch.makeUnsafe(false)
			const release = Latch.makeUnsafe(false)
			const sessionId = SessionId.make("sesn_in_do_spend_stop")
			const sql = makeNodeDoSql(db)
			let armedAt: number | null = null
			const open = (stub: Partial<Harness["Service"]>) => {
				const controller = makeSessionObjectController({
					sql,
					alarmPlatform: {
						getAlarm: () => armedAt,
						setAlarm: (atMs) => {
							armedAt = atMs
						},
						deleteAlarm: () => {
							armedAt = null
						},
					},
					now: () => clockMs,
					tenants: tenantMem.service,
					repos: repoMem.service,
					harness: { ...makeStubHarness(() => Effect.never), ...stub },
				})
				return { controller, rpc: makeSimulatedDoRpcClient(() => controller) }
			}
			const reply = Effect.succeed(makeReply("Paid answer"))
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const scope = yield* Effect.scope
						let object = open({
							runTurn: () => Effect.andThen(started.open, Effect.andThen(release.await, reply)),
						})
						let runner = yield* buildRemoteRunner(object.rpc.layer, repoMem.layer, scope)
						yield* runner.openSession({
							...makeOpenSessionInput(sessionId),
							model_spend_limit_micro_usd: 100,
						})
						const at = { session_id: sessionId, workspace_id: WORKSPACE_ID }
						const request = { ...at, provider: "openai", model: "gpt-4o-mini", turn: 1 }
						yield* runner.sendUserMessage({ ...at, text: "one" })
						yield* started.await
						yield* runner.beginModelUsage({ ...request, request_id: "costly" })
						yield* runner.beginModelUsage({ ...request, request_id: "late" })
						const settle = (request_id: string, cost_micro_usd: number) =>
							Effect.suspend(() =>
								runner.settleModelUsage({
									...at,
									agent_id: "agnt_in_do",
									request_id,
									status: "settled",
									input_tokens: 12,
									output_tokens: 8,
									total_tokens: 20,
									cost_micro_usd,
									priced: true,
								}),
							)
						expect(yield* settle("costly", 500)).toEqual({ ok: true, abortRunaway: true })
						expect(yield* settle("costly", 500)).toEqual({ ok: true, abortRunaway: true })
						yield* object.controller.applyAction({ type: "set_spend_limit", limitMicroUsd: 9000 })
						expect(yield* runner.beginModelUsage({ ...request, request_id: "more" })).toEqual({
							allowed: false,
							reason: "budget_reached",
						})
						if ("old" in rest) {
							sql.exec(
								"UPDATE session_meta SET state_json = json_set(state_json, '$.status', 'idle', '$.activeRunId', NULL, '$.lastStopReason', 'budget_reached')",
							)
							sql.exec("DELETE FROM alarm_jobs WHERE job_id = 'session:recovery-tick'")
							sql.exec("ALTER TABLE scheduled_inputs DROP COLUMN repeat_json")
							sql.exec("ALTER TABLE tool_confirmations DROP COLUMN input_schema_json")
							sql.exec("DROP TABLE subagent_model_requests")
							sql.exec("ALTER TABLE session_meta DROP COLUMN unreported_micro_usd")
							for (const column of [
								"spend_turn",
								"run_limit_micro_usd",
								"unreported_micro_usd",
								"unreported_final",
							]) {
								sql.exec(`ALTER TABLE subagent_sessions DROP COLUMN ${column}`)
							}
							sql.exec("UPDATE schema_meta SET schema_version = 25")
							armedAt = null
						} else {
							// It waits: the stopped turn has no ending yet.
							expect(yield* runner.sendUserMessage({ ...at, text: "two" })).toMatchObject({
								status: "ok",
								started: false,
							})
						}
						if (crash) {
							object = open(
								harness === "gone"
									? { interrupt: () => Effect.fail({ _tag: "HarnessUnavailable" } as const) }
									: { runTurn: () => reply },
							)
							runner = yield* buildRemoteRunner(object.rpc.layer, repoMem.layer, scope)
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => object.controller.resume(clockMs))
							expect(armedAt).toBeLessThanOrEqual(clockMs)
							yield* Effect.promise(() => object.controller.fireAlarm(clockMs))
						} else if (harness === "hangs") {
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => object.controller.fireAlarm(clockMs))
						} else {
							yield* release.open
						}
						expect(yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")).toMatchObject({
							settled: true,
						})

						// Usage that settles only now is counted once, and neither it nor another tick reports the turn again.
						yield* settle("costly", 500)
						yield* settle("late", 7)
						yield* settle("late", 7)
						clockMs += RECOVERY_TICK_INTERVAL_MS
						yield* Effect.promise(() => object.controller.fireAlarm(clockMs))
						const { data } = yield* object.controller.listEvents({ limit: 100, order: "asc" })
						const ofType = (type: string) =>
							data
								.filter((row) => row.type === type)
								.map((row) => JSON.parse(row.payloadJson) as { readonly type: string })
						const kept = harness === "replies"
						expect(ofType("session.status_idle")).toMatchObject([
							{
								turn: 1,
								stop_reason: { type: "budget_reached" },
								usage: { input_tokens: kept ? 12 : 0 },
							},
						])
						expect(ofType("agent.message")).toHaveLength(kept ? 1 : 0)
						expect(ofType("session.error")).toEqual([])
						expect((yield* object.controller.getState()).spend.settledMicroUsd).toBe(507)

						if ("old" in rest) {
							// v0.0.9 kept a second copy of the pause here, which could outlive it.
							sql.exec("UPDATE session_details SET paused = 1")
						}
						yield* runner.sendUserMessage({ ...at, text: "three" })
						expect(yield* object.controller.getState()).toMatchObject({
							status: "running",
							turn: 2,
						})
					}).pipe(Effect.scoped),
				)
			} finally {
				db.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)

	it.each(["message", "first messages", "system message", "archive"] as const)(
		"stores a sent %s whole or not at all wherever the object dies, and once when it is sent again",
		async (kind) => {
			const runKilledAt = async (at: number) => {
				const db = new DatabaseSync(":memory:")
				let clockMs = 1_700_960_000_000
				const now = () => clockMs
				const tenantMem = makeTenantClientMemory(now)
				const repoMem = makeRepoClientMemory(now)
				const sessionId = SessionId.make("sesn_sent_again")
				const running = Latch.makeUnsafe(false)
				const killed = killedAtWrite(db, at)
				const open = (sql: DoSql) =>
					makeSessionObjectController({
						sql,
						alarmPlatform: NOOP_ALARM,
						now,
						tenants: tenantMem.service,
						repos: repoMem.service,
						harness: makeStubHarness(() => Effect.andThen(running.open, Effect.never)),
					})
				let object = open(killed.sql)
				const rpc = makeSimulatedDoRpcClient(() => object)
				try {
					return await Effect.runPromise(
						Effect.gen(function* () {
							const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
							const ids = { session_id: sessionId, workspace_id: WORKSPACE_ID }
							const send = Effect.suspend((): Effect.Effect<unknown> => {
								switch (kind) {
									case "message":
										return runner.sendUserMessage({
											...ids,
											text: "one",
											event_id: "evt_sent",
											run_spend_limit_micro_usd: 70,
											output: { schema: { type: "object" }, retries: 1 },
										})
									case "first messages":
										return runner.sendInitialMessages({
											...ids,
											messages: [{ text: "one", event_id: "evt_sent" }, { text: "two" }],
										})
									case "system message":
										return runner.sendSystemMessage({ ...ids, text: "one", event_id: "evt_sent" })
									case "archive":
										return runner.archiveSession(sessionId, WORKSPACE_ID)
								}
							})
							const read = Effect.map(
								Effect.suspend(() => object.listEvents({ limit: 100, order: "asc" })),
								({ data }) => {
									const snapshot = object.store.getSnapshot()
									const context = JSON.parse(snapshot?.details.system_context_json ?? "{}") as {
										readonly run_spend_limits?: object
										readonly output_contracts?: object
										readonly system_messages?: ReadonlyArray<string>
									}
									return {
										turn: snapshot?.state.turn,
										status: snapshot?.state.status,
										archived: snapshot?.details.archived,
										limits: context.run_spend_limits,
										outputs: context.output_contracts,
										system: context.system_messages,
										events: data
											.map(({ type, turn }) => `${type} ${turn}`)
											.filter((event) =>
												/^(?:user\.message|system\.message|session\.status_terminated|session\.archived) /u.test(
													event,
												),
											),
									}
								},
							)
							yield* runner.openSession(makeOpenSessionInput(sessionId))
							if (kind === "archive") {
								yield* runner.sendUserMessage({ ...ids, text: "one" })
								yield* running.await
							}
							const before = yield* read
							killed.arm()
							yield* Effect.exit(send)
							// The step is over when the object has died or writes nothing more.
							for (let quiet = 0, seen = -1; quiet < 15; quiet += 1) {
								if (seen !== killed.writes()) {
									seen = killed.writes()
									quiet = 0
								}
								yield* Effect.sleep("2 millis")
							}
							const died = killed.disarm()
							if (died) {
								object = open(makeNodeDoSql(db))
							}
							const cut = yield* read
							clockMs += 1000
							yield* send
							return { died, before, cut, after: yield* read }
						}).pipe(Effect.scoped),
					)
				} finally {
					db.close()
					tenantMem.close()
					repoMem.close()
				}
			}
			const runs: Array<Awaited<ReturnType<typeof runKilledAt>>> = []
			for (let died = true; died;) {
				const run = await runKilledAt(runs.length + 1)
				runs.push(run)
				died = run.died
			}
			expect(runs.length).toBeGreaterThan(2)
			const whole = runs.at(-1)?.after
			expect(whole).toMatchObject(
				{
					message: {
						turn: 1,
						status: "running",
						limits: { "1": 70 },
						outputs: { "1": { schema: { type: "object" } } },
						events: ["user.message 1"],
					},
					"first messages": {
						turn: 1,
						status: "running",
						events: ["user.message 1", "user.message 1"],
					},
					"system message": { turn: 0, system: ["one"], events: ["system.message 0"] },
					archive: {
						turn: 1,
						status: "terminated",
						archived: true,
						events: ["user.message 1", "session.status_terminated 1", "session.archived 1"],
					},
				}[kind],
			)
			for (const { before, cut, after } of runs) {
				expect(after).toEqual(whole)
				expect([before, whole]).toContainEqual(cut)
			}
		},
		60_000,
	)

	it("keeps a session its request is opening when another request for it fails", async () => {
		const now = () => 1_700_960_000_000
		const sessionId = SessionId.make("sesn_opened_beside")
		const opening = Latch.makeUnsafe(false)
		const release = Latch.makeUnsafe(false)
		let alarms = 0
		const object = makeSessionObjectController({
			sql: makeNodeDoSql(new DatabaseSync(":memory:")),
			alarmPlatform: {
				setAlarm: async () => {
					alarms += 1
					if (alarms === 1) {
						opening.openUnsafe()
						await Effect.runPromise(release.await)
					} else if (alarms === 2) {
						throw new Error("the alarm could not be set")
					}
				},
				deleteAlarm: () => {},
			},
			now,
			tenants: makeTenantClientMemory(now).service,
			repos: makeRepoClientMemory(now).service,
			harness: makeStubHarness(() => Effect.succeed(makeReply("Answer"))),
		})
		await Effect.runPromise(
			Effect.gen(function* () {
				const open = object.runnerOpenSession(makeOpenSessionInput(sessionId))
				const opener = yield* Effect.forkChild(open)
				yield* opening.await
				expect(Exit.isFailure(yield* Effect.exit(open))).toBe(true)
				yield* release.open
				expect(yield* Fiber.join(opener)).toMatchObject({ existed: false })
				expect((yield* object.getSnapshot())?.meta.sessionId).toBe(sessionId)
			}),
		)
	})

	it("reads the first messages once when another person writes before they are sent again", async () => {
		const runKilledAt = async (at: number) => {
			const db = new DatabaseSync(":memory:")
			let clockMs = 1_700_970_000_000
			let armedAt: number | null = null
			const now = () => clockMs
			const tenantMem = makeTenantClientMemory(now)
			const repoMem = makeRepoClientMemory(now)
			const sessionId = SessionId.make("sesn_first_again")
			const killed = killedAtWrite(db, at)
			const read = new Map<number, ReadonlyArray<string>>()
			const open = (sql: DoSql) =>
				makeSessionObjectController({
					sql,
					alarmPlatform: {
						getAlarm: () => armedAt,
						setAlarm: (dueAt) => {
							armedAt = dueAt
						},
						deleteAlarm: () => {
							armedAt = null
						},
					},
					now,
					tenants: tenantMem.service,
					repos: repoMem.service,
					harness: makeStubHarness(({ turn, input }) =>
						Effect.sync(() => {
							read.set(turn, input)
							return makeReply("Answer")
						}),
					),
				})
			let object = open(killed.sql)
			const rpc = makeSimulatedDoRpcClient(() => object)
			try {
				return await Effect.runPromise(
					Effect.gen(function* () {
						const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
						const ids = { session_id: sessionId, workspace_id: WORKSPACE_ID }
						const sendFirst = Effect.suspend(() =>
							runner.sendInitialMessages({
								...ids,
								messages: [
									{ text: "one", actor: "ann" },
									{ text: "two", actor: "ann", event_id: "evt_two" },
								],
							}),
						)
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						killed.arm()
						yield* Effect.exit(sendFirst)
						// The step is over when the object has died or writes nothing more.
						for (let quiet = 0, seen = -1; quiet < 15; quiet += 1) {
							if (seen !== killed.writes()) {
								seen = killed.writes()
								quiet = 0
							}
							yield* Effect.sleep("2 millis")
						}
						const died = killed.disarm()
						if (died) {
							object = open(makeNodeDoSql(db))
						}
						// An object stores a started turn and its alarm as one write, which this storage counts as two.
						if (died && armedAt === null && object.store.getState().status === "running") {
							return null
						}
						yield* runner.sendUserMessage({ ...ids, text: "three", actor: "bob" })
						const again = yield* sendFirst
						const settled = () =>
							object.store.getState().status === "idle" && object.store.countPendingInputs() === 0
						for (let tick = 0; tick < 12 && !settled(); tick += 1) {
							clockMs += RECOVERY_TICK_INTERVAL_MS
							if (armedAt !== null) {
								armedAt = null
								yield* Effect.promise(() => object.fireAlarm(clockMs))
							}
							yield* Effect.sleep("5 millis")
						}
						const turns = [...read]
							.toSorted(([a], [b]) => a - b)
							.map(([turn, texts]) => `${object.store.getTurnActor(turn)}: ${texts.join(", ")}`)
						const answered = `${object.store.getTurnActor(again.turn)}: ${read.get(again.turn)?.join(", ")}`
						return { died, answered, turns: turns.toSorted() }
					}).pipe(Effect.scoped),
				)
			} finally {
				db.close()
				tenantMem.close()
				repoMem.close()
			}
		}
		const wrong: Array<unknown> = []
		let split = 0
		let at = 1
		for (let died = true; died; at += 1) {
			const run = await runKilledAt(at)
			if (run === null) {
				split += 1
				continue
			}
			died = run.died
			const expected = { answered: "ann: one, two", turns: ["ann: one, two", "bob: three"] }
			if (JSON.stringify(run) !== JSON.stringify({ died, ...expected })) {
				wrong.push({ at, ...run })
			}
		}
		expect(at).toBeGreaterThan(3)
		expect(split).toBeLessThan(2)
		expect(wrong).toEqual([])
	}, 60_000)

	it.each(["reply", "stop", "pause"] as const)(
		"announces the end of a %s once wherever the object dies",
		async (kind) => {
			const runKilledAt = async (at: number) => {
				const db = new DatabaseSync(":memory:")
				let clockMs = 1_700_900_000_000
				let armedAt: number | null = null
				const now = () => clockMs
				const tenantMem = makeTenantClientMemory(now)
				const repoMem = makeRepoClientMemory(now)
				const webhooks: Array<string> = []
				const started = Latch.makeUnsafe(false)
				const release = Latch.makeUnsafe(false)
				const sessionId = SessionId.make(`sesn_killed_${kind}`)
				const killed = killedAtWrite(db, at)
				const runTurn = (args: HarnessTurnInput): ReturnType<Harness["Service"]["runTurn"]> =>
					Effect.gen(function* () {
						if (args.turn > 1) {
							return makeReply("Second answer")
						}
						yield* started.open
						yield* release.await
						const id = toolConfirmationId(sessionId, "call_1")
						const call = object.store.getToolConfirmation(id)
						if (kind !== "pause" || (call !== null && call.status !== "pending")) {
							return makeReply("First answer")
						}
						if (call === null) {
							object.store.putToolConfirmation({
								id,
								turn: 1,
								tool_use_id: "call_1",
								tool_name: "deploy",
								input_json: "{}",
								kind: "confirmation",
							})
						}
						return yield* Effect.fail({
							_tag: "TurnPaused" as const,
							model_usage: { ...emptyTokenCounts, input_tokens: 5, output_tokens: 3 },
						})
					})
				const open = (sql: DoSql) =>
					makeSessionObjectController({
						sql,
						alarmPlatform: {
							getAlarm: () => armedAt,
							setAlarm: (dueAt) => {
								armedAt = dueAt
							},
							deleteAlarm: () => {
								armedAt = null
							},
						},
						now,
						tenants: tenantMem.service,
						repos: repoMem.service,
						harness: { ...makeStubHarness(() => Effect.never), runTurn },
						webhookEvents: {
							publish: (event) =>
								Effect.sync(() => {
									if (event.event_type === "session.status_idled") {
										webhooks.push(event.event_id)
									}
								}),
							publishCustom: () => Effect.void,
						},
					})
				let object = open(killed.sql)
				const rpc = makeSimulatedDoRpcClient(() => object)
				try {
					return await Effect.runPromise(
						Effect.gen(function* () {
							const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
							const ids = { session_id: sessionId, workspace_id: WORKSPACE_ID }
							yield* runner.openSession({
								...makeOpenSessionInput(sessionId),
								model_spend_limit_micro_usd: 100,
							})
							yield* runner.sendUserMessage({ ...ids, text: "one" })
							yield* started.await
							if (kind === "stop") {
								const request = { ...ids, request_id: "req_costly", model: "gpt-4o-mini" }
								yield* runner.beginModelUsage({ ...request, provider: "openai", turn: 1 })
								yield* runner.settleModelUsage({
									...request,
									agent_id: "agnt_in_do",
									status: "settled",
									input_tokens: 12,
									output_tokens: 8,
									total_tokens: 20,
									cost_micro_usd: 500,
									priced: true,
								})
							}
							const events = Effect.map(
								Effect.suspend(() => object.listEvents({ limit: 100, order: "asc" })),
								({ data }) =>
									data.map((row) => ({
										row,
										payload: JSON.parse(row.payloadJson) as {
											readonly stop_reason?: { readonly type: string }
											readonly usage?: { readonly input_tokens: number }
										},
									})),
							)
							const tickUntil = (done: Effect.Effect<boolean>) =>
								Effect.gen(function* () {
									for (let tick = 0; tick < 8 && !(yield* done); tick += 1) {
										clockMs += RECOVERY_TICK_INTERVAL_MS
										if (armedAt !== null) {
											armedAt = null
											yield* Effect.promise(() => object.fireAlarm(clockMs))
										}
										yield* Effect.sleep("5 millis")
									}
								})
							const settled = Effect.map(
								Effect.suspend(() => object.getState()),
								({ status }) => status === "idle" || status === "paused",
							)
							killed.arm()
							yield* release.open
							// The step is over when the object has died or writes nothing more.
							for (let quiet = 0, seen = -1; quiet < 15; quiet += 1) {
								if (seen !== killed.writes()) {
									seen = killed.writes()
									quiet = 0
								}
								yield* Effect.sleep("2 millis")
							}
							const died = killed.disarm()
							if (died) {
								object = open(makeNodeDoSql(db))
								clockMs += RECOVERY_TICK_INTERVAL_MS
								yield* Effect.promise(() => object.resume(clockMs))
							}
							yield* tickUntil(settled)
							yield* tickUntil(Effect.sync(() => object.store.countPendingOutbox() === 0))
							const first = (yield* events).filter(({ row }) => row.turn === 1)
							const idles = first.filter(({ row }) => row.type === "session.status_idle")
							const outcome = {
								stops: idles.map(({ payload }) => payload.stop_reason?.type),
								inputTokens: idles.at(-1)?.payload.usage?.input_tokens,
								requestEnds: first.filter(({ row }) => row.type === "span.model_request_end")
									.length,
								replies: first.filter(({ row }) => row.type === "agent.message").length,
								webhooks: new Set(webhooks).size,
							}
							if (kind === "pause") {
								yield* runner.answerToolConfirmation({ ...ids, tool_use_id: "call_1", allow: true })
								yield* tickUntil(settled)
							}
							yield* object.applyAction({ type: "set_spend_limit", limitMicroUsd: 90_000 })
							yield* runner.sendUserMessage({ ...ids, text: "two" })
							yield* tickUntil(
								Effect.map(
									object.getState(),
									(state) => state.turn === 2 && state.status === "idle",
								),
							)
							return { died, outcome, last: (yield* object.getState()).turn }
						}).pipe(Effect.scoped),
					)
				} finally {
					db.close()
					tenantMem.close()
					repoMem.close()
				}
			}
			const expected = {
				reply: { stops: ["end_turn"], inputTokens: 12, requestEnds: 1, replies: 1, webhooks: 1 },
				stop: {
					stops: ["budget_reached"],
					inputTokens: 12,
					requestEnds: 1,
					replies: 1,
					webhooks: 1,
				},
				pause: {
					stops: ["requires_action"],
					inputTokens: 5,
					requestEnds: 1,
					replies: 0,
					webhooks: 1,
				},
			}[kind]
			const wrong: Array<unknown> = []
			let at = 1
			for (let died = true; died; at += 1) {
				const run = await runKilledAt(at)
				died = run.died
				if (JSON.stringify(run.outcome) !== JSON.stringify(expected) || run.last !== 2) {
					wrong.push({ at, ...run })
				}
			}
			expect(at).toBeGreaterThan(2)
			expect(wrong).toEqual([])
		},
		60_000,
	)

	it.each(["running", "waiting for an answer", "over at the retry"] as const)(
		"stops only the turn an interrupt was sent for, wherever the object dies and it is sent again (%s)",
		async (kind) => {
			const runKilledAt = async (at: number) => {
				const db = new DatabaseSync(":memory:")
				let clockMs = 1_700_950_000_000
				let armedAt: number | null = null
				const now = () => clockMs
				const tenantMem = makeTenantClientMemory(now)
				const repoMem = makeRepoClientMemory(now)
				const sessionId = SessionId.make("sesn_interrupt_again")
				const killed = killedAtWrite(db, at)
				const startedTurns: Array<number> = []
				const stoppedTurns: Array<number> = []
				const open = (sql: DoSql, restarted: boolean) => {
					const stop = Latch.makeUnsafe(restarted && kind === "over at the retry")
					const controller = makeSessionObjectController({
						sql,
						alarmPlatform: {
							getAlarm: () => armedAt,
							setAlarm: (dueAt) => {
								armedAt = dueAt
							},
							deleteAlarm: () => {
								armedAt = null
							},
						},
						now,
						tenants: tenantMem.service,
						repos: repoMem.service,
						harness: {
							...makeStubHarness(() => Effect.never),
							interrupt: ({ turn }) =>
								Effect.andThen(
									Effect.sync(() => stoppedTurns.push(turn)),
									stop.open,
								),
							runTurn: ({ turn }) =>
								Effect.gen(function* () {
									startedTurns.push(turn)
									if (turn > 1) {
										return yield* Effect.never
									}
									if (kind !== "waiting for an answer") {
										yield* stop.await
										return makeReply("First answer")
									}
									controller.store.putToolConfirmation({
										id: toolConfirmationId(sessionId, "call_1"),
										turn: 1,
										tool_use_id: "call_1",
										tool_name: "deploy",
										input_json: "{}",
										kind: "confirmation",
									})
									return yield* Effect.fail({
										_tag: "TurnPaused" as const,
										model_usage: { ...emptyTokenCounts, input_tokens: 5, output_tokens: 3 },
									})
								}),
						},
					})
					return controller
				}
				let object = open(killed.sql, false)
				const rpc = makeSimulatedDoRpcClient(() => object)
				try {
					return await Effect.runPromise(
						Effect.gen(function* () {
							const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
							const ids = { session_id: sessionId, workspace_id: WORKSPACE_ID }
							const interrupt = Effect.suspend(() =>
								runner.sendUserInterrupt({ ...ids, event_id: "evt_stop" }),
							)
							const until = (done: () => boolean) =>
								Effect.gen(function* () {
									for (let n = 0; n < 200 && !done(); n += 1) {
										yield* Effect.sleep("2 millis")
									}
								})
							const status = () => object.store.getState().status
							const tickUntilIdle = Effect.gen(function* () {
								for (let tick = 0; tick < 8 && status() !== "idle"; tick += 1) {
									clockMs += RECOVERY_TICK_INTERVAL_MS
									if (armedAt !== null) {
										armedAt = null
										yield* Effect.promise(() => object.fireAlarm(clockMs))
									}
									yield* Effect.sleep("5 millis")
								}
							})
							yield* runner.openSession(makeOpenSessionInput(sessionId))
							yield* runner.sendUserMessage({ ...ids, text: "one" })
							yield* until(() =>
								kind === "waiting for an answer" ? status() === "paused" : startedTurns.length > 0,
							)

							killed.arm()
							yield* Effect.exit(interrupt)
							// The step is over when the object has died or writes nothing more.
							for (let quiet = 0, seen = -1; quiet < 15; quiet += 1) {
								if (seen !== killed.writes()) {
									seen = killed.writes()
									quiet = 0
								}
								yield* Effect.sleep("2 millis")
							}
							const died = killed.disarm()
							if (died) {
								object = open(makeNodeDoSql(db), true)
								clockMs += RECOVERY_TICK_INTERVAL_MS
								yield* Effect.promise(() => object.resume(clockMs))
							}
							if (kind !== "over at the retry") {
								expect((yield* interrupt).status).toBe("ok")
							}
							yield* tickUntilIdle
							const { data } = yield* object.listEvents({ limit: 100, order: "asc" })
							// One that was cut before it was stored is new when it is sent again, and stops the turn that runs then.
							const stored = data.some((row) => row.type === "user.interrupt")
							const lastStop = data
								.filter((row) => row.type === "session.status_idle")
								.map(
									(row) =>
										JSON.parse(row.payloadJson) as {
											readonly stop_reason: { readonly type: string }
										},
								)
								.at(-1)?.stop_reason.type

							yield* runner.sendUserMessage({ ...ids, text: "two" })
							yield* until(() => startedTurns.includes(2))
							expect((yield* interrupt).status).toBe("ok")
							yield* Effect.sleep("5 millis")
							const { turn } = object.store.getState()
							return {
								died,
								outcome: {
									firstStopped: kind === "over at the retry" || lastStop === "interrupted",
									next: { turn, asExpected: stoppedTurns.includes(2) === !stored },
								},
							}
						}).pipe(Effect.scoped),
					)
				} finally {
					db.close()
					tenantMem.close()
					repoMem.close()
				}
			}
			const expected = {
				firstStopped: true,
				next: { turn: 2, asExpected: true },
			}
			const wrong: Array<unknown> = []
			let at = 1
			for (let died = true; died; at += 1) {
				const run = await runKilledAt(at)
				died = run.died
				if (JSON.stringify(run.outcome) !== JSON.stringify(expected)) {
					wrong.push({ at, ...run })
				}
			}
			expect(at).toBeGreaterThan(4)
			expect(wrong).toEqual([])
		},
		60_000,
	)

	const FAILED = { message: "Failed.", type: "api_error" }
	const BILLING = { message: "Failed.", type: "billing_error" }
	const replied = (stopReason: "end_turn" | "refusal" | "tool_limit") =>
		({ type: "replied", stopReason, input: ["one"], text: "Answer" }) as const
	const SPENT = "budget_reached + budget"
	const BY_USER = "interrupted + by user"
	const EXHAUSTED = "retries_exhausted + error"
	const TERMINATED = "terminated + error"
	// What each ending of an open segment becomes: after nothing, an interrupt, a spend stop, both, a limit
	// lowered below what is spent, that with an interrupt, that limit having refused a request, and both.
	const ENDINGS: ReadonlyArray<
		readonly [EndTurnSegmentInput["ending"], boolean, ReadonlyArray<string>]
	> = [
		[
			replied("end_turn"),
			false,
			["end_turn", BY_USER, SPENT, SPENT, "end_turn", BY_USER, "end_turn", BY_USER],
		],
		[
			replied("refusal"),
			false,
			["refusal", BY_USER, SPENT, SPENT, "refusal", BY_USER, "refusal", BY_USER],
		],
		[
			replied("tool_limit"),
			false,
			["tool_limit", BY_USER, SPENT, SPENT, "tool_limit", BY_USER, "tool_limit", BY_USER],
		],
		[
			{ type: "parked" },
			false,
			["continues", BY_USER, SPENT, SPENT, "continues", BY_USER, "continues", BY_USER],
		],
		[
			{ type: "parked" },
			true,
			[
				"requires_action",
				BY_USER,
				SPENT,
				SPENT,
				"requires_action",
				BY_USER,
				"requires_action",
				BY_USER,
			],
		],
		[
			{ type: "aborted" },
			true,
			["interrupted", BY_USER, SPENT, SPENT, "interrupted", BY_USER, "interrupted", BY_USER],
		],
		[
			{ type: "failed", error: FAILED, terminal: false },
			true,
			[EXHAUSTED, EXHAUSTED, SPENT, SPENT, EXHAUSTED, EXHAUSTED, EXHAUSTED, EXHAUSTED],
		],
		[
			{ type: "failed", error: BILLING, terminal: false },
			true,
			[EXHAUSTED, EXHAUSTED, SPENT, SPENT, EXHAUSTED, EXHAUSTED, SPENT, SPENT],
		],
		[
			{ type: "failed", error: FAILED, terminal: true },
			true,
			[
				TERMINATED,
				TERMINATED,
				"terminated",
				"terminated",
				TERMINATED,
				TERMINATED,
				TERMINATED,
				TERMINATED,
			],
		],
		[
			{ type: "failed", error: BILLING, terminal: true },
			true,
			[
				TERMINATED,
				TERMINATED,
				"terminated",
				"terminated",
				TERMINATED,
				TERMINATED,
				"terminated",
				"terminated",
			],
		],
	]
	it.each(ENDINGS)(
		"ends a segment by what happened in it: %j, a call waits: %s",
		(ending, callWaits, outcomes) => {
			const outcome = (interrupted: boolean, spend: "none" | "stop" | "limit" | "refused") => {
				const db = new DatabaseSync(":memory:")
				const { store } = makeSessionObjectController({
					sql: makeNodeDoSql(db),
					now: () => 1_700_960_000_000,
					alarmPlatform: NOOP_ALARM,
				})
				try {
					store.initSession({
						sessionId: "sesn_ending_table",
						tenantId: WORKSPACE_ID,
						agentId: "agnt_in_do",
						agentVersion: 1,
						environmentId: "env_in_do",
						harness: "pi",
						model: "openai/gpt-4o-mini",
					})
					store.applyAction({ type: "set_spend_limit", limitMicroUsd: 100 })
					store.applyAction({ type: "start_turn", runId: "run_1" })
					store.patchDetails({
						open_model_request_id: "req_1",
						model_requests_started: 1,
						interrupted,
					})
					if (callWaits) {
						store.putToolConfirmation({
							id: "confirmation",
							turn: 1,
							tool_use_id: "call_1",
							tool_name: "deploy",
							input_json: "{}",
							kind: "confirmation",
						})
					}
					if (spend !== "none") {
						store.applyAction({ type: "model_started" })
						store.applyAction({ type: "model_settled", costMicroUsd: spend === "stop" ? 500 : 50 })
						store.applyAction({ type: "set_spend_limit", limitMicroUsd: 10 })
					}
					if (spend === "refused") {
						store.applyAction({ type: "spend_refused", reason: "budget_reached" })
					}
					const input = {
						turn: 1,
						segment: 1,
						openRequestId: "req_1",
						usage: { input_tokens: 5, output_tokens: 3 },
						ending,
					}
					const asked = store.endTurnSegment(input)
					const end =
						asked?.type === "needs_budget_stop"
							? store.endTurnSegment({
									...input,
									budgetStop: {
										reason: "limit_reached",
										budget: { id: BudgetId.make("bdg_1"), name: "Spend", scope_kind: "workspace" },
									},
								})
							: asked
					if (end?.type === "continues") {
						return end.type
					}
					const events = store.listEvents({ limit: 10 }).data
					const last = events.at(-1)
					const status = JSON.parse(last?.payloadJson ?? "{}")
					return [
						last?.type === "session.status_terminated" ? "terminated" : status.stop_reason?.type,
						...(status.interrupted_by_user === true ? ["by user"] : []),
						...(status.budget_stop === undefined ? [] : ["budget"]),
						...(events.some(({ type }) => type === "session.error") ? ["error"] : []),
					].join(" + ")
				} finally {
					db.close()
				}
			}
			expect(
				(["none", "stop", "limit", "refused"] as const).flatMap((spend) => [
					outcome(false, spend),
					outcome(true, spend),
				]),
			).toEqual(outcomes)
		},
	)

	it.each(["terminal failure", "failure", "abort", "lost harness"] as const)(
		"ignores a late %s of a turn that was already given up",
		async (late) => {
			const db = new DatabaseSync(":memory:")
			const now = () => 1_700_970_000_000
			const tenantMem = makeTenantClientMemory(now)
			const repoMem = makeRepoClientMemory(now)
			const sessionId = SessionId.make("sesn_late_ending")
			const ids = { session_id: sessionId, workspace_id: WORKSPACE_ID }
			const started = Latch.makeUnsafe(false)
			const release = Latch.makeUnsafe(false)
			const calls: Array<string> = []
			const failure = (terminal: boolean) =>
				Effect.fail({
					_tag: "TurnFailed" as const,
					error_type: "api_error",
					message: "Failed.",
					terminal,
				})
			const answers = {
				"terminal failure": failure(true),
				failure: failure(false),
				abort: Effect.fail({
					_tag: "TurnInterrupted" as const,
					model_usage: { input_tokens: 1, output_tokens: 1 },
				}),
				"lost harness": Effect.fail({ _tag: "HarnessUnavailable" as const }),
			}
			const controller = makeSessionObjectController({
				sql: makeNodeDoSql(db),
				now,
				alarmPlatform: NOOP_ALARM,
				tenants: tenantMem.service,
				repos: repoMem.service,
				webhookEvents: {
					publish: ({ event_type }) =>
						Effect.sync(() => {
							calls.push(event_type)
						}),
				},
				harness: {
					...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
					interrupt: () =>
						Effect.sync(() => {
							calls.push("interrupt")
						}),
					runTurn: ({ turn }) =>
						Effect.gen(function* () {
							calls.push(`turn ${turn}`)
							yield* started.open
							yield* release.await
							return yield* answers[late]
						}),
				},
			})
			const rpc = makeSimulatedDoRpcClient(() => controller)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						yield* runner.sendUserMessage({ ...ids, text: "one" })
						yield* started.await
						yield* runner.sendUserMessage({ ...ids, text: "two" })
						const { open_model_request_id } = yield* controller.getDetails()
						const strike = { turn: 1, segment: 1, openRequestId: open_model_request_id }
						for (let strikes = 0; strikes < 3; strikes++) {
							controller.store.failRunningTurn(strike, "recovery_strike", now())
						}
						expect((yield* controller.getState()).lastStopReason).toBe("recovery_exhausted")
						const events = controller.store.listEvents({ limit: 100 }).data
						calls.length = 0
						yield* release.open
						yield* Effect.sleep("50 millis")
						expect(calls).toEqual([])
						expect(yield* controller.countPendingInputs()).toBe(1)
						expect(controller.store.listEvents({ limit: 100 }).data).toEqual(events)
					}).pipe(Effect.scoped),
				)
			} finally {
				db.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)

	it.each([
		["works", "keeps it"],
		["fails", "keeps it"],
		["hangs", "keeps it"],
		["fails", "deletes it"],
	] as const)(
		"names the turn that ended a session in each send of its webhook when the first send %s and its owner %s",
		async (first, owner) => {
			const db = new DatabaseSync(":memory:")
			let clockMs = 1_701_200_000_000
			const now = () => clockMs
			const tenantMem = makeTenantClientMemory(now)
			const repoMem = makeRepoClientMemory(now)
			const sessionId = SessionId.make("sesn_terminal")
			const sends: Array<{ readonly id: string; readonly turn: number | undefined }> = []
			const accepted = new Set<string>()
			const controller: ReturnType<typeof makeSessionObjectController> =
				makeSessionObjectController({
					sql: makeNodeDoSql(db),
					now,
					alarmPlatform: NOOP_ALARM,
					tenants: tenantMem.service,
					repos: repoMem.service,
					harness: {
						...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
						runTurn: () =>
							Effect.fail({
								_tag: "TurnFailed" as const,
								error_type: "api_error",
								message: "Failed.",
								terminal: true,
							}),
					},
					webhookEvents: {
						publish: (event) =>
							Effect.suspend(() => {
								if (event.event_type !== "session.status_terminated") {
									return Effect.void
								}
								sends.push({ id: event.event_id, turn: event.turn })
								if (sends.length === 1 && first === "fails") {
									return Effect.die(new Error("The delivery queue is down"))
								}
								if (sends.length === 1 && first === "hangs") {
									return Effect.never
								}
								accepted.add(event.event_id)
								return Effect.void
							}),
					},
				})
			const rpc = makeSimulatedDoRpcClient(() => controller)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						yield* runner.sendUserMessage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							text: "one",
						})
						yield* Effect.sync(() => sends.length).pipe(
							Effect.repeat({
								until: (count) => count > 0,
								times: 400,
								schedule: Schedule.spaced("5 millis"),
							}),
						)
						const ended = controller.store
							.listEvents({ limit: 100 })
							.data.find(({ type }) => type === "session.status_terminated")
						if (owner === "deletes it") {
							yield* controller.beginDeletion({ workspaceId: WORKSPACE_ID })
						}
						for (let tick = 0; tick < 4; tick += 1) {
							clockMs += 60_000
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
						}
						const id = `evt_session_${sessionId}_${ended?.seq}`
						expect([...accepted]).toEqual([id])
						expect(sends).toEqual([
							{ id, turn: 1 },
							{ id, turn: 1 },
						])
					}).pipe(Effect.scoped),
				)
			} finally {
				db.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)

	it.each(["hangs", "fails"] as const)(
		"lists a run, settles its eval and tells its parent while its webhook %s",
		async (delivery) => {
			const db = new DatabaseSync(":memory:")
			const parentDb = new DatabaseSync(":memory:")
			const now = () => 1_701_100_000_000
			const tenantMem = makeTenantClientMemory(now)
			const repoMem = makeRepoClientMemory(now)
			const sessionId = SessionId.make("sesn_child")
			const parentId = SessionId.make("sesn_parent")
			const evals: Array<string> = []
			const parent = makeSessionObjectController({
				sql: makeNodeDoSql(parentDb),
				now,
				alarmPlatform: NOOP_ALARM,
			})
			const controller: ReturnType<typeof makeSessionObjectController> =
				makeSessionObjectController({
					sql: makeNodeDoSql(db),
					now,
					alarmPlatform: NOOP_ALARM,
					tenants: tenantMem.service,
					repos: repoMem.service,
					sessionClient: {
						forSession: (id) =>
							makeSimulatedDoRpcClient(() =>
								id === parentId ? parent : controller,
							).service.forSession(id),
					},
					evalSettlement: {
						bind: () => {},
						deliver: ({ evalRunId }) =>
							Effect.sync(() => {
								evals.push(evalRunId)
							}),
					},
					harness: makeStubHarness(() => Effect.succeed(makeReply("Answer"))),
					webhookEvents: {
						publish: ({ event_type }) =>
							event_type !== "session.status_idled"
								? Effect.void
								: delivery === "hangs"
									? Effect.never
									: Effect.die(new Error("The delivery queue is down")),
					},
				})
			const rpc = makeSimulatedDoRpcClient(() => controller)
			try {
				parent.store.initSession({
					sessionId: parentId,
					tenantId: WORKSPACE_ID,
					agentId: "agnt_in_do",
					agentVersion: 1,
					environmentId: "env_in_do",
					harness: "pi",
					model: "openai/gpt-4o-mini",
				})
				await Effect.runPromise(
					Effect.gen(function* () {
						yield* parent.recordSubagentSession(sessionId, 0)
						const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
						yield* runner.openSession({
							...makeOpenSessionInput(sessionId),
							metadata_json: JSON.stringify({
								eval_run_id: "evrun_1",
								parent_session_id: parentId,
							}),
						})
						yield* runner.sendUserMessage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							text: "one",
						})
						yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						void controller.fireAlarm(now() + 3000).catch(() => {})
						const recorded = Effect.gen(function* () {
							const runs = yield* tenantMem.service
								.forTenant(WORKSPACE_ID)
								.listRunIndex({ workspace_id: WORKSPACE_ID }, null, 10)
							return {
								runs: runs.data.map((run) => run.session_id),
								evals: [...evals],
								parent: parent.store.listEvents({ limit: 10 }).data.map((row) => row.type),
							}
						})
						expect(
							yield* recorded.pipe(
								Effect.repeat({
									until: (seen) => seen.parent.length > 0 && seen.evals.length > 0,
									times: 100,
									schedule: Schedule.spaced("5 millis"),
								}),
							),
						).toEqual({ runs: [sessionId], evals: ["evrun_1"], parent: ["session.subagent_idle"] })
					}).pipe(Effect.scoped),
				)
			} finally {
				db.close()
				parentDb.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)

	it("answers a confirmation nobody gave by its deadline from the object's alarm and finishes the turn", async () => {
		const db = new DatabaseSync(":memory:")
		let clockMs = 1_700_800_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const sessionId = SessionId.make("sesn_in_do_expiry_01")
		const segments: Array<number> = []
		const controller: ReturnType<typeof makeSessionObjectController> = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: tenantMem.service,
			repos: repoMem.service,
			harness: {
				...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
				runTurn: (args) =>
					Effect.gen(function* () {
						segments.push(args.segment)
						if (args.segment > 1) {
							return makeReply("went on")
						}
						yield* controller.putToolConfirmation({
							id: toolConfirmationId(sessionId, "call_1"),
							turn: args.turn,
							tool_use_id: "call_1",
							tool_name: "deploy",
							input_json: "{}",
							kind: "confirmation",
							expires_at: clockMs + 60_000,
						})
						return yield* Effect.fail({
							_tag: "TurnPaused" as const,
							model_usage: { input_tokens: 0, output_tokens: 0 },
						})
					}),
			},
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Scope.make()
					const rpc = makeSimulatedDoRpcClient(() => controller)
					const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
					try {
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						yield* runner.sendUserMessage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							text: "deploy",
						})
						const paused = yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						expect(paused.snapshot?.status).toBe("idle")

						clockMs += 30_000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(segments).toEqual([1])

						clockMs += 30_000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						const settled = yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						expect(settled.snapshot?.status).toBe("idle")
						expect(segments).toEqual([1, 2])
						expect(
							(yield* controller.getToolConfirmation(toolConfirmationId(sessionId, "call_1")))
								?.status,
						).toBe("expired")
						const late = yield* runner.answerToolConfirmation({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							tool_use_id: "call_1",
							allow: true,
						})
						expect(late.status).toBe("not_pending")
					} finally {
						yield* Scope.close(scope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})
})

describe("Custom tools that call a URL from the session object", () => {
	const urlCall = {
		url: "https://tools.example.com/lookup",
		vault_id: null,
		credential_id: null,
		payload: {
			type: "agent.custom_tool_use" as const,
			id: "sevt_call_1",
			name: "lookup_order",
			input: {},
			session_id: "sesn_1",
			agent_id: "agent_1",
		},
		idempotency_key: "key-1",
		caller: {
			audience: "https://tools.example.com/lookup",
			workspace_id: "wrkspc_1",
			agent_id: "agent_1",
			session_id: "sesn_1",
			tool_use_id: "call_1",
		},
	}

	const scenario = async (
		answer: (
			body: string,
		) => Promise<{ readonly text: string; readonly is_error: boolean; readonly accepted?: true }>,
		check: (context: {
			readonly controller: ReturnType<typeof makeSessionObjectController>
			readonly runner: SessionRunner["Service"]
			readonly sessionId: SessionId
			readonly sent: () => number
			readonly segments: ReadonlyArray<number>
			readonly advance: (ms: number) => number
		}) => Effect.Effect<void>,
		expiresInMs?: number,
	) => {
		const db = new DatabaseSync(":memory:")
		let clockMs = 1_700_900_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const sessionId = SessionId.make("sesn_in_do_tool_url_01")
		const segments: Array<number> = []
		let sent = 0
		const controller: ReturnType<typeof makeSessionObjectController> = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: tenantMem.service,
			repos: repoMem.service,
			connections: {
				put: () => Effect.die("unused"),
				putOAuth: () => Effect.die("unused"),
				oauthSummary: () => Effect.die("unused"),
				oauthStatus: () => Effect.die("unused"),
				erase: () => Effect.die("unused"),
				seal: () => Effect.die("unused"),
				callToolUrl: (call) =>
					Effect.promise(() => {
						sent += 1
						return answer(call.body)
					}),
			},
			harness: {
				...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
				runTurn: (args) =>
					Effect.gen(function* () {
						segments.push(args.segment)
						if (args.segment > 1) {
							return makeReply("went on")
						}
						const id = toolConfirmationId(sessionId, "call_1")
						yield* controller.putToolConfirmation({
							id,
							turn: args.turn,
							tool_use_id: "call_1",
							tool_name: "lookup_order",
							input_json: "{}",
							kind: "custom_tool",
							...(expiresInMs === undefined ? {} : { expires_at: clockMs + expiresInMs }),
						})
						yield* controller.callToolUrl({ id, tool_use_id: "call_1", call: urlCall })
						yield* controller.callToolUrl({ id, tool_use_id: "call_1", call: urlCall })
						return yield* Effect.fail({
							_tag: "TurnPaused" as const,
							model_usage: { input_tokens: 0, output_tokens: 0 },
						})
					}),
			},
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Scope.make()
					const rpc = makeSimulatedDoRpcClient(() => controller)
					const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
					try {
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						yield* runner.sendUserMessage({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							text: "where is order 7?",
						})
						yield* check({
							controller,
							runner,
							sessionId,
							sent: () => sent,
							segments,
							advance: (ms) => {
								clockMs += ms
								return clockMs
							},
						})
					} finally {
						yield* Scope.close(scope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	}

	it("sends the call once and resumes the turn with what the URL answered", async () => {
		const released = Promise.withResolvers<void>()
		await scenario(
			async () => {
				await released.promise
				return { text: '{"status":"shipped"}', is_error: false }
			},
			({ controller, runner, sessionId, sent, segments }) =>
				Effect.gen(function* () {
					const paused = yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
					expect(paused.snapshot?.status).toBe("idle")
					// The call goes out after the turn parks, so on a busy machine it can land just after.
					yield* Effect.promise(async () => {
						for (let attempt = 0; attempt < 200 && sent() === 0; attempt++) {
							await new Promise((resolve) => {
								setTimeout(resolve, 10)
							})
						}
					})
					expect(sent()).toBe(1)
					released.resolve()
					yield* Effect.promise(async () => {
						for (let attempt = 0; attempt < 200 && segments.length < 2; attempt++) {
							await new Promise((resolve) => {
								setTimeout(resolve, 10)
							})
						}
					})
					const settled = yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
					expect(settled.snapshot?.status).toBe("idle")
					expect(segments).toEqual([1, 2])
					const confirmation = yield* controller.getToolConfirmation(
						toolConfirmationId(sessionId, "call_1"),
					)
					expect(confirmation?.status).toBe("returned")
					expect(confirmation?.result_json).toContain("shipped")
					yield* controller.callToolUrl({
						id: toolConfirmationId(sessionId, "call_1"),
						tool_use_id: "call_1",
						call: urlCall,
					})
					expect(sent()).toBe(1)
				}),
		)
	})

	it("answers a call cut off before its URL answered as an error, without sending it again", async () => {
		await scenario(
			() => new Promise(() => {}),
			({ controller, runner, sessionId, sent, segments, advance }) =>
				Effect.gen(function* () {
					const paused = yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
					expect(paused.snapshot?.status).toBe("idle")
					yield* Effect.promise(() => controller.fireAlarm(advance(119_000)))
					expect(segments).toEqual([1])
					yield* Effect.promise(() => controller.fireAlarm(advance(2000)))
					const settled = yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
					expect(settled.snapshot?.status).toBe("idle")
					expect(segments).toEqual([1, 2])
					const confirmation = yield* controller.getToolConfirmation(
						toolConfirmationId(sessionId, "call_1"),
					)
					expect(confirmation?.status).toBe("returned")
					expect(confirmation?.result_json).toContain("cut off")
					expect(sent()).toBe(1)
				}),
		)
	})

	it("takes a later answer once from the holder of the call's callback token", async () => {
		let token = ""
		await scenario(
			async (body) => {
				token = String(JSON.parse(body).callback_token)
				return { text: "", is_error: false, accepted: true }
			},
			({ controller, runner, sessionId, segments, advance }) =>
				Effect.gen(function* () {
					const paused = yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
					expect(paused.snapshot?.status).toBe("idle")
					yield* Effect.promise(async () => {
						for (let attempt = 0; attempt < 200 && token === ""; attempt++) {
							await new Promise((resolve) => {
								setTimeout(resolve, 10)
							})
						}
					})
					expect(token.startsWith("tcb_")).toBe(true)
					yield* Effect.promise(() => controller.fireAlarm(advance(121_000)))
					expect(segments).toEqual([1])
					const answer = { tool_use_id: "call_1", text: "shipped", is_error: false }
					expect(yield* controller.answerToolCallback({ ...answer, token: "tcb_wrong" })).toBe(
						"unknown",
					)
					expect(yield* controller.answerToolCallback({ ...answer, token })).toBe("accepted")
					expect(yield* controller.answerToolCallback({ ...answer, token })).toBe("answered")
					yield* Effect.promise(async () => {
						for (let attempt = 0; attempt < 200 && segments.length < 2; attempt++) {
							await new Promise((resolve) => {
								setTimeout(resolve, 10)
							})
						}
					})
					expect(segments).toEqual([1, 2])
					const confirmation = yield* controller.getToolConfirmation(
						toolConfirmationId(sessionId, "call_1"),
					)
					expect(confirmation?.result_json).toContain("shipped")
				}),
		)
	})

	it("refuses a later answer after the call's deadline", async () => {
		let token = ""
		await scenario(
			async (body) => {
				token = String(JSON.parse(body).callback_token)
				return { text: "", is_error: false, accepted: true }
			},
			({ controller, runner, sessionId, advance }) =>
				Effect.gen(function* () {
					yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
					yield* Effect.promise(async () => {
						for (let attempt = 0; attempt < 200 && token === ""; attempt++) {
							await new Promise((resolve) => {
								setTimeout(resolve, 10)
							})
						}
					})
					advance(61_000)
					expect(
						yield* controller.answerToolCallback({
							tool_use_id: "call_1",
							token,
							text: "late",
							is_error: false,
						}),
					).toBe("expired")
				}),
			60_000,
		)
	})
})

describe("Spend hard guards on a running in-DO turn", () => {
	const runWithHeldTurns = async (
		sessionId: SessionId,
		body: (ctx: {
			readonly runner: SessionRunner["Service"]
			readonly controller: ReturnType<typeof makeSessionObjectController>
			readonly tenants: ReturnType<typeof makeTenantClientMemory>["service"]
			readonly createBudget: (hardLimit: number) => boolean
			readonly startTurn: (text: string) => Effect.Effect<number>
			readonly finishTurn: Effect.Effect<void>
			/** Ends the held turn with this failure instead of a reply. */
			readonly failTurnWith: (failure: TurnFailed) => void
			readonly holdNextTenantCall: Effect.Effect<{
				readonly entered: Latch.Latch
				readonly release: Latch.Latch
			}>
		}) => Effect.Effect<void>,
		limitMicroUsd?: number,
	) => {
		const db = new DatabaseSync(":memory:")
		const clockMs = 1_700_700_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		let hold: { readonly entered: Latch.Latch; readonly release: Latch.Latch } | undefined
		const heldTenants: typeof tenantMem.service = {
			...tenantMem.service,
			forTenant: (workspaceId) => {
				const tenant = tenantMem.service.forTenant(workspaceId)
				return {
					...tenant,
					workspaceBudgetAdmission: (input) => {
						const current = hold
						hold = undefined
						const asked = tenant.workspaceBudgetAdmission(input)
						return current === undefined
							? asked
							: Effect.tap(asked, () => Effect.andThen(current.entered.open, current.release.await))
					},
				}
			},
		}
		const repoMem = makeRepoClientMemory(() => clockMs)
		let started = Latch.makeUnsafe(false)
		let release = Latch.makeUnsafe(false)
		let failure: TurnFailed | undefined
		const controller = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: heldTenants,
			repos: repoMem.service,
			harness: {
				...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
				runTurn: () =>
					Effect.gen(function* () {
						const held = release
						yield* started.open
						yield* held.await
						const failed = failure
						failure = undefined
						return failed === undefined ? makeReply("done") : yield* Effect.fail(failed)
					}),
			},
		})
		const remoteRpc = makeSimulatedDoRpcClient(() => controller)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Scope.make()
					const runner = yield* buildRemoteRunner(remoteRpc.layer, repoMem.layer, scope)
					try {
						yield* runner.openSession({
							...makeOpenSessionInput(sessionId),
							...(limitMicroUsd === undefined
								? {}
								: { model_spend_limit_micro_usd: limitMicroUsd }),
						})
						const holdNextTenantCall = Effect.sync(() => {
							const next = { entered: Latch.makeUnsafe(false), release: Latch.makeUnsafe(false) }
							hold = next
							return next
						})
						const startTurn = (text: string) =>
							Effect.gen(function* () {
								started = Latch.makeUnsafe(false)
								release = Latch.makeUnsafe(false)
								const sent = yield* runner.sendUserMessage({
									session_id: sessionId,
									workspace_id: WORKSPACE_ID,
									text,
								})
								if (sent.status !== "ok") {
									throw new Error("Expected the message to start a turn")
								}
								yield* started.await
								return sent.turn
							})
						const finishTurn = Effect.gen(function* () {
							const turn = (yield* controller.getState()).turn
							yield* release.open
							const waited = yield* runner.waitForTurnSettlement(sessionId, turn, 2000)
							expect(waited.settled).toBe(true)
						})
						yield* body({
							runner,
							controller,
							tenants: tenantMem.service,
							// Created on the session's clock, so its requests settle after it.
							createBudget: (hardLimit) =>
								tenantMem
									.storeFor(WORKSPACE_ID)
									.createWorkspaceBudget({ ...workspaceBudget(hardLimit), now_ms: clockMs }).ok,
							startTurn,
							finishTurn,
							failTurnWith: (next) => {
								failure = next
							},
							holdNextTenantCall,
						})
					} finally {
						yield* release.open
						yield* Scope.close(scope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	}

	const workspaceBudget = (hardLimit: number) => ({
		id: "bdg_spend_guard",
		workspace_id: WORKSPACE_ID,
		name: "Workspace spend",
		scope_kind: "workspace" as const,
		scope_resource_id: "",
		metric: "total_spend_micro_usd" as const,
		window_kind: "lifetime" as const,
		soft_limit: 0,
		hard_limit: hardLimit,
		action: "block" as const,
		period_key: "",
	})

	const request = (sessionId: SessionId, requestId: string, turn: number) => ({
		session_id: sessionId,
		workspace_id: WORKSPACE_ID,
		request_id: requestId,
		turn,
		provider: "openai",
		model: "gpt-4o-mini",
	})

	const settlement = (sessionId: SessionId, requestId: string, cost: number | null) => ({
		session_id: sessionId,
		workspace_id: WORKSPACE_ID,
		agent_id: "agnt_in_do",
		request_id: requestId,
		model: "gpt-4o-mini",
		status: "settled" as const,
		input_tokens: 10,
		output_tokens: 10,
		total_tokens: 20,
		cost_micro_usd: cost ?? 0,
		priced: cost !== null,
		record_workspace_budgets: cost !== null,
	})

	it("refuses a new call at a spent workspace budget without ending the turn, and admits the next turn once the limit is raised", async () => {
		const sessionId = SessionId.make("sesn_spend_guard_raise")
		await runWithHeldTurns(
			sessionId,
			({ runner, controller, tenants, createBudget, startTurn, finishTurn }) =>
				Effect.gen(function* () {
					const tenant = tenants.forTenant(WORKSPACE_ID)
					expect(createBudget(1000)).toBe(true)
					const turn = yield* startTurn("spend past the budget")
					expect(yield* runner.beginModelUsage(request(sessionId, "req_first", turn))).toEqual({
						allowed: true,
						capped: true,
					})
					expect(yield* runner.beginModelUsage(request(sessionId, "req_parallel", turn))).toEqual({
						allowed: true,
						capped: true,
					})
					expect(
						yield* runner.settleModelUsage(settlement(sessionId, "req_first", 1500)),
					).toMatchObject({ ok: true, abortRunaway: false })

					expect(yield* runner.beginModelUsage(request(sessionId, "req_refused", turn))).toEqual({
						allowed: false,
						reason: "budget_reached",
					})
					// At 1x the turn keeps running so the request already sent can finish and settle.
					expect((yield* controller.getState()).status).toBe("running")
					expect(
						yield* runner.settleModelUsage(settlement(sessionId, "req_parallel", 100)),
					).toMatchObject({ ok: true, abortRunaway: false })
					expect((yield* controller.getModelRequest("req_parallel"))?.status).toBe("settled")
					expect(yield* controller.getModelRequest("req_refused")).toBeNull()
					yield* finishTurn

					const raised = yield* tenant.updateWorkspaceBudget({
						id: "bdg_spend_guard",
						workspace_id: WORKSPACE_ID,
						name: "Workspace spend",
						soft_limit: 0,
						hard_limit: 100_000,
						action: "block",
					})
					expect(raised.ok).toBe(true)
					const next = yield* startTurn("continue after the raise")
					expect(
						yield* runner.beginModelUsage(request(sessionId, "req_after_raise", next)),
					).toEqual({
						allowed: true,
						capped: true,
					})
					yield* finishTurn
				}),
		)
	})

	const billingFailure: TurnFailed = {
		_tag: "TurnFailed",
		error_type: "billing_error",
		message: "The model request was refused.",
		terminal: false,
	}

	const lastBudgetStop = (controller: ReturnType<typeof makeSessionObjectController>) =>
		Effect.map(
			controller.listEvents({ types: ["session.status_idle"], order: "desc", limit: 1 }),
			(page) => {
				const payload = JSON.parse(page.data[0]?.payloadJson ?? "{}") as {
					readonly stop_reason?: unknown
					readonly budget_stop?: unknown
				}
				return [payload.stop_reason, payload.budget_stop]
			},
		)

	it("names the workspace budget a refused call stopped the turn at, and why, on the idle event", async () => {
		const sessionId = SessionId.make("sesn_spend_guard_named")
		await runWithHeldTurns(
			sessionId,
			({ runner, controller, createBudget, startTurn, finishTurn, failTurnWith }) =>
				Effect.gen(function* () {
					expect(createBudget(1000)).toBe(true)
					const turn = yield* startTurn("spend past the budget")
					expect(yield* runner.beginModelUsage(request(sessionId, "req_spends", turn))).toEqual({
						allowed: true,
						capped: true,
					})
					yield* runner.settleModelUsage(settlement(sessionId, "req_spends", 1500))
					expect(yield* runner.beginModelUsage(request(sessionId, "req_refused", turn))).toEqual({
						allowed: false,
						reason: "budget_reached",
					})
					failTurnWith(billingFailure)
					yield* finishTurn
					expect(yield* lastBudgetStop(controller)).toEqual([
						{ type: "budget_reached" },
						{
							reason: "limit_reached",
							budget: { id: "bdg_spend_guard", name: "Workspace spend", scope_kind: "workspace" },
							limit: "workspace",
						},
					])
				}),
		)
		const unpricedId = SessionId.make("sesn_spend_guard_named_unpriced")
		await runWithHeldTurns(
			unpricedId,
			({ runner, controller, createBudget, startTurn, finishTurn, failTurnWith }) =>
				Effect.gen(function* () {
					expect(createBudget(1_000_000)).toBe(true)
					const turn = yield* startTurn("call an unpriced model")
					yield* runner.beginModelUsage(request(unpricedId, "req_unpriced", turn))
					yield* runner.settleModelUsage(settlement(unpricedId, "req_unpriced", null))
					expect(yield* runner.beginModelUsage(request(unpricedId, "req_after", turn))).toEqual({
						allowed: false,
						reason: "budget_unavailable",
					})
					failTurnWith(billingFailure)
					yield* finishTurn
					expect(yield* lastBudgetStop(controller)).toEqual([
						{ type: "budget_unavailable" },
						{
							reason: "unpriced_request",
							budget: { id: "bdg_spend_guard", name: "Workspace spend", scope_kind: "workspace" },
							limit: "workspace",
						},
					])
				}),
		)
		const ownLimitId = SessionId.make("sesn_spend_guard_named_own")
		await runWithHeldTurns(
			ownLimitId,
			({ runner, controller, startTurn, finishTurn, failTurnWith }) =>
				Effect.gen(function* () {
					const turn = yield* startTurn("spend past the session's own limit")
					yield* runner.beginModelUsage(request(ownLimitId, "req_spends", turn))
					yield* runner.settleModelUsage(settlement(ownLimitId, "req_spends", 1500))
					expect(yield* runner.beginModelUsage(request(ownLimitId, "req_refused", turn))).toEqual({
						allowed: false,
						reason: "budget_reached",
					})
					failTurnWith(billingFailure)
					yield* finishTurn
					expect(yield* lastBudgetStop(controller)).toEqual([
						{ type: "budget_reached" },
						{ reason: "limit_reached", budget: null, limit: "session" },
					])
					// The next message is refused before its turn sends anything, and says the same.
					const sent = yield* runner.sendUserMessage({
						session_id: ownLimitId,
						workspace_id: WORKSPACE_ID,
						text: "go on",
					})
					if (sent.status !== "ok") {
						throw new Error("Expected the message to be taken")
					}
					yield* runner.waitForTurnSettlement(ownLimitId, sent.turn, 2000)
					expect(yield* controller.getState()).toMatchObject({ turn: 2, status: "idle" })
					expect(yield* lastBudgetStop(controller)).toEqual([
						{ type: "budget_reached" },
						{ reason: "limit_reached", budget: null, limit: "session" },
					])
				}),
			1000,
		)
	})

	it.each([
		{ holds: "a run's cap", context: { run_spend_limits: { "1": 1000 } }, limit: "run" },
		{ holds: "a workflow budget that cannot be read", context: { budget_run_id: "arun_1" } },
	])("names $holds as what stopped the turn, not the session's own limit", async (held) => {
		const sessionId = SessionId.make("sesn_spend_guard_other_limit")
		await runWithHeldTurns(
			sessionId,
			({ runner, controller, startTurn, finishTurn, failTurnWith }) =>
				Effect.gen(function* () {
					const turn = yield* startTurn("spend under another limit")
					controller.store.patchDetails({ system_context_json: JSON.stringify(held.context) })
					expect(yield* runner.beginModelUsage(request(sessionId, "req_refused", turn))).toEqual({
						allowed: false,
						reason: "budget_unavailable",
					})
					failTurnWith(billingFailure)
					yield* finishTurn
					expect(yield* lastBudgetStop(controller)).toEqual([
						{ type: "budget_unavailable" },
						held.limit === undefined
							? undefined
							: { reason: "unpriced_request", budget: null, limit: held.limit },
					])
				}),
			1_000_000,
		)
	})

	it("refuses a stale budget read and admits a fresh call after delivery and a raise", async () => {
		const sessionId = SessionId.make("sesn_spend_race_unpriced")
		await runWithHeldTurns(
			sessionId,
			({ runner, controller, tenants, createBudget, startTurn, finishTurn, holdNextTenantCall }) =>
				Effect.gen(function* () {
					expect(createBudget(1000)).toBe(true)
					const turn = yield* startTurn("race a budget check")
					yield* runner.beginModelUsage(request(sessionId, "req_unknown", turn))
					const held = yield* holdNextTenantCall
					const racing = yield* Effect.forkChild(
						runner.beginModelUsage(request(sessionId, "req_stale", turn)),
					)
					yield* held.entered.await
					yield* runner.settleModelUsage(settlement(sessionId, "req_unknown", null))
					const tenant = tenants.forTenant(WORKSPACE_ID)
					expect((yield* tenant.updateWorkspaceBudget({ ...workspaceBudget(2000) })).ok).toBe(true)
					expect(yield* runner.beginModelUsage(request(sessionId, "req_pending", turn))).toEqual({
						allowed: false,
						reason: "budget_unavailable",
					})
					yield* controller.flushTenantOutbox()
					yield* held.release.open
					expect(yield* Fiber.join(racing)).toEqual({
						allowed: false,
						reason: "budget_unavailable",
					})
					expect(yield* runner.beginModelUsage(request(sessionId, "req_fresh", turn))).toEqual({
						allowed: true,
						capped: true,
					})
					yield* runner.settleModelUsage(settlement(sessionId, "req_fresh", 0))
					yield* finishTurn
				}),
		)
	})
	it("refuses a new call after an unpriced request while only a workspace budget applies", async () => {
		const sessionId = SessionId.make("sesn_spend_guard_unpriced")
		await runWithHeldTurns(
			sessionId,
			({ runner, controller, createBudget, startTurn, finishTurn }) =>
				Effect.gen(function* () {
					expect(createBudget(1_000_000)).toBe(true)
					const turn = yield* startTurn("call an unpriced model")
					expect(yield* runner.beginModelUsage(request(sessionId, "req_unpriced", turn))).toEqual({
						allowed: true,
						capped: true,
					})
					expect(
						yield* runner.settleModelUsage(settlement(sessionId, "req_unpriced", null)),
					).toMatchObject({ ok: true })
					expect((yield* controller.getState()).spend.limitMicroUsd).toBeUndefined()
					expect(yield* runner.beginModelUsage(request(sessionId, "req_after", turn))).toEqual({
						allowed: false,
						reason: "budget_unavailable",
					})
					expect((yield* controller.getState()).status).toBe("running")
					yield* finishTurn
				}),
		)
	})

	it("refuses a call whose admission saw the limit reached while it waited on the workspace", async () => {
		const sessionId = SessionId.make("sesn_spend_guard_race")
		await runWithHeldTurns(
			sessionId,
			({ runner, controller, startTurn, finishTurn, holdNextTenantCall }) =>
				Effect.gen(function* () {
					const turn = yield* startTurn("race the settlement")
					expect(yield* runner.beginModelUsage(request(sessionId, "req_spends", turn))).toEqual({
						allowed: true,
						capped: true,
					})
					const held = yield* holdNextTenantCall
					const racing = yield* Effect.forkChild(
						runner.beginModelUsage(request(sessionId, "req_racing", turn)),
					)
					yield* held.entered.await
					expect(
						yield* runner.settleModelUsage({
							...settlement(sessionId, "req_spends", 1500),
							record_workspace_budgets: false,
						}),
					).toMatchObject({ ok: true, abortRunaway: false })
					yield* held.release.open
					expect(yield* Fiber.join(racing)).toEqual({ allowed: false, reason: "budget_reached" })
					expect(yield* controller.getModelRequest("req_racing")).toBeNull()
					expect((yield* controller.getState()).spend.requestsStarted).toBe(1)
					expect((yield* controller.getState()).status).toBe("running")
					yield* finishTurn
				}),
			1000,
		)
	})
})

describe("Model usage a harness reports to the session's own object", () => {
	it("admits and settles only the session's own requests, after checking the price snapshot", async () => {
		const db = new DatabaseSync(":memory:")
		let clockMs = 1_700_000_000_000
		const controller = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: makeTenantClientMemory(() => clockMs).service,
			repos: makeRepoClientMemory(() => clockMs).service,
			harness: makeStubHarness(() => Effect.succeed(makeReply("unused"))),
		})
		const sessionId = "sesn_direct_usage"
		const begin = (overrides: Partial<Parameters<SessionObjectShape["beginModelUsage"]>[0]>) =>
			Effect.runPromise(
				controller.beginModelUsage({
					session_id: sessionId,
					request_id: "req_direct",
					turn: 1,
					provider: "openai",
					model: "gpt-4o-mini",
					pricing_json: '{"type":"unknown","reason":"price_unavailable"}',
					...overrides,
				}),
			)
		const settle = (session_id: string) =>
			Effect.runPromise(
				controller.settleModelUsage({
					session_id,
					request_id: "req_direct",
					usage_known: false,
					cost: { type: "unknown", micro_usd: null },
					...emptyTokenCounts,
				}),
			)
		try {
			await Effect.runPromise(
				controller.init({
					sessionId,
					tenantId: "wksp_direct_usage",
					agentId: "agnt_direct_usage",
					agentVersion: 1,
					environmentId: "env_direct_usage",
					harness: "pi",
					model: "gpt-4o-mini",
				}),
			)
			await Effect.runPromise(controller.applyAction({ type: "start_turn", runId: "run_direct" }))
			clockMs += 1

			expect(await begin({ session_id: "sesn_someone_else" })).toEqual({ ok: false })
			expect(await begin({ pricing_json: '{"type":"priced"}' })).toEqual({ ok: false })
			expect(await begin({ turn: 2 })).toEqual({ ok: false, turn_ended: true })
			expect(await Effect.runPromise(controller.getModelRequest("req_direct"))).toBeNull()
			expect(await begin({})).toEqual({ ok: true, capped: false })

			expect(await settle("sesn_someone_else")).toEqual({ ok: false, abortRunaway: false })
			expect(await settle(sessionId)).toEqual({ ok: true, abortRunaway: false })
			expect(await Effect.runPromise(controller.getModelRequest("req_direct"))).toMatchObject({
				status: "settled",
			})
		} finally {
			db.close()
		}
	})

	it("counts a request's cost once against the session's own limit wherever the object dies", async () => {
		const settleKilledAt = async (at: number) => {
			const db = new DatabaseSync(":memory:")
			const now = () => 1_700_000_000_000
			const tenants = makeTenantClientMemory(now).service
			const repos = makeRepoClientMemory(now).service
			const open = (sql: DoSql) =>
				makeSessionObjectController({
					sql,
					alarmPlatform: NOOP_ALARM,
					now,
					tenants,
					repos,
					harness: makeStubHarness(() => Effect.succeed(makeReply("unused"))),
				})
			const request = { session_id: "sesn_cut_settlement", request_id: "req_cut" }
			const settle = (controller: SessionObjectShape) =>
				controller.settleModelUsage({
					...request,
					usage_known: true,
					...emptyTokenCounts,
					cost: { type: "catalog_estimate", micro_usd: 500 },
				})
			const killed = killedAtWrite(db, at)
			try {
				const controller = open(killed.sql)
				await Effect.runPromise(
					Effect.gen(function* () {
						yield* controller.init({
							sessionId: request.session_id,
							tenantId: WORKSPACE_ID,
							agentId: "agnt_in_do",
							agentVersion: 1,
							environmentId: "env_in_do",
							harness: "pi",
							model: "gpt-4o-mini",
						})
						yield* controller.applyAction({ type: "set_spend_limit", limitMicroUsd: 100 })
						yield* controller.applyAction({ type: "start_turn", runId: "run_cut" })
						yield* controller.beginModelUsage({
							...request,
							turn: 1,
							provider: "openai",
							model: "gpt-4o-mini",
							pricing_json: '{"type":"unknown","reason":"price_unavailable"}',
						})
					}),
				)
				killed.arm()
				await Effect.runPromiseExit(settle(controller))
				const died = killed.disarm()
				const restarted = open(makeNodeDoSql(db))
				const answer = await Effect.runPromise(settle(restarted))
				const { spend } = restarted.store.getState()
				return { died, answer, settled: spend.requestsSettled, cost: spend.settledMicroUsd }
			} finally {
				db.close()
			}
		}
		let at = 0
		let died = true
		while (died) {
			at += 1
			const outcome = await settleKilledAt(at)
			expect(outcome, `killed at write ${at}`).toMatchObject({
				answer: { ok: true, abortRunaway: true },
				settled: 1,
				cost: 500,
			})
			died = outcome.died
		}
		expect(at).toBeGreaterThan(1)
	})
})

describe("Messages of other senders", () => {
	it.each([
		["the next turn", false, 2, "bob"],
		["the turn after one whose message was taken back", true, 3, "carol"],
	] as const)(
		"keeps an alarm for %s when a turn ends with other senders waiting",
		async (_, takenBack, nextTurn, nextActor) => {
			const db = new DatabaseSync(":memory:")
			let clockMs = 1_700_950_000_000
			let wake: number | null = null
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const repoMem = makeRepoClientMemory(() => clockMs)
			const sessionId = SessionId.make("sesn_in_do_next_sender")
			const release = Latch.makeUnsafe(false)
			const ran: Array<string> = []
			const build = () =>
				makeSessionObjectController({
					sql: makeNodeDoSql(db),
					alarmPlatform: {
						getAlarm: () => wake,
						setAlarm: (at) => {
							wake = at
						},
						deleteAlarm: () => {
							wake = null
						},
					},
					now: () => clockMs,
					tenants: tenantMem.service,
					repos: repoMem.service,
					harness: makeStubHarness((args) =>
						Effect.gen(function* () {
							ran.push(`${args.turn} ${args.input.join()}`)
							if (ran.length === 1) {
								yield* release.await
							} else if (ran.length === 2) {
								return yield* Effect.never
							}
							return makeReply("done")
						}),
					),
				})
			let controller = build()
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const scope = yield* Scope.make()
						const rpc = makeSimulatedDoRpcClient(() => controller)
						const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
						try {
							yield* runner.openSession(makeOpenSessionInput(sessionId))
							for (const actor of ["alice", "bob", "carol"]) {
								yield* runner.sendUserMessage({
									session_id: sessionId,
									workspace_id: WORKSPACE_ID,
									text: actor,
									actor,
								})
							}
							yield* Effect.promise(() => vi.waitFor(() => expect(ran).toEqual(["1 alice"])))
							const [waiting] = yield* controller.listPendingInputs()
							if (takenBack && waiting !== undefined) {
								yield* controller.cancelPendingInput(waiting.inputId)
							}

							clockMs += 1000
							yield* release.open
							yield* Effect.promise(() =>
								vi.waitFor(() => expect(ran).toEqual(["1 alice", `${nextTurn} ${nextActor}`])),
							)
							const deadline = clockMs + RECOVERY_TICK_INTERVAL_MS
							expect(yield* controller.getState()).toMatchObject({
								status: "running",
								turn: nextTurn,
							})
							expect(
								db
									.prepare("SELECT due_at FROM alarm_jobs WHERE job_id = 'session:recovery-tick'")
									.get()?.due_at,
							).toBe(deadline)
							expect(wake).not.toBeNull()

							// The object dies during that turn, and nothing but its alarm brings it back.
							controller = build()
							clockMs = deadline
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
							const settled = yield* runner.waitForTurnSettlement(sessionId, 3, "2 seconds")
							expect(settled.snapshot?.status).toBe("idle")
							expect(ran.slice(2)).toEqual([
								`${nextTurn} ${nextActor}`,
								...(takenBack ? [] : ["3 carol"]),
							])
						} finally {
							yield* Scope.close(scope, Exit.void)
						}
					}),
				)
			} finally {
				db.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)
})

describe("Messages scheduled for later", () => {
	it.each(["healthy", "stale"])(
		"keeps the recovery deadline of a %s turn across due messages",
		async (health) => {
			const db = new DatabaseSync(":memory:")
			let clockMs = 1_700_950_000_000
			const deadline = clockMs + RECOVERY_TICK_INTERVAL_MS
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const repoMem = makeRepoClientMemory(() => clockMs)
			const sessionId = SessionId.make("sesn_in_do_scheduled_running")
			const started = Latch.makeUnsafe(false)
			const release = Latch.makeUnsafe(false)
			const inputs: Array<ReadonlyArray<string>> = []
			const build = () =>
				makeSessionObjectController({
					sql: makeNodeDoSql(db),
					alarmPlatform: NOOP_ALARM,
					now: () => clockMs,
					tenants: tenantMem.service,
					repos: repoMem.service,
					harness: makeStubHarness((args) =>
						Effect.gen(function* () {
							inputs.push(args.input)
							if (inputs.length === 1) {
								yield* started.open
								yield* release.await
							}
							return makeReply("done")
						}),
					),
				})
			let controller = build()
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const scope = yield* Scope.make()
						const rpc = makeSimulatedDoRpcClient(() => controller)
						const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
						try {
							yield* runner.openSession(makeOpenSessionInput(sessionId))
							yield* runner.sendUserMessage({
								session_id: sessionId,
								workspace_id: WORKSPACE_ID,
								text: "first",
							})
							yield* started.await
							for (const text of ["second", "third"]) {
								const due = clockMs + 5000
								yield* controller.scheduleUserMessage({
									input_id: "evt_" + text,
									text,
									blocks: [{ type: "text", text }],
									images: [],
									scheduled_for_ms: due,
								})
								clockMs = due
								yield* Effect.promise(() => controller.fireAlarm(clockMs))
								expect((yield* controller.getState()).status).toBe("running")
								expect(
									db
										.prepare("SELECT due_at FROM alarm_jobs WHERE job_id = 'session:recovery-tick'")
										.get()?.due_at,
								).toBe(deadline)
								if (health === "stale") {
									controller = build()
								}
							}
							expect(yield* controller.countPendingInputs()).toBe(2)
							expect(inputs).toEqual([["first"]])
							if (health === "stale") {
								clockMs = deadline
								yield* Effect.promise(() => controller.fireAlarm(clockMs))
							} else {
								yield* release.open
							}
							const settled = yield* runner.waitForTurnSettlement(sessionId, 2, "2 seconds")
							expect(settled.snapshot?.status).toBe("idle")
							expect(yield* controller.countPendingInputs()).toBe(0)
							expect(inputs).toEqual([
								["first"],
								...(health === "stale" ? [["first"]] : []),
								["second", "third"],
							])
						} finally {
							yield* Scope.close(scope, Exit.void)
						}
					}),
				)
			} finally {
				db.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)
	it.each(["refusal", "budget_reached", "budget_unavailable"] as const)(
		"starts a due scheduled message's turn after a turn that ended in %s",
		async (stopReason) => {
			const db = new DatabaseSync(":memory:")
			let clockMs = 1_700_950_000_000
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const repoMem = makeRepoClientMemory(() => clockMs)
			const sessionId = SessionId.make("sesn_in_do_scheduled_after_stop")
			const asked: Array<ReadonlyArray<string>> = []
			const controller = makeSessionObjectController({
				sql: makeNodeDoSql(db),
				alarmPlatform: NOOP_ALARM,
				now: () => clockMs,
				tenants: tenantMem.service,
				repos: repoMem.service,
				harness: makeStubHarness((args) =>
					Effect.sync(() => {
						asked.push(args.input)
						return makeReply("done")
					}),
				),
			})
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const scope = yield* Scope.make()
						const rpc = makeSimulatedDoRpcClient(() => controller)
						const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
						try {
							yield* runner.openSession(makeOpenSessionInput(sessionId))
							yield* controller.applyAction({ type: "start_turn", runId: "stopped" })
							yield* controller.applyAction({ type: "complete_turn", stopReason })
							const due = clockMs + 60_000
							yield* controller.scheduleUserMessage({
								input_id: "evt_due",
								text: "due",
								blocks: [{ type: "text", text: "due" }],
								images: [],
								scheduled_for_ms: due,
							})
							clockMs = due
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
							yield* runner.waitForTurnSettlement(sessionId, 2, "2 seconds")
							expect(asked).toEqual([["due"]])
							expect(yield* controller.countPendingInputs()).toBe(0)
						} finally {
							yield* Scope.close(scope, Exit.void)
						}
					}),
				)
			} finally {
				db.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)
	it.each([
		{ stopReason: "refusal", sent: "after", ends: "end_turn" },
		{ stopReason: "budget_reached", sent: "after", ends: "budget_reached" },
		{ stopReason: "budget_unavailable", sent: "after", ends: "budget_unavailable" },
		{ stopReason: "refusal", sent: "during", ends: null },
		{ stopReason: "budget_reached", sent: "during", ends: null },
		{ stopReason: "budget_unavailable", sent: "during", ends: null },
	] as const)(
		"with no record that it queued, a message sent $sent a turn that ended in $stopReason leaves the queue; its turn ends: $ends",
		async ({ stopReason, sent, ends }) => {
			const db = new DatabaseSync(":memory:")
			let clockMs = 1_700_960_000_000
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const repoMem = makeRepoClientMemory(() => clockMs)
			const sessionId = SessionId.make("sesn_in_do_queued_after_stop")
			const asked: Array<ReadonlyArray<string>> = []
			const controller = makeSessionObjectController({
				sql: makeNodeDoSql(db),
				alarmPlatform: NOOP_ALARM,
				now: () => clockMs,
				tenants: tenantMem.service,
				repos: repoMem.service,
				harness: makeStubHarness((args) =>
					Effect.sync(() => {
						asked.push(args.input)
						return makeReply("done")
					}),
				),
			})
			const send = controller.submitUserInput({
				runId: "queued",
				inputId: "evt_queued",
				text: "queued",
				images: [],
				maxPending: 8,
				awaitingAdmission: true,
				eventPayload: { type: "user.message", content: [{ type: "text", text: "queued" }] },
			})
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const scope = yield* Scope.make()
						const rpc = makeSimulatedDoRpcClient(() => controller)
						const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
						try {
							yield* runner.openSession({
								...makeOpenSessionInput(sessionId),
								model_spend_limit_micro_usd: 100,
							})
							yield* controller.applyAction({ type: "start_turn", runId: "stopped" })
							if (sent === "during") {
								yield* send
							}
							if (stopReason !== "refusal") {
								const spent =
									stopReason === "budget_reached"
										? "$.spend.settledMicroUsd"
										: "$.spend.unpricedRequests"
								db.prepare("UPDATE session_meta SET state_json = json_set(state_json, ?, 100)").run(
									spent,
								)
							}
							yield* controller.applyAction({ type: "complete_turn", stopReason })
							yield* controller.appendEvent({
								eventId: "evt_stopped",
								turn: 1,
								type: "session.status_idle",
								payload: { type: "session.status_idle", stop_reason: { type: stopReason } },
							})
							if (sent === "after") {
								yield* send
							}
							yield* controller.awaitAdmission(clockMs + ADMISSION_WAIT_MS)
							clockMs += ADMISSION_WAIT_MS
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
							expect(yield* controller.countPendingInputs()).toBe(1)
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
							const { turn, lastStopReason } = yield* runner
								.waitForTurnSettlement(sessionId, ends === null ? 1 : 2, "2 seconds")
								.pipe(Effect.andThen(controller.getState()))
							expect({ turn, lastStopReason }).toEqual(
								ends === null
									? { turn: 1, lastStopReason: stopReason }
									: { turn: 2, lastStopReason: ends },
							)
							// A budget that still blocks ends the new turn before it asks a model.
							expect(asked).toEqual(ends === "end_turn" ? [["queued"]] : [])
							expect(yield* controller.countPendingInputs()).toBe(ends === null ? 1 : 0)
						} finally {
							yield* Scope.close(scope, Exit.void)
						}
					}),
				)
			} finally {
				db.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)
	it("starts a repeating message's turn at each of its times, across restarts and a cut send, until it is cancelled", async () => {
		const db = new DatabaseSync(":memory:")
		let clockMs = Date.parse("2026-03-07T20:00:00Z")
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const sessionId = SessionId.make("sesn_in_do_repeating")
		const asked: Array<string> = []
		const build = () =>
			makeSessionObjectController({
				sql: makeNodeDoSql(db),
				alarmPlatform: NOOP_ALARM,
				now: () => clockMs,
				tenants: tenantMem.service,
				repos: repoMem.service,
				harness: makeStubHarness((args) =>
					Effect.sync(() => {
						asked.push(`${args.turn} ${args.input.join(" | ")}`)
						return makeReply("done")
					}),
				),
			})
		let controller = build()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Scope.make()
					const rpc = makeSimulatedDoRpcClient(() => controller)
					const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
					const wakeAt = (at: string) =>
						Effect.gen(function* () {
							clockMs = Date.parse(at)
							controller = build()
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
						})
					const next = Effect.suspend(() => controller.listScheduledInputs()).pipe(
						Effect.map((rows) =>
							rows.map(({ scheduledFor }) => new Date(scheduledFor).toISOString()),
						),
					)
					try {
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						// Nine in New York, on the day its clocks go forward.
						yield* controller.scheduleUserMessage({
							input_id: "evt_plan",
							text: "plan",
							blocks: [{ type: "text", text: "plan" }],
							images: [],
							scheduled_for_ms: Date.parse("2026-03-08T13:00:00Z"),
							repeat: { expression: "0 9 * * *", timezone: "America/New_York" },
						})
						yield* wakeAt("2026-03-08T13:00:00Z")
						yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						expect(asked).toEqual(["1 plan"])

						// Three times are missed.
						yield* wakeAt("2026-03-11T14:00:00Z")
						yield* runner.waitForTurnSettlement(sessionId, 2, "2 seconds")
						expect(asked).toEqual(["1 plan", "2 plan"])

						// The object dies between the send and everything after it.
						controller.store.releaseScheduledInput("evt_plan", Date.parse("2026-03-12T13:00:00Z"))
						yield* wakeAt("2026-03-12T13:00:00Z")
						yield* runner.waitForTurnSettlement(sessionId, 3, "2 seconds")
						expect(asked).toEqual(["1 plan", "2 plan", "3 plan"])
						expect(yield* next).toEqual(["2026-03-13T13:00:00.000Z"])

						expect(yield* controller.cancelPendingInput("evt_plan")).toEqual({
							type: "unscheduled",
						})
						yield* wakeAt("2026-03-13T13:00:00Z")
						expect(asked).toHaveLength(3)
						expect((yield* controller.getState()).turn).toBe(3)
					} finally {
						yield* Scope.close(scope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it.each([
		["scheduled", false],
		["scheduled", true],
		["repeating", false],
		["repeating", true],
	] as const)(
		"ends a turn waiting on a confirmation when a %s message comes due, and starts the message's turn (cut after the send: %s)",
		async (kind, cut) => {
			const db = new DatabaseSync(":memory:")
			let clockMs = 1_700_950_000_000
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const repoMem = makeRepoClientMemory(() => clockMs)
			const sessionId = SessionId.make("sesn_in_do_scheduled_paused")
			const asked: Array<string> = []
			const controller: ReturnType<typeof makeSessionObjectController> =
				makeSessionObjectController({
					sql: makeNodeDoSql(db),
					alarmPlatform: NOOP_ALARM,
					now: () => clockMs,
					tenants: tenantMem.service,
					repos: repoMem.service,
					harness: {
						...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
						runTurn: (args) =>
							Effect.gen(function* () {
								asked.push(args.input.join(" | "))
								if (args.turn > 1) {
									return makeReply("stretching")
								}
								yield* controller.putToolConfirmation({
									id: toolConfirmationId(sessionId, "call_1"),
									turn: args.turn,
									tool_use_id: "call_1",
									tool_name: "deploy",
									input_json: "{}",
									kind: "confirmation",
									expires_at: clockMs + 3_600_000,
								})
								return yield* Effect.fail({
									_tag: "TurnPaused" as const,
									model_usage: { input_tokens: 0, output_tokens: 0 },
								})
							}),
					},
				})
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const scope = yield* Scope.make()
						const rpc = makeSimulatedDoRpcClient(() => controller)
						const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
						try {
							yield* runner.openSession(makeOpenSessionInput(sessionId))
							yield* runner.sendUserMessage({
								session_id: sessionId,
								workspace_id: WORKSPACE_ID,
								text: "deploy",
							})
							yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
							expect((yield* controller.getState()).status).toBe("paused")
							const due = clockMs + 15_000
							expect(
								yield* controller.scheduleUserMessage({
									input_id: "evt_reminder",
									text: "Remind me to stretch.",
									blocks: [{ type: "text", text: "Remind me to stretch." }],
									images: [],
									scheduled_for_ms: due,
									...(kind === "repeating"
										? { repeat: { expression: "0 * * * *", timezone: "UTC" } }
										: {}),
								}),
							).toEqual({ status: "scheduled", turn: 2 })

							clockMs = due
							if (cut) {
								expect(controller.store.releaseScheduledInput("evt_reminder", due)).not.toBeNull()
							}
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
							const settled = yield* runner.waitForTurnSettlement(sessionId, 2, "2 seconds")
							expect(settled.snapshot?.status).toBe("idle")
							expect(asked).toEqual(["deploy", "Remind me to stretch."])
							expect(
								(yield* controller.getToolConfirmation(toolConfirmationId(sessionId, "call_1")))
									?.status,
							).not.toBe("pending")
						} finally {
							yield* Scope.close(scope, Exit.void)
						}
					}),
				)
			} finally {
				db.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)

	describe("messages that wait in a workspace that starts no turn", () => {
		const text = "The one that waits."
		const makeWorld = (sessionIds: ReadonlyArray<SessionId>) => {
			let clockMs = Date.now()
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const repoMem = makeRepoClientMemory(() => clockMs)
			const databases = new Map(
				sessionIds.map((id) => [id as string, new DatabaseSync(":memory:")]),
			)
			const finish = Latch.makeUnsafe(true)
			const asked: Array<string> = []
			let reachable = true
			const looks: Array<number> = []
			const tenants: typeof tenantMem.service = {
				...tenantMem.service,
				workspaceAdmission: (id) =>
					Effect.suspend(() => {
						looks.push(clockMs)
						return reachable
							? tenantMem.service.workspaceAdmission(id)
							: Effect.die(new Error("The workspace does not answer."))
					}),
			}
			const open = (id: string) => {
				const db = databases.get(id)
				if (db === undefined) {
					throw new Error(`No session ${id}`)
				}
				return makeSessionObjectController({
					sql: makeNodeDoSql(db),
					alarmPlatform: NOOP_ALARM,
					now: () => clockMs,
					tenants,
					repos: repoMem.service,
					harness: {
						...makeStubHarness((args) =>
							Effect.gen(function* () {
								asked.push(args.input.join(" | "))
								yield* finish.await
								return makeReply("done")
							}),
						),
						interrupt: () => Effect.asVoid(finish.open),
					},
				})
			}
			const objects = new Map(sessionIds.map((id) => [id as string, open(id)]))
			const object = (id: string) => {
				const found = objects.get(id)
				if (found === undefined) {
					throw new Error(`No session ${id}`)
				}
				return found
			}
			const update = (
				change: Partial<Parameters<typeof tenantMem.service.directory.updateWorkspace>[0]>,
			) =>
				tenantMem.service.directory.updateWorkspace({
					id: WORKSPACE_ID,
					name: null,
					description: null,
					metadata_json: null,
					...change,
				})
			return {
				asked,
				looks,
				finish,
				object,
				rpc: makeSimulatedDoRpcClient(object),
				repoLayer: repoMem.layer,
				now: () => clockMs,
				restart: (id: string) => objects.set(id, open(id)),
				createWorkspace: tenantMem.service.directory.createWorkspace({
					id: WORKSPACE_ID,
					name: "Waiting",
					description: "",
					metadata_json: "{}",
				}),
				update,
				pause: (paused: boolean) => update({ admission: { paused, reason: "" } }),
				erase: tenantMem.service.directory.beginWorkspaceErasure(WORKSPACE_ID),
				setReachable: (next: boolean) => {
					reachable = next
				},
				skip: (ms: number) => {
					clockMs += ms
				},
				/** Two recovery ticks for every session, so whatever may start has started. */
				tick: Effect.gen(function* () {
					for (let n = 0; n < 2; n++) {
						clockMs += RECOVERY_TICK_INTERVAL_MS
						for (const id of sessionIds) {
							yield* Effect.promise(() => object(id).fireAlarm(clockMs))
						}
					}
				}),
				/** Fires the alarm until the waiting message starts its turn, for the two minutes that may take. */
				tickUntilStarted: (id: string) =>
					Effect.gen(function* () {
						for (let n = 0; n < (2 * 60_000) / RECOVERY_TICK_INTERVAL_MS; n++) {
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => object(id).fireAlarm(clockMs))
							if ((yield* object(id).countPendingInputs()) === 0) {
								return
							}
						}
						throw new Error("The message still waits two minutes after the resume.")
					}),
				close: () => {
					tenantMem.close()
					repoMem.close()
					for (const db of databases.values()) {
						db.close()
					}
				},
			}
		}
		const messageDue = (id: string, scheduled_for_ms: number) => ({
			input_id: `evt_${id}`,
			text,
			blocks: [{ type: "text" as const, text }],
			images: [],
			scheduled_for_ms,
		})

		const sessionId = SessionId.make("sesn_in_do_waits")
		const at = { session_id: sessionId, workspace_id: WORKSPACE_ID }

		it.each([
			"behind a turn",
			"behind a stopped turn",
			"scheduled",
			"repeating",
			"an ended process",
		] as const)(
			"keeps a message waiting while the workspace is paused and runs it once after that: %s",
			async (kind) => {
				const world = makeWorld([sessionId])
				try {
					await Effect.runPromise(
						Effect.gen(function* () {
							const runner = yield* buildRemoteRunner(
								world.rpc.layer,
								world.repoLayer,
								yield* Effect.scope,
							)
							yield* world.createWorkspace
							yield* runner.openSession(makeOpenSessionInput(sessionId))
							const behind = kind === "behind a turn" || kind === "behind a stopped turn"
							if (behind) {
								yield* world.finish.close
							}
							yield* runner.sendUserMessage({ ...at, text: "first" })
							if (behind) {
								expect(yield* runner.sendUserMessage({ ...at, text })).toMatchObject({
									status: "ok",
									started: false,
								})
								yield* world.pause(true)
								yield* kind === "behind a turn" ? world.finish.open : runner.sendUserInterrupt(at)
							}
							yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
							if (!behind) {
								yield* world.pause(true)
								yield* kind === "an ended process"
									? world.object(sessionId).wakeForProcess({ input_id: "evt_ended", turn: 1, text })
									: world.object(sessionId).scheduleUserMessage({
											...messageDue("later", world.now() + 1000),
											...(kind === "repeating"
												? {
														repeat: {
															expression: `${(DateTime.getPartUtc(DateTime.makeUnsafe(world.now()), "minute") + 30) % 60} * * * *`,
															timezone: "UTC",
														},
													}
												: {}),
										})
							}

							// A repeating message is due three times.
							for (let hour = 0; hour < 3; hour++) {
								yield* world.tick
								world.skip(kind === "repeating" && hour < 2 ? 3_600_000 : 0)
							}
							expect(yield* world.object(sessionId).getState()).toMatchObject({
								status: "idle",
								turn: 1,
							})
							expect(yield* world.object(sessionId).countPendingInputs()).toBe(1)

							yield* world.pause(false)
							yield* world.tickUntilStarted(sessionId)
							yield* runner.waitForTurnSettlement(sessionId, 2, "2 seconds")
							yield* world.tick
							expect(yield* world.object(sessionId).getState()).toMatchObject({
								status: "idle",
								turn: 2,
							})
							expect(world.asked).toEqual(["first", text])
						}).pipe(Effect.scoped),
					)
				} finally {
					world.close()
				}
			},
		)

		it.each([
			["runs a message that was waiting when its session object restarted once", true],
			["starts no message that was waiting when the deletion of its workspace began", false],
		] as const)("%s", async (_title, restarts) => {
			const world = makeWorld([sessionId])
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const runner = yield* buildRemoteRunner(
							world.rpc.layer,
							world.repoLayer,
							yield* Effect.scope,
						)
						yield* world.createWorkspace
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						const before = world.object(sessionId)
						yield* before.scheduleUserMessage(messageDue("due", world.now() + 1))
						yield* Effect.promise(() => before.fireAlarm(world.now() + 1))
						expect(yield* before.countPendingInputs()).toBe(1)
						if (restarts) {
							world.restart(sessionId)
						} else {
							expect(yield* world.erase).toMatchObject({ ok: true })
						}
						yield* world.tick
						if (restarts) {
							yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
							yield* world.tick
						}
						expect(world.asked).toEqual(restarts ? [text] : [])
					}).pipe(Effect.scoped),
				)
			} finally {
				world.close()
			}
		})

		it("asks less often the longer the pause lasts, also after a restart, and starts the message within two minutes of its end", async () => {
			const world = makeWorld([sessionId])
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const runner = yield* buildRemoteRunner(
							world.rpc.layer,
							world.repoLayer,
							yield* Effect.scope,
						)
						yield* world.createWorkspace
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						yield* world
							.object(sessionId)
							.scheduleUserMessage(messageDue("later", world.now() + 1000))
						yield* world.pause(true)
						world.looks.length = 0
						for (let minute = 0; minute < 60; minute++) {
							if (minute === 30) {
								world.restart(sessionId)
							}
							yield* world.tick
						}
						const waits = world.looks.slice(1).map((at, n) => at - (world.looks[n] ?? at))
						expect(waits.slice(0, 5)).toEqual(
							Array.from({ length: 5 }, () => RECOVERY_TICK_INTERVAL_MS),
						)
						expect(waits).toEqual(waits.toSorted((a, b) => a - b))
						expect(waits.at(-1)).toBe(2 * 60_000)
						expect(world.looks.length).toBeLessThan(50)
						expect(world.asked).toEqual([])

						yield* world.pause(false)
						yield* world.tickUntilStarted(sessionId)
						yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						expect(world.asked).toEqual([text])
					}).pipe(Effect.scoped),
				)
			} finally {
				world.close()
			}
		})

		it("starts a waiting message on the next tick after a long time in which its workspace did not answer", async () => {
			const world = makeWorld([sessionId])
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const runner = yield* buildRemoteRunner(
							world.rpc.layer,
							world.repoLayer,
							yield* Effect.scope,
						)
						yield* world.createWorkspace
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						yield* world
							.object(sessionId)
							.scheduleUserMessage(messageDue("later", world.now() + 1000))
						world.setReachable(false)
						for (let n = 0; n < 5; n++) {
							yield* world.tick
						}
						expect(world.asked).toEqual([])
						expect(yield* world.object(sessionId).countPendingInputs()).toBe(1)

						world.setReachable(true)
						yield* world.tick
						yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						expect(world.asked).toEqual([text])
					}).pipe(Effect.scoped),
				)
			} finally {
				world.close()
			}
		})

		it("starts no more sessions than the workspace runs at once after the pause, and loses no message", async () => {
			const ids = [SessionId.make("sesn_in_do_waits_a"), SessionId.make("sesn_in_do_waits_b")]
			const world = makeWorld(ids)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const runner = yield* buildRemoteRunner(
							world.rpc.layer,
							world.repoLayer,
							yield* Effect.scope,
						)
						yield* world.createWorkspace
						yield* world.update({ limits: { max_running_sessions: 1 } })
						for (const id of ids) {
							yield* runner.openSession(makeOpenSessionInput(id))
							yield* world.object(id).scheduleUserMessage(messageDue(id, world.now() + 1000))
						}
						yield* world.pause(true)
						yield* world.tick
						expect(world.asked).toEqual([])

						yield* world.finish.close
						yield* world.pause(false)
						yield* world.tick
						const statuses = Effect.forEach(ids, (id) =>
							Effect.map(world.object(id).getState(), ({ status }) => status),
						)
						expect(yield* statuses).toEqual(["running", "idle"])
						expect(yield* world.object(ids[1] ?? "").countPendingInputs()).toBe(1)

						yield* world.finish.open
						yield* runner.waitForTurnSettlement(ids[0] ?? "", 1, "2 seconds")
						yield* world.tick
						yield* runner.waitForTurnSettlement(ids[1] ?? "", 1, "2 seconds")
						yield* world.tick
						expect(yield* statuses).toEqual(["idle", "idle"])
						expect(world.asked).toEqual([text, text])
					}).pipe(Effect.scoped),
				)
			} finally {
				world.close()
			}
		})
	})

	it("lets word of an ended process wait for a paused turn, and ends the turn it starts over the spend limit before the agent runs", async () => {
		const db = new DatabaseSync(":memory:")
		let clockMs = 1_700_960_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const sessionId = SessionId.make("sesn_in_do_process_ended")
		const at = { session_id: sessionId, workspace_id: WORKSPACE_ID }
		const heard: Array<string> = []
		const answers: Array<unknown> = []
		let ask = (_turn: number): Effect.Effect<unknown> => Effect.void
		const controller: ReturnType<typeof makeSessionObjectController> = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: tenantMem.service,
			repos: repoMem.service,
			harness: {
				...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
				runTurn: (args) =>
					Effect.gen(function* () {
						heard.push(args.input.join(" | "))
						answers.push(yield* ask(args.turn))
						if (args.turn !== 2) {
							return makeReply("done")
						}
						yield* controller.putToolConfirmation({
							id: toolConfirmationId(sessionId, "call_1"),
							turn: args.turn,
							tool_use_id: "call_1",
							tool_name: "deploy",
							input_json: "{}",
							kind: "confirmation",
							expires_at: clockMs + 3_600_000,
						})
						return yield* Effect.fail({
							_tag: "TurnPaused" as const,
							model_usage: { input_tokens: 0, output_tokens: 0 },
						})
					}),
			},
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Effect.scope
					const rpc = makeSimulatedDoRpcClient(() => controller)
					const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
					const request = { ...at, provider: "openai", model: "gpt-4o-mini" }
					ask = (turn) =>
						Effect.gen(function* () {
							const request_id = `req_${turn}`
							const begun = yield* runner.beginModelUsage({ ...request, request_id, turn })
							if (turn === 3) {
								yield* runner.settleModelUsage({
									...at,
									agent_id: "agnt_in_do",
									request_id,
									status: "settled",
									input_tokens: 1,
									output_tokens: 1,
									total_tokens: 2,
									cost_micro_usd: 100,
									priced: true,
								})
							}
							return begun
						})
					const settled = (turn: number) =>
						runner.waitForTurnSettlement(sessionId, turn, "2 seconds")
					const ended = (input_id: string, turn: number) =>
						Effect.gen(function* () {
							const text = `${input_id} ended.`
							expect(yield* controller.wakeForProcess({ input_id, turn, text })).toBe(true)
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
							clockMs += 5000
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
						})
					yield* runner.openSession({
						...makeOpenSessionInput(sessionId),
						model_spend_limit_micro_usd: 100,
					})
					yield* runner.sendUserMessage({ ...at, text: "build" })
					yield* settled(1)
					yield* ended("first", 1)
					yield* settled(2)
					expect((yield* controller.getState()).status).toBe("paused")
					yield* ended("second", 1)
					expect((yield* controller.getState()).status).toBe("paused")
					expect(yield* controller.countPendingInputs()).toBe(1)
					yield* runner.sendUserInterrupt(at)
					expect(yield* controller.countPendingInputs()).toBe(0)
					yield* ended("third", 1)
					expect((yield* controller.getState()).turn).toBe(2)

					yield* runner.sendUserMessage({ ...at, text: "build again" })
					yield* settled(3)
					yield* ended("fourth", 3)
					yield* settled(4)
					expect(yield* controller.getState()).toMatchObject({
						status: "idle",
						turn: 4,
						lastStopReason: "budget_reached",
					})

					// Between turns an interrupt takes back what waits and silences what still runs.
					yield* controller.wakeForProcess({ input_id: "fifth", turn: 4, text: "fifth ended." })
					expect(yield* controller.listScheduledInputs()).toHaveLength(1)
					expect((yield* runner.sendUserInterrupt(at)).status).toBe("ok")
					expect(yield* controller.listScheduledInputs()).toEqual([])
					yield* ended("sixth", 4)
					expect(yield* controller.getState()).toMatchObject({ status: "idle", turn: 4 })
					expect(heard).toEqual(["build", "first ended.", "build again"])
					expect(answers).toEqual([
						{ allowed: true, capped: true },
						{ allowed: true, capped: true },
						{ allowed: true, capped: true },
					])
				}).pipe(Effect.scoped),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it("holds a message until its time, then starts a turn with it from the object's alarm, and never sends a cancelled one", async () => {
		const db = new DatabaseSync(":memory:")
		let clockMs = 1_700_900_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const sessionId = SessionId.make("sesn_in_do_scheduled_01")
		const asked: Array<string> = []
		const controller: ReturnType<typeof makeSessionObjectController> = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			alarmPlatform: NOOP_ALARM,
			now: () => clockMs,
			tenants: tenantMem.service,
			repos: repoMem.service,
			harness: {
				...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
				runTurn: (args) =>
					Effect.sync(() => {
						asked.push(args.input.join(" | "))
						return makeReply("on it")
					}),
			},
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Scope.make()
					const rpc = makeSimulatedDoRpcClient(() => controller)
					const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, scope)
					try {
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						const twoMinutes = clockMs + 120_000
						const scheduled = yield* controller.scheduleUserMessage({
							input_id: "evt_later",
							text: "Remind me to stretch.",
							blocks: [{ type: "text", text: "Remind me to stretch." }],
							images: [],
							scheduled_for_ms: twoMinutes,
						})
						expect(scheduled).toEqual({ status: "scheduled", turn: 1 })
						yield* controller.scheduleUserMessage({
							input_id: "evt_cancelled",
							text: "Never mind.",
							blocks: [{ type: "text", text: "Never mind." }],
							images: [],
							scheduled_for_ms: twoMinutes,
						})
						expect(yield* controller.cancelPendingInput("evt_cancelled")).toEqual({
							type: "unscheduled",
						})
						expect((yield* controller.listScheduledInputs()).map(({ inputId }) => inputId)).toEqual(
							["evt_later"],
						)

						clockMs += 60_000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(asked).toEqual([])
						expect((yield* controller.getState()).turn).toBe(0)

						clockMs = twoMinutes
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(yield* controller.listScheduledInputs()).toEqual([])
						clockMs += 5000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						const settled = yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						expect(settled.snapshot?.status).toBe("idle")
						expect(asked).toEqual(["Remind me to stretch."])
						const events = yield* controller.listEvents({ afterSeq: 0, limit: 50 })
						expect(
							events.data.filter((e) => e.type === "user.message").map((e) => e.eventId),
						).toEqual(["evt_later"])
					} finally {
						yield* Scope.close(scope, Exit.void)
					}
				}),
			)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})
})

for (const kind of ["confirmation", "custom_tool"] as const) {
	it.each(["before", "after"] as const)(
		"replays " + kind + " after a crash %s committing the answer",
		async (phase) => {
			using db = new DatabaseSync(":memory:")
			const sql = makeNodeDoSql(db)
			let clockMs = 1_700_800_000_000
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const repoMem = makeRepoClientMemory(() => clockMs)
			const sessionId = SessionId.make("sesn_in_do_replay")
			const segments: Array<number> = []
			let trip = false
			let controller: ReturnType<typeof makeSessionObjectController>
			const open = () =>
				makeSessionObjectController({
					sql: {
						...sql,
						transaction: <A>(fn: () => A) => {
							const result = sql.transaction(fn)
							if (
								trip &&
								db.prepare("SELECT 1 FROM tool_confirmations WHERE status!='pending'").get()
							) {
								trip = false
								throw new Error("after commit")
							}
							return result
						},
					},
					alarmPlatform: NOOP_ALARM,
					now: () => clockMs,
					tenants: tenantMem.service,
					repos: repoMem.service,
					harness: {
						...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
						runTurn: (args) =>
							Effect.gen(function* () {
								segments.push(args.segment)
								if (args.segment > 1) {
									return makeReply("completed")
								}
								yield* controller.putToolConfirmation({
									id: toolConfirmationId(sessionId, "call_1"),
									turn: args.turn,
									tool_use_id: "call_1",
									tool_name: "deploy",
									input_json: "{}",
									kind,
									expires_at: clockMs + 60_000,
								})
								if (phase === "before") {
									yield* controller.putToolConfirmation({
										id: toolConfirmationId(sessionId, "call_2"),
										turn: args.turn,
										tool_use_id: "call_2",
										tool_name: "publish",
										input_json: "{}",
										kind: "confirmation",
										expires_at: clockMs + 60_000,
									})
								}
								return yield* Effect.fail({
									_tag: "TurnPaused" as const,
									model_usage: { input_tokens: 0, output_tokens: 0 },
								})
							}),
					},
				})
			controller = open()
			try {
				await Effect.runPromise(
					Effect.scoped(
						Effect.gen(function* () {
							const rpc = makeSimulatedDoRpcClient(() => controller)
							const runner = yield* buildRemoteRunner(rpc.layer, repoMem.layer, yield* Effect.scope)
							const target = { session_id: sessionId, workspace_id: WORKSPACE_ID }
							yield* runner.openSession(makeOpenSessionInput(sessionId))
							yield* runner.sendUserMessage({ ...target, text: "deploy" })
							yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
							const answer = (event_id: string, allow = true) =>
								kind === "confirmation"
									? runner.answerToolConfirmation({
											...target,
											event_id,
											tool_use_id: "call_1",
											allow,
										})
									: runner.returnCustomToolResult({
											...target,
											event_id,
											tool_use_id: "call_1",
											text: allow ? "done" : "conflict",
										})
							const eventType =
								kind === "confirmation" ? "user.tool_confirmation" : "user.custom_tool_result"
							if (phase === "before") {
								const denied = yield* runner.answerToolConfirmation({
									...target,
									event_id: "evt_denied",
									tool_use_id: "call_2",
									allow: false,
								})
								expect(denied).toMatchObject({ status: "ok", resumed: false })
								expect(controller.store.getState().pendingActionCallIds).toEqual(["call_1"])
								expect(
									controller.store.getToolConfirmation(toolConfirmationId(sessionId, "call_2"))
										?.status,
								).toBe("denied")
								db.exec(
									"CREATE TEMP TRIGGER crash BEFORE INSERT ON events WHEN NEW.type='" +
										eventType +
										"' BEGIN SELECT RAISE(ABORT, 'cut'); END",
								)
							} else {
								trip = true
							}
							expect(Exit.isFailure(yield* Effect.exit(answer("evt_stable")))).toBe(true)
							db.exec("DROP TRIGGER IF EXISTS crash")
							controller = open()
							if (phase === "after") {
								clockMs += 30_000
								yield* Effect.promise(() => controller.fireAlarm(clockMs))
							}
							const retry = yield* answer("evt_stable")
							expect(retry).toMatchObject({ status: "ok", resumed: true })
							expect(yield* answer("evt_stable")).toEqual(retry)
							expect((yield* answer("evt_conflict", false)).status).toBe("not_pending")
							yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
							for (let n = 0; n < 4; n++) {
								clockMs += 30_000
								yield* Effect.promise(() => controller.fireAlarm(clockMs))
							}
							yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
							expect(segments).toEqual([1, 2])
							expect(
								controller.store
									.listEvents({ limit: 100 })
									.data.filter((row) => row.type === eventType && row.eventId === "evt_stable"),
							).toHaveLength(1)
							expect(controller.store.getState().pendingActionCallIds).toEqual([])
							expect(
								controller.store.getToolConfirmation(toolConfirmationId(sessionId, "call_1"))
									?.status,
							).toBe(kind === "confirmation" ? "approved" : "returned")
						}),
					),
				)
			} finally {
				tenantMem.close()
				repoMem.close()
			}
		},
	)
}

describe("Tenant outbox wakes", () => {
	it("sleeps through backoff and brings the wake forward for fresh work after restart", async () => {
		const db = new DatabaseSync(":memory:")
		let now = 1_700_000_000_000
		let wake: number | null = null
		let deliveries = 0
		const tenants = makeTenantClientMemory(() => now)
		const open = () =>
			makeSessionObjectController({
				sql: makeNodeDoSql(db),
				now: () => now,
				alarmPlatform: {
					getAlarm: () => wake,
					setAlarm: (at) => {
						wake = at
					},
					deleteAlarm: () => {
						wake = null
					},
				},
				tenants: {
					...tenants.service,
					forTenant: (id) => {
						const tenant = tenants.service.forTenant(id)
						return {
							...tenant,
							recordListingRows: (rows, mounts) =>
								Effect.suspend(() => {
									deliveries++
									return deliveries <= 13
										? Effect.die(new Error("listing unavailable"))
										: tenant.recordListingRows(rows, mounts)
								}),
						}
					},
				},
			})
		const fire = async (controller: ReturnType<typeof open>) => {
			if (wake === null) {
				throw new Error("missing wake")
			}
			now = wake
			wake = null
			await controller.fireAlarm(now)
		}
		try {
			const initial = open()
			await Effect.runPromise(
				initial.init({
					sessionId: "sesn_wake",
					tenantId: WORKSPACE_ID,
					agentId: "agnt_wake",
					agentVersion: 1,
					environmentId: "env_wake",
					harness: "pi",
					model: "openai/gpt-5.4-mini",
				}),
			)
			await Effect.runPromise(initial.applyAction({ type: "start_turn", runId: "run_wake" }))
			await Effect.runPromise(
				initial.admitModelRequest({
					request_id: "req_wake",
					turn: 1,
					provider: "openai",
					model: "openai/gpt-5.4-mini",
				}),
			)
			await Effect.runPromise(
				initial.applyAction({ type: "complete_turn", stopReason: "end_turn" }),
			)
			for (let attempt = 1; attempt <= 13; attempt++) {
				await fire(initial)
				expect(deliveries).toBe(attempt)
			}
			const retry = now + 3_600_000
			expect(wake).toBe(retry)
			const restarted = open()
			wake = null
			await restarted.resume(now)
			expect(wake).toBe(retry)
			await Effect.runPromise(
				restarted.settleModelRequest({
					request_id: "req_wake",
					status: "settled",
					input_tokens: 120,
					output_tokens: 45,
					total_tokens: 165,
					cost_micro_usd: 320,
					priced: true,
				}),
			)
			expect(wake).toBe(now + 3000)
			await fire(restarted)
			expect(deliveries).toBe(13)
			expect(restarted.store.countPendingOutbox()).toBe(1)
			expect(wake).toBe(retry)
			await fire(restarted)
			expect(deliveries).toBe(14)
			expect(restarted.store.countPendingOutbox()).toBe(0)
			expect(wake).toBeNull()
		} finally {
			db.close()
			tenants.close()
		}
	})
	it("continues a bounded batch and clears only the outbox wake after an inline flush", async () => {
		const db = new DatabaseSync(":memory:")
		let now = 1_700_000_000_000
		let wake: number | null = null
		const tenants = makeTenantClientMemory(() => now)
		const controller = makeSessionObjectController({
			sql: makeNodeDoSql(db),
			now: () => now,
			tenants: tenants.service,
			alarmPlatform: {
				setAlarm: (at) => {
					wake = at
				},
				deleteAlarm: () => {
					wake = null
				},
			},
		})
		try {
			await Effect.runPromise(
				controller.init({
					sessionId: "sesn_batch",
					tenantId: WORKSPACE_ID,
					agentId: "agnt_batch",
					agentVersion: 1,
					environmentId: "env_batch",
					harness: "pi",
					model: "openai/gpt-5.4-mini",
				}),
			)
			await Effect.runPromise(controller.applyAction({ type: "start_turn", runId: "run_batch" }))
			const recovery = now + RECOVERY_TICK_INTERVAL_MS
			for (let i = 0; i < MAX_OUTBOX_FLUSH_BATCH; i++) {
				controller.store.enqueueUsageSettlement({
					requestId: "req_batch_" + i,
					model: "openai/gpt-5.4-mini",
					inputTokens: 1,
					outputTokens: 1,
					costMicroUsd: 1,
					settledAt: now,
				})
			}
			expect(wake).toBe(now + 3000)
			now += 3000
			await controller.fireAlarm(now)
			expect(controller.store.countPendingOutbox()).toBe(1)
			expect(wake).toBe(now + 5000)
			expect(await Effect.runPromise(controller.flushTenantOutbox())).toMatchObject({
				flushed: 1,
				remaining: 0,
			})
			expect(wake).toBe(recovery)
		} finally {
			db.close()
			tenants.close()
		}
	})
})
it.each([
	"staggered",
	"reverse",
	"equal",
	"untimed",
	"indefinite",
	"next turn",
	"next segment",
	"interrupted",
])("keeps the next tool deadline across restarts (%s)", async (scenario) => {
	using db = new DatabaseSync(":memory:")
	const start = 1_700_800_000_000
	let clockMs = start
	let wake: number | null = null
	const tenants = makeTenantClientMemory(() => clockMs)
	const repos = makeRepoClientMemory(() => clockMs)
	const sessionId = SessionId.make("sesn_deadlines")
	const segmentTurns: Array<number> = []
	let controller: ReturnType<typeof makeSessionObjectController>
	const open = () =>
		makeSessionObjectController({
			sql: makeNodeDoSql(db),
			now: () => clockMs,
			alarmPlatform: {
				getAlarm: () => wake,
				setAlarm: (at) => {
					wake = at
				},
				deleteAlarm: () => {
					wake = null
				},
			},
			tenants: tenants.service,
			repos: repos.service,
			harness: {
				...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
				runTurn: (args) =>
					Effect.gen(function* () {
						segmentTurns.push(args.turn)
						const put = (id: string, delay: number | null) =>
							controller.putToolConfirmation({
								id: toolConfirmationId(sessionId, id),
								turn: args.turn,
								tool_use_id: id,
								tool_name: "deploy",
								input_json: "{}",
								kind: id === "first" ? "confirmation" : "custom_tool",
								...(delay === null ? {} : { expires_at: clockMs + delay }),
							})
						if (args.segment === 1 && args.turn === 1) {
							if (scenario === "reverse") {
								yield* put("second", 61_000)
							}
							yield* put("first", scenario === "indefinite" ? null : 60_000)
							if (["staggered", "equal", "untimed", "interrupted"].includes(scenario)) {
								yield* put(
									"second",
									scenario === "untimed" ? null : scenario === "equal" ? 60_000 : 61_000,
								)
							}
						} else if (
							(args.turn === 2 && args.segment === 1) ||
							(scenario === "next segment" && args.segment === 2)
						) {
							yield* put("second", 60_000)
						} else {
							return makeReply("done")
						}
						return yield* Effect.fail({
							_tag: "TurnPaused" as const,
							model_usage: { input_tokens: 0, output_tokens: 0 },
						})
					}),
			},
		})
	controller = open()
	const deadlines = () =>
		db
			.prepare("SELECT due_at FROM alarm_jobs WHERE job_id = 'session:action-expiry'")
			.all()
			.map((row) => row.due_at)
	const fire = (offset: number) =>
		Effect.promise(async () => {
			clockMs = start + offset
			controller = open()
			await controller.resume(clockMs)
			await controller.fireAlarm(clockMs)
		})
	const status = (id: string) =>
		controller.store.getToolConfirmation(toolConfirmationId(sessionId, id))?.status
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const rpc = makeSimulatedDoRpcClient(() => controller)
					const runner = yield* buildRemoteRunner(rpc.layer, repos.layer, yield* Effect.scope)
					const target = { session_id: sessionId, workspace_id: WORKSPACE_ID }
					const send = (turn: number) =>
						Effect.gen(function* () {
							yield* runner.sendUserMessage({ ...target, text: "deploy" })
							yield* runner.waitForTurnSettlement(sessionId, turn, "2 seconds")
						})
					yield* runner.openSession(makeOpenSessionInput(sessionId))
					yield* send(1)
					if (scenario === "next turn") {
						clockMs += 15_000
						yield* runner.answerToolConfirmation({ ...target, tool_use_id: "first", allow: true })
						yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						yield* send(2)
					}
					if (scenario === "interrupted") {
						yield* controller.patchDetails({ interrupted: true })
					}
					expect(deadlines()).toEqual(scenario === "indefinite" ? [] : [start + 60_000])
					yield* fire(60_000)
					const turn = scenario === "next turn" ? 2 : 1
					yield* runner.waitForTurnSettlement(sessionId, turn, "2 seconds")
					const next =
						scenario === "next turn" ? 75_000 : scenario === "next segment" ? 120_000 : 61_000
					if (["staggered", "reverse", "next turn", "next segment"].includes(scenario)) {
						expect(status("second")).toBe("pending")
						expect(deadlines()).toEqual([start + next])
						const scheduled = (): number | null => wake
						const earlier = scheduled()
						if (earlier !== null && earlier < start + next) {
							yield* fire(earlier - start)
						}
						expect(wake).toBe(start + next)
						yield* fire(next)
						yield* runner.waitForTurnSettlement(sessionId, turn, "2 seconds")
					}
					yield* fire(next + 1)
					expect(deadlines()).toEqual([])
					if (["untimed", "indefinite", "interrupted"].includes(scenario)) {
						expect(segmentTurns).toEqual([1])
						expect(status(scenario === "untimed" ? "second" : "first")).toBe("pending")
					} else {
						expect(status("second")).toBe("expired")
						expect(segmentTurns).toEqual(
							scenario === "next turn"
								? [1, 1, 2, 2]
								: scenario === "next segment"
									? [1, 1, 1]
									: [1, 1],
						)
					}
				}),
			),
		)
	} finally {
		tenants.close()
		repos.close()
	}
})

it.each(["approval", "tool result", "timeout"] as const)(
	"keeps what the user asked when a new session object takes the %s, for the model picked next",
	async (kind) => {
		using db = new DatabaseSync(":memory:")
		let clockMs = 1_700_900_000_000
		const tenants = makeTenantClientMemory(() => clockMs)
		const repos = makeRepoClientMemory(() => clockMs)
		const sessionId = SessionId.make("sesn_answered_later")
		const ran: Array<HarnessTurnInput> = []
		let controller: ReturnType<typeof makeSessionObjectController>
		const open = () =>
			makeSessionObjectController({
				sql: makeNodeDoSql(db),
				now: () => clockMs,
				alarmPlatform: NOOP_ALARM,
				tenants: tenants.service,
				repos: repos.service,
				harness: {
					...makeStubHarness(() => Effect.succeed(makeReply("unused"))),
					runTurn: (args) =>
						Effect.gen(function* () {
							ran.push(args)
							if (args.turn > 1) {
								return makeReply("next")
							}
							if (args.segment > 1) {
								return {
									...makeReply("deployed"),
									late_steers: [`${turnOperationId(1)}:steer:evt_late`],
								}
							}
							yield* controller.putToolConfirmation({
								id: toolConfirmationId(sessionId, "call_1"),
								turn: 1,
								tool_use_id: "call_1",
								tool_name: "deploy",
								input_json: "{}",
								kind: kind === "tool result" ? "custom_tool" : "confirmation",
								expires_at: clockMs + 60_000,
							})
							return yield* Effect.fail({
								_tag: "TurnPaused" as const,
								model_usage: { input_tokens: 0, output_tokens: 0 },
							})
						}),
				},
			})
		controller = open()
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const rpc = makeSimulatedDoRpcClient(() => controller)
						const runner = yield* buildRemoteRunner(rpc.layer, repos.layer, yield* Effect.scope)
						const target = { session_id: sessionId, workspace_id: WORKSPACE_ID }
						const askNewModel = (turn: number) =>
							Effect.gen(function* () {
								expect(
									yield* controller.selectRuntime({
										harness: "pi",
										model: { id: `openai/model-${turn}` },
									}),
								).toBe("selected")
								yield* runner.sendUserMessage({ ...target, text: "And now?" })
								yield* runner.waitForTurnSettlement(sessionId, turn, "2 seconds")
								return ran.at(-1)?.published?.[0]
							})
						yield* runner.openSession(makeOpenSessionInput(sessionId))
						yield* runner.sendUserMessage({ ...target, text: "Deploy the site" })
						yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						yield* controller.appendEvent({
							eventId: "evt_late",
							turn: 1,
							type: "user.message",
							payload: { type: "user.message", content: [{ type: "text", text: "Too late" }] },
						})

						controller = open()
						if (kind === "timeout") {
							clockMs += 60_000
							yield* Effect.promise(async () => {
								await controller.resume(clockMs)
								await controller.fireAlarm(clockMs)
							})
						} else if (kind === "approval") {
							yield* runner.answerToolConfirmation({
								...target,
								tool_use_id: "call_1",
								allow: true,
							})
						} else {
							yield* runner.returnCustomToolResult({
								...target,
								tool_use_id: "call_1",
								text: "done",
							})
						}
						yield* runner.waitForTurnSettlement(sessionId, 1, "2 seconds")
						const exchange = { turn: 1, user: "Deploy the site", assistant: "deployed" }
						expect(yield* askNewModel(2)).toEqual(exchange)

						// An exchange that was stored without what the user asked reads it from the log.
						const { system_context_json } = yield* controller.getDetails()
						const emptied = (system_context_json ?? "").replace('"Deploy the site"', '""')
						expect(emptied).not.toBe(system_context_json)
						yield* controller.patchDetails({ system_context_json: emptied })
						expect((yield* askNewModel(3))?.user).toContain("Deploy the site")
					}),
				),
			)
		} finally {
			tenants.close()
			repos.close()
		}
	},
	30_000,
)
