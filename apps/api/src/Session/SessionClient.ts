import * as Cloudflare from "@alchemy.run/cloudflare"
import { MAX_SCHEDULED_USER_MESSAGES } from "@checkfu/sdk/Limits"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { orDieObjectUpdating, placedStub, placement } from "../Placement.ts"
import { readTurnTelemetryReporter, traceRpcEffect } from "../Sqlite/TurnTelemetry.ts"
import { SessionDO } from "./SessionDoDef.ts"
import type { SessionObjectShape } from "./SessionDoDef.ts"
import type { SessionEventStreamChunk } from "./SessionEventBus.ts"
import type { SessionStore } from "./SessionStore.ts"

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
			getSettledSpend: () => call("getSettledSpend", (s) => s.getSettledSpend()),
			slot: () => call("slot", (s) => s.slot()),
			failInterruptedTurn: (fence) =>
				call("failInterruptedTurn", (s) => s.failInterruptedTurn(fence)),
			endTurnSegment: (input) => call("endTurnSegment", (s) => s.endTurnSegment(input)),
			archive: () => call("archive", (s) => s.archive()),
			applyAction: (action) => call("applyAction", (s) => s.applyAction(action)),
			submitUserInput: (input) => call("submitUserInput", (s) => s.submitUserInput(input)),
			listPendingInputs: () => call("listPendingInputs", (s) => s.listPendingInputs()),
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
			getTurnActor: (turn) => call("getTurnActor", (s) => s.getTurnActor(turn)),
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
			rebuildSeedForContainer: (maxRecentSteps) =>
				call("rebuildSeedForContainer", (s) => s.rebuildSeedForContainer(maxRecentSteps)),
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
			settleModelRequest: (input) => call("settleModelRequest", (s) => s.settleModelRequest(input)),
			getModelRequest: (requestId) => call("getModelRequest", (s) => s.getModelRequest(requestId)),
			listModelRequests: (options) =>
				call("listModelRequests", (s) => s.listModelRequests(options)),
			getUsageSummary: () => call("getUsageSummary", (s) => s.getUsageSummary()),
			forkAttempt: (identity) => call("forkAttempt", (s) => s.forkAttempt(identity)),
			claimIdempotency: (input) => call("claimIdempotency", (s) => s.claimIdempotency(input)),
			flushTenantOutbox: () => call("flushTenantOutbox", (s) => s.flushTenantOutbox()),
			expediteTurnEndSync: () => call("expediteTurnEndSync", (s) => s.expediteTurnEndSync()),
			pendingOutboxCount: () => call("pendingOutboxCount", (s) => s.pendingOutboxCount()),
			requestDeletion: (input) => call("requestDeletion", (s) => s.requestDeletion(input)),
			beginPublish: (fork) => call("beginPublish", (s) => s.beginPublish(fork)),
			finishPublish: () => call("finishPublish", (s) => s.finishPublish()),
			abandonFork: () => call("abandonFork", (s) => s.abandonFork()),
			abandonOpen: () => call("abandonOpen", (s) => s.abandonOpen()),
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
			clearPendingInputs: () => call("clearPendingInputs", (s) => s.clearPendingInputs()),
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

