import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { orDieObjectUpdating, placedStub, placement } from "../Placement.ts"
import { readTurnTelemetryReporter, traceRpcEffect } from "../Sqlite/TurnTelemetry.ts"
import { SessionDO } from "./SessionDoDef.ts"
import type { SessionObjectShape } from "./SessionDoDef.ts"

/** Typed RPC stub for interacting with a single `SessionDO` instance. */
export type SessionStub = Omit<SessionObjectShape, "beginModelUsage" | "settleModelUsage">

/** Service interface for resolving per-session `SessionDO` stubs. */
export interface SessionClientService {
	readonly forSession: (sessionId: string) => SessionStub
}

/** Effect service tag for accessing per-session `SessionDO` stubs. */
export class SessionClient extends Context.Service<SessionClient, SessionClientService>()(
	"@checkfu/api/SessionClient",
) {}

/** Calls the sessions of `namespace`, for `caller` in telemetry. */
export const makeSessionClient = Effect.fnUntraced(function* (
	namespace: Effect.Success<typeof SessionDO>,
	caller: string,
) {
	const where = yield* Effect.orDie(placement)
	const runtime = yield* Cloudflare.Worker
	const telemetry = yield* readTurnTelemetryReporter
	const stubs = placedStub(namespace, where)
	const run = <A, E2>(effect: Effect.Effect<A, E2, RuntimeContext>): Effect.Effect<A> =>
		orDieObjectUpdating(Effect.provideService(effect, RuntimeContext, runtime))

	const stubFor = (sessionId: string): SessionStub => {
		const call = <A, E2>(
			method: keyof SessionStub & string,
			fn: (stub: ReturnType<typeof stubs>) => Effect.Effect<A, E2, RuntimeContext>,
		): Effect.Effect<A> =>
			traceRpcEffect(
				telemetry,
				caller,
				"SessionDO",
				method,
				Effect.suspend(() => run(fn(stubs(sessionId)))),
			)
		return {
			init: (input) => call("init", (s) => s.init(input)),
			getMeta: () => call("getMeta", (s) => s.getMeta()),
			getState: () => call("getState", (s) => s.getState()),
			getSnapshot: () => call("getSnapshot", (s) => s.getSnapshot()),
			getUnreportedSpend: () => call("getUnreportedSpend", (s) => s.getUnreportedSpend()),
			slot: () => call("slot", (s) => s.slot()),
			failInterruptedTurn: (fence) =>
				call("failInterruptedTurn", (s) => s.failInterruptedTurn(fence)),
			endTurnSegment: (input) => call("endTurnSegment", (s) => s.endTurnSegment(input)),
			archive: () => call("archive", (s) => s.archive()),
			applyAction: (action) => call("applyAction", (s) => s.applyAction(action)),
			submitUserInput: (input) => call("submitUserInput", (s) => s.submitUserInput(input)),
			listPendingInputs: (hints) => call("listPendingInputs", (s) => s.listPendingInputs(hints)),
			cancelPendingInput: (inputId) =>
				call("cancelPendingInput", (s) => s.cancelPendingInput(inputId)),
			moveAgentVersion: (move) => call("moveAgentVersion", (s) => s.moveAgentVersion(move)),
			agentVersionAt: (seq) => call("agentVersionAt", (s) => s.agentVersionAt(seq)),
			steerPendingInput: (inputId, turn) =>
				call("steerPendingInput", (s) => s.steerPendingInput(inputId, turn)),
			listScheduledInputs: () => call("listScheduledInputs", (s) => s.listScheduledInputs()),
			scheduleUserMessage: (input) =>
				call("scheduleUserMessage", (s) => s.scheduleUserMessage(input)),
			wakeForProcess: (input) => call("wakeForProcess", (s) => s.wakeForProcess(input)),
			resultTakenBy: (turn) => call("resultTakenBy", (s) => s.resultTakenBy(turn)),
			countPendingInputs: () => call("countPendingInputs", (s) => s.countPendingInputs()),
			recordSubagentSession: (sessionId, turn) =>
				call("recordSubagentSession", (s) => s.recordSubagentSession(sessionId, turn)),
			listSubagentSessions: () => call("listSubagentSessions", (s) => s.listSubagentSessions()),
			importHistory: (input) => call("importHistory", (s) => s.importHistory(input)),
			drainPendingInputs: (input) => call("drainPendingInputs", (s) => s.drainPendingInputs(input)),
			heartbeatRun: (runId) => call("heartbeatRun", (s) => s.heartbeatRun(runId)),
			appendEvent: (input) => call("appendEvent", (s) => s.appendEvent(input)),
			listEvents: (options) => call("listEvents", (s) => s.listEvents(options)),
			archiveTurns: (keepTurns) => call("archiveTurns", (s) => s.archiveTurns(keepTurns)),
			getLatestSeq: () => call("getLatestSeq", (s) => s.getLatestSeq()),
			historyPassages: (input) => call("historyPassages", (s) => s.historyPassages(input)),
			historyScope: (turn) => call("historyScope", (s) => s.historyScope(turn)),
			searchHistory: (input) => call("searchHistory", (s) => s.searchHistory(input)),
			readHistory: (input) => call("readHistory", (s) => s.readHistory(input)),
			getRun: (turn) => call("getRun", (s) => s.getRun(turn)),
			getRunForEvent: (eventId) => call("getRunForEvent", (s) => s.getRunForEvent(eventId)),
			findInput: (inputId) => call("findInput", (s) => s.findInput(inputId)),
			getTurnActor: (turn) => call("getTurnActor", (s) => s.getTurnActor(turn)),
			getRunBudgetReport: (requestId, turn) =>
				call("getRunBudgetReport", (s) => s.getRunBudgetReport(requestId, turn)),
			getTurnOpener: (turn) => call("getTurnOpener", (s) => s.getTurnOpener(turn)),
			getFirstTurn: () => call("getFirstTurn", (s) => s.getFirstTurn()),
			readTurnEvents: (turn, payloadTypes) =>
				call("readTurnEvents", (s) => s.readTurnEvents(turn, payloadTypes)),
			getRunCommits: (turn) => call("getRunCommits", (s) => s.getRunCommits(turn)),
			listRuns: (options) => call("listRuns", (s) => s.listRuns(options)),
			subscribeEvents: (sid) =>
				Stream.unwrap(
					traceRpcEffect(
						telemetry,
						caller,
						"SessionDO",
						"subscribeEvents",
						Effect.sync(() =>
							stubs(sessionId)
								.subscribeEvents(sid)
								.pipe(Stream.provideService(RuntimeContext, runtime), Stream.orDie),
						),
					),
				),
			recordStep: (input) => call("recordStep", (s) => s.recordStep(input)),
			exportForkSnapshot: (atSeq, options) =>
				call("exportForkSnapshot", (s) => s.exportForkSnapshot(atSeq, options)),
			importForkEvents: (events, headCommitId, options) =>
				call("importForkEvents", (s) => s.importForkEvents(events, headCommitId, options)),
			receiveTenantBudgetStop: () =>
				call("receiveTenantBudgetStop", (s) => s.receiveTenantBudgetStop()),
			getDetails: () => call("getDetails", (s) => s.getDetails()),
			patchDetails: (patch) => call("patchDetails", (s) => s.patchDetails(patch)),
			patchSettings: (patch, context) =>
				call("patchSettings", (s) => s.patchSettings(patch, context)),
			selectRuntime: (next) => call("selectRuntime", (s) => s.selectRuntime(next)),
			changeMount: (change) => call("changeMount", (s) => s.changeMount(change)),
			putToolConfirmation: (input) =>
				call("putToolConfirmation", (s) => s.putToolConfirmation(input)),
			getToolConfirmation: (id) => call("getToolConfirmation", (s) => s.getToolConfirmation(id)),
			callToolUrl: (input) => call("callToolUrl", (s) => s.callToolUrl(input)),
			answerToolCallback: (input) => call("answerToolCallback", (s) => s.answerToolCallback(input)),
			commitToolAnswer: (input) => call("commitToolAnswer", (s) => s.commitToolAnswer(input)),
			resolveToolConfirmation: (input) =>
				call("resolveToolConfirmation", (s) => s.resolveToolConfirmation(input)),
			listPendingToolConfirmations: (turn) =>
				call("listPendingToolConfirmations", (s) => s.listPendingToolConfirmations(turn)),
			putSessionOutputs: (input) => call("putSessionOutputs", (s) => s.putSessionOutputs(input)),
			getSessionOutputs: (turn) => call("getSessionOutputs", (s) => s.getSessionOutputs(turn)),
			listSessionOutputs: (options) =>
				call("listSessionOutputs", (s) => s.listSessionOutputs(options)),
			admitModelRequest: (input) => call("admitModelRequest", (s) => s.admitModelRequest(input)),
			admitSubagentRequest: (input) =>
				call("admitSubagentRequest", (s) => s.admitSubagentRequest(input)),
			recordSubagentSpend: (report) =>
				call("recordSubagentSpend", (s) => s.recordSubagentSpend(report)),
			spentLimit: (turn) => call("spentLimit", (s) => s.spentLimit(turn)),
			settleModelRequest: (input) => call("settleModelRequest", (s) => s.settleModelRequest(input)),
			getModelRequest: (requestId) => call("getModelRequest", (s) => s.getModelRequest(requestId)),
			listModelRequests: (options) =>
				call("listModelRequests", (s) => s.listModelRequests(options)),
			getUsageSummary: () => call("getUsageSummary", (s) => s.getUsageSummary()),
			forkAttempt: (identity) => call("forkAttempt", (s) => s.forkAttempt(identity)),
			readIdempotency: (keyHash) => call("readIdempotency", (s) => s.readIdempotency(keyHash)),
			claimIdempotency: (input) => call("claimIdempotency", (s) => s.claimIdempotency(input)),
			flushTenantOutbox: () => call("flushTenantOutbox", (s) => s.flushTenantOutbox()),
			expediteTurnEndSync: () => call("expediteTurnEndSync", (s) => s.expediteTurnEndSync()),
			pendingOutboxCount: () => call("pendingOutboxCount", (s) => s.pendingOutboxCount()),
			requestDeletion: (input) => call("requestDeletion", (s) => s.requestDeletion(input)),
			beginPublish: (fork) => call("beginPublish", (s) => s.beginPublish(fork)),
			finishPublish: () => call("finishPublish", (s) => s.finishPublish()),
			abandonFork: () => call("abandonFork", (s) => s.abandonFork()),
			abandonOpen: (opener) => call("abandonOpen", (s) => s.abandonOpen(opener)),
			beginDeletion: (input) => call("beginDeletion", (s) => s.beginDeletion(input)),
			driveDeletionCleanup: () => call("driveDeletionCleanup", (s) => s.driveDeletionCleanup()),
			settleArchiveWebhook: () => call("settleArchiveWebhook", (s) => s.settleArchiveWebhook()),
			driveArchiveTeardown: () => call("driveArchiveTeardown", (s) => s.driveArchiveTeardown()),
			erase: () => call("erase", (s) => s.erase()),
			runnerOpenSession: (input) => call("runnerOpenSession", (s) => s.runnerOpenSession(input)),
			runnerSendInitialMessages: (input) =>
				call("runnerSendInitialMessages", (s) => s.runnerSendInitialMessages(input)),
			runnerSendUserMessage: (input) =>
				call("runnerSendUserMessage", (s) => s.runnerSendUserMessage(input)),
			runnerSteerQueuedMessage: (input) =>
				call("runnerSteerQueuedMessage", (s) => s.runnerSteerQueuedMessage(input)),
			runnerSendSystemMessage: (input) =>
				call("runnerSendSystemMessage", (s) => s.runnerSendSystemMessage(input)),
			runnerChangeContext: (input) =>
				call("runnerChangeContext", (s) => s.runnerChangeContext(input)),
			runnerSendUserInterrupt: (input) =>
				call("runnerSendUserInterrupt", (s) => s.runnerSendUserInterrupt(input)),
			runnerAnswerToolConfirmation: (input) =>
				call("runnerAnswerToolConfirmation", (s) => s.runnerAnswerToolConfirmation(input)),
			runnerReturnCustomToolResult: (input) =>
				call("runnerReturnCustomToolResult", (s) => s.runnerReturnCustomToolResult(input)),
			runnerArchiveSession: (sid, workspaceId) =>
				call("runnerArchiveSession", (s) => s.runnerArchiveSession(sid, workspaceId)),
			runnerDeleteSession: (sid, workspaceId) =>
				call("runnerDeleteSession", (s) => s.runnerDeleteSession(sid, workspaceId)),
			awaitAdmission: (expiresAt) => call("awaitAdmission", (s) => s.awaitAdmission(expiresAt)),
			dropLateInputs: (nowMs) => call("dropLateInputs", (s) => s.dropLateInputs(nowMs)),
			runnerWaitForTurnSettlement: (sid, turn, timeoutMs) =>
				call("runnerWaitForTurnSettlement", (s) =>
					s.runnerWaitForTurnSettlement(sid, turn, timeoutMs),
				),
			runnerBeginModelUsage: (input) =>
				call("runnerBeginModelUsage", (s) => s.runnerBeginModelUsage(input)),
			runnerSettleModelUsage: (input) =>
				call("runnerSettleModelUsage", (s) => s.runnerSettleModelUsage(input)),
		}
	}

	return { forSession: stubFor } satisfies SessionClientService
})

/** Live `SessionClient` layer routing calls to deployed `SessionDO` Durable Object stubs. */
export const SessionClientLive = Layer.effect(
	SessionClient,
	Effect.flatMap(SessionDO, (namespace) => makeSessionClient(namespace, "ApiWorker")),
)