/** Builds a `SessionClientService` backed directly by local `SessionStore` instances. */
export const makeSessionClientFromStores = (
	getStore: (sessionId: string) => SessionStore,
): SessionClientService => ({
	forSession: (sessionId) => {
		const s = () => getStore(sessionId)
		return {
			init: ({ pendingFork: _pendingFork, opening: _opening, ...input }) =>
				Effect.sync(() => s().initSession(input)),
			getMeta: () => Effect.sync(() => s().getMeta()),
			getState: () => Effect.sync(() => s().getState()),
			getSnapshot: () => Effect.sync(() => s().getSnapshot()),
			getSettledSpend: () => Effect.sync(() => s().getSettledSpend()),
			slot: () => Effect.sync(() => s().slot()),
			endTurnSegment: (input) => Effect.sync(() => s().endTurnSegment(input)),
			failInterruptedTurn: (fence) =>
				Effect.sync(() => s().failRunningTurn(fence, "abandon_interrupted_turn") !== null),
			archive: () => Effect.sync(() => s().archive()),
			applyAction: (action) => Effect.sync(() => s().applyAction(action)),
			submitUserInput: (input) => Effect.promise(() => s().submitUserInput(input)),
			listPendingInputs: () => Effect.sync(() => s().listPendingInputs()),
			cancelPendingInput: (inputId) => Effect.promise(() => s().cancelPendingInput(inputId)),
			moveAgentVersion: (move) => Effect.sync(() => s().moveAgentVersion(move)),
			agentVersionAt: (seq) => Effect.sync(() => s().agentVersionAt(seq)),
			steerPendingInput: (inputId, turn) => Effect.sync(() => s().steerPendingInput(inputId, turn)),
			listScheduledInputs: () => Effect.sync(() => s().listScheduledInputs()),
			// Without the object's alarm a scheduled message here is held and listed, never sent.
			scheduleUserMessage: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().scheduleUserMessage({
						inputId: input.input_id,
						text: input.text,
						images: input.images,
						eventPayload: {
							type: "user.message",
							content: input.blocks,
							...(input.images.length === 0 ? {} : { images: input.images }),
						},
						scheduledFor: input.scheduled_for_ms,
						repeat: input.repeat,
						maxScheduled: MAX_SCHEDULED_USER_MESSAGES,
						atMs: nowMs,
					}),
				),
			wakeForProcess: ({ turn }) => Effect.sync(() => s().nextProcessWake(turn) === null),
			resultTakenBy: (turn) => Effect.sync(() => s().resultTakenBy(turn)),
			countPendingInputs: () => Effect.sync(() => s().countPendingInputs()),
			recordSubagentSession: (sessionId, turn) =>
				Effect.sync(() => s().recordSubagentSession(sessionId, turn)),
			listSubagentSessions: () => Effect.sync(() => s().listSubagentSessions()),
			importHistory: (input) => Effect.sync(() => s().importHistory(input)),
			drainPendingInputs: (input) => Effect.sync(() => s().drainPendingInputs(input)),
			heartbeatRun: (runId) => Effect.sync(() => s().heartbeatRun(runId)),
			appendEvent: (input) => Effect.promise(() => s().appendEvent(input)),
			listEvents: (options) => Effect.promise(() => s().readEvents(options)),
			archiveTurns: (keepTurns) => Effect.promise(() => s().archiveTurns(keepTurns)),
			getLatestSeq: () => Effect.sync(() => s().getLatestSeq()),
			historyPassages: (input) => Effect.sync(() => s().historyPassages(input)),
			historyScope: () => Effect.succeed(null),
			searchHistory: (input) => Effect.sync(() => s().searchHistory(input)),
			readHistory: (input) => Effect.sync(() => s().readHistory(input)),
			getRun: (turn) => Effect.sync(() => s().getRun(turn)),
			getRunForEvent: (eventId) => Effect.sync(() => s().getRunForEvent(eventId)),
			getTurnActor: (turn) => Effect.sync(() => s().getTurnActor(turn)),
			getFirstTurn: () => Effect.sync(() => s().getFirstTurn()),
			readTurnEvents: (turn, payloadTypes) =>
				Effect.promise(() => s().readTurnEvents(turn, payloadTypes)),
			getRunCommits: (turn) => Effect.sync(() => s().getRunCommits(turn)),
			listRuns: (options) => Effect.sync(() => s().listRuns(options)),
			subscribeEvents: () =>
				Stream.fromEffect(
					Effect.sync((): SessionEventStreamChunk => ({
						_tag: "ready",
						latestSeq: s().getLatestSeq(),
					})),
				),
			recordStep: (input) => Effect.promise(() => s().recordStep(input)),
			rebuildSeedForContainer: (maxRecentSteps) =>
				Effect.sync(() => s().rebuildSeedForContainer(maxRecentSteps)),
			exportForkSnapshot: (atSeq, options) => Effect.promise(() => s().exportFork(atSeq, options)),
			importForkEvents: (events, headCommitId, options) =>
				Effect.promise(() => s().importForkEvents(events, headCommitId, options)),
			receiveTenantBudgetStop: () =>
				Effect.sync(() => s().applyAction({ type: "tenant_budget_stop" })),
			getDetails: () => Effect.sync(() => s().getDetails()),
			patchDetails: (patch) => Effect.sync(() => s().patchDetails(patch)),
			patchSettings: (patch, context) => Effect.sync(() => s().patchSettings(patch, context)),
			selectRuntime: (next) => Effect.sync(() => s().selectRuntime(next)),
			changeMount: (change) => Effect.sync(() => s().changeMount(change)),
			putToolConfirmation: (input) => Effect.sync(() => s().putToolConfirmation(input)),
			getToolConfirmation: (id) => Effect.sync(() => s().getToolConfirmation(id)),
			callToolUrl: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not call tool URLs; use makeSessionObjectController instead.",
					),
				),
			answerToolCallback: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not call tool URLs; use makeSessionObjectController instead.",
					),
				),
			commitToolAnswer: (input) => Effect.promise(() => s().commitToolAnswer(input)),
			resolveToolConfirmation: (input) => Effect.sync(() => s().resolveToolConfirmation(input)),
			listPendingToolConfirmations: (turn) =>
				Effect.sync(() => s().listPendingToolConfirmations(turn)),
			putSessionOutputs: (input) => Effect.sync(() => s().putSessionOutputs(input).record),
			getSessionOutputs: (turn) => Effect.sync(() => s().getSessionOutputs(turn)),
			listSessionOutputs: (options) => Effect.sync(() => s().listSessionOutputs(options)),
			admitModelRequest: (input) => Effect.sync(() => s().admitModelRequest(input)),
			settleModelRequest: (input) => Effect.sync(() => s().settleModelRequest(input)),
			getModelRequest: (requestId) => Effect.sync(() => s().getModelRequest(requestId)),
			listModelRequests: (options) => Effect.sync(() => s().listModelRequests(options)),
			getUsageSummary: () => Effect.sync(() => s().getUsageSummary()),
			forkAttempt: (identity) => Effect.sync(() => s().forkAttempt(identity)),
			claimIdempotency: (input) => Effect.sync(() => s().claimIdempotency(input)),
			flushTenantOutbox: () =>
				Effect.sync(() => ({
					attempted: 0,
					flushed: 0,
					failed: 0,
					stuck: 0,
					remaining: s().countPendingOutbox(),
					maxLagMs: 0,
				})),
			expediteTurnEndSync: () => Effect.void,
			pendingOutboxCount: () => Effect.sync(() => s().countPendingOutbox()),
			requestDeletion: (input) =>
				Effect.sync(() => s().getSnapshot()?.meta.tenantId === input.workspaceId),
			beginDeletion: (input) => Effect.sync(() => s().beginDeletion(input)),
			settleArchiveWebhook: () => Effect.void,
			driveArchiveTeardown: () => Effect.succeed(false),
			beginPublish: (fork) =>
				Effect.sync(
					() => s().getSnapshot() !== null && (fork === undefined || s().completeFork(fork)),
				),
			finishPublish: () => Effect.void,
			abandonFork: () => Effect.succeed(false),
			abandonOpen: () => Effect.succeed(false),
			driveDeletionCleanup: () =>
				Effect.sync(() => {
					const store = s()
					if (store.getDeletionMarker() === null) {
						return store.deletionComplete()
					}
					if (store.blocksErasure()) {
						return false
					}
					store.eraseAll()
					return true
				}),
			erase: () => Effect.sync(() => s().eraseAll()),
			runnerOpenSession: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerSendInitialMessages: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerSendUserMessage: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerSteerQueuedMessage: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerSendSystemMessage: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerChangeContext: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerSendUserInterrupt: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerAnswerToolConfirmation: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerReturnCustomToolResult: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerArchiveSession: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerDeleteSession: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			awaitAdmission: () => Effect.void,
			clearPendingInputs: () =>
				Effect.sync(() => {
					const dropped = s()
						.listPendingInputs()
						.map((row) => row.inputId)
					s().clearPendingInputs()
					return dropped
				}),
			runnerWaitForTurnSettlement: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerBeginModelUsage: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
			runnerSettleModelUsage: () =>
				Effect.die(
					new Error(
						"makeSessionClientFromStores does not embed an in-DO SessionRunner; use makeSessionObjectController instead.",
					),
				),
		}
	},
})
