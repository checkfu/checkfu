import {
	createAutomation,
	patchAutomationDetails,
	publishRevision,
	releaseUnsavedClaim,
} from "./PlatformDispatch.ts"
import { reconcileArchive } from "./AutomationArchive.ts"
import * as Option from "effect/Option"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
	ObjectUpdating,
	isObjectUpdating,
	orDieObjectUpdating,
	placedStub,
	placement,
} from "../Placement.ts"
import { readTurnTelemetryReporter, traceRpcEffect } from "../Sqlite/TurnTelemetry.ts"
import { planStateReplacement } from "./AutomationRuntimeStore.ts"
import type { ReplaceStateInput, ReplacedState } from "./AutomationRuntimeStore.ts"
import { AutomationDO } from "./Automation.do.ts"
import type { AutomationObjectShape } from "./Automation.do.ts"
import { AutomationRunDO } from "./AutomationRun.do.ts"
import type { AutomationRunObjectShape } from "./AutomationRun.do.ts"
import type {
	AutomationRunFinish,
	AutomationRunStore,
	AutomationStore,
	RunBudgetAnswer,
	RunBudgetReport,
	RunBudgetStanding,
} from "./AutomationStore.ts"

export type AutomationStub = Omit<AutomationObjectShape, "dispatchPlatform" | "dispatchProduced">
export type AutomationRunStub = AutomationRunObjectShape

/** How a run object still on v0.0.9 ends its run, whether or not the run had already ended. */
interface AutomationRunObjectV009 {
	readonly finishRun: (
		status: AutomationRunFinish["status"],
		outputsJson: string,
		error: string | null,
	) => Effect.Effect<void>
}

/** v0.0.9 takes the state key by key, the call's id after the values: cut before it, a write is made again. */
const replaceStateV009 = (
	stub: Pick<AutomationStub, "getStateValues" | "setStateValue" | "resetStateValues">,
	input: ReplaceStateInput,
): Effect.Effect<ReplacedState> =>
	Effect.gen(function* () {
		const stored = yield* stub.getStateValues()
		const { answer, rows } = planStateReplacement(stored, input)
		if (rows === null) {
			return answer
		}
		if (Object.keys(stored).some((key) => !Object.hasOwn(rows, key))) {
			yield* stub.resetStateValues()
		}
		for (const [key, valueJson] of Object.entries(rows)) {
			yield* stub.setStateValue(key, valueJson)
		}
		return answer
	})

const whenUpdating = <A>(other: Effect.Effect<A>) =>
	Effect.catchDefect((defect) => (isObjectUpdating(defect) ? other : Effect.die(defect)))

export interface AutomationClientService {
	readonly dispatchPlatform?: AutomationObjectShape["dispatchPlatform"]
	readonly forAutomation: (automationId: string) => AutomationStub
	readonly forRun: (runId: string) => AutomationRunStub
}

export class AutomationClient extends Context.Service<AutomationClient, AutomationClientService>()(
	"@checkfu/api/AutomationClient",
) {}

const strictness: Record<RunBudgetStanding, number> = {
	open: 0,
	within: 1,
	budget_unavailable: 2,
	budget_reached: 3,
}

/** Reports spend to a run and to each budget above it, and answers with the strictest of them. */
export const runBudgetStanding = (
	automations: AutomationClientService,
	runId: string,
	report?: RunBudgetReport,
): Effect.Effect<RunBudgetStanding> =>
	Effect.gen(function* () {
		const own: RunBudgetAnswer = yield* automations.forRun(runId).reportBudgetSpend(report)
		if (own.above === undefined) {
			return own.standing
		}
		const above = yield* runBudgetStanding(automations, own.above.run_id, own.above.report)
		return strictness[above] > strictness[own.standing] ? above : own.standing
	})

export const AutomationClientLive = Layer.effect(
	AutomationClient,
	Effect.gen(function* () {
		const automationNamespace = yield* AutomationDO
		const runNamespace = yield* AutomationRunDO
		const where = yield* Effect.orDie(placement)
		const runtime = yield* Cloudflare.Worker
		const telemetry = yield* readTurnTelemetryReporter
		const automationStubs = placedStub(automationNamespace, where)
		const runStubs = placedStub(runNamespace, where)
		const run = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A> =>
			orDieObjectUpdating(Effect.provideService(effect, RuntimeContext, runtime))

		const forAutomation = (automationId: string): AutomationStub => {
			const call = <A, E>(
				method: keyof AutomationStub & string,
				fn: (stub: ReturnType<typeof automationStubs>) => Effect.Effect<A, E, RuntimeContext>,
			): Effect.Effect<A> =>
				traceRpcEffect(
					telemetry,
					"ApiWorker",
					"AutomationDO",
					method,
					Effect.suspend(() => run(fn(automationStubs(automationId)))),
				)
			return {
				changeDraft: (input) => call("changeDraft", (s) => s.changeDraft(input)),
				create: (input) => call("create", (s) => s.create(input)),
				publishRevision: (input) => call("publishRevision", (s) => s.publishRevision(input)),
				releaseUnsavedClaim: (input) =>
					call("releaseUnsavedClaim", (s) => s.releaseUnsavedClaim(input)),
				archive: (input) => call("archive", (s) => s.archive(input)),
				upsertConfig: (input) => call("upsertConfig", (s) => s.upsertConfig(input)),
				setPauseReason: (...args) => call("setPauseReason", (s) => s.setPauseReason(...args)),
				getConfig: () => call("getConfig", (s) => s.getConfig()),
				getRecord: (cursorKeys) => call("getRecord", (s) => s.getRecord(cursorKeys)),
				armMcpEventRecovery: (input) =>
					call("armMcpEventRecovery", (s) => s.armMcpEventRecovery(input)),
				getPollingCursor: (cursorKey) =>
					call("getPollingCursor", (s) => s.getPollingCursor(cursorKey)),
				setPollingCursor: (cursorKey, cursorValue) =>
					call("setPollingCursor", (s) => s.setPollingCursor(cursorKey, cursorValue)),
				admitRun: (input) => call("admitRun", (s) => s.admitRun(input)),
				forgetRunInput: (runId) => call("forgetRunInput", (s) => s.forgetRunInput(runId)),
				runOfSlot: (slotId) =>
					call("runOfSlot", (s) => s.runOfSlot(slotId)).pipe(whenUpdating(Effect.succeed(null))),
				releaseRun: (runId, status) => call("releaseRun", (s) => s.releaseRun(runId, status)),
				countRun: (runId, settlement) => call("countRun", (s) => s.countRun(runId, settlement)),
				pauseAfterRun: (runId, reason) =>
					call("pauseAfterRun", (s) => s.pauseAfterRun(runId, reason)),
				// An object still on the release before this one keeps no outcome; its next run gives it one.
				recordRunEnd: (runId, outcome) =>
					call("recordRunEnd", (s) => s.recordRunEnd(runId, outcome)).pipe(
						whenUpdating(Effect.void),
					),
				getDetails: () => call("getDetails", (s) => s.getDetails()),
				patchDetails: (patch) => call("patchDetails", (s) => s.patchDetails(patch)),
				recordVersion: (input) => call("recordVersion", (s) => s.recordVersion(input)),
				getVersion: (version) => call("getVersion", (s) => s.getVersion(version)),
				listVersions: (limit) => call("listVersions", (s) => s.listVersions(limit)),
				getDraft: () => call("getDraft", (s) => s.getDraft()),
				getStateValues: () => call("getStateValues", (s) => s.getStateValues()),
				setStateValue: (key, valueJson) =>
					call("setStateValue", (s) => s.setStateValue(key, valueJson)),
				resetStateValues: () => call("resetStateValues", (s) => s.resetStateValues()),
				replaceState: (input) =>
					call("replaceState", (s) => s.replaceState(input)).pipe(
						whenUpdating(
							replaceStateV009(
								{
									getStateValues: () => call("getStateValues", (s) => s.getStateValues()),
									setStateValue: (key, valueJson) =>
										call("setStateValue", (s) => s.setStateValue(key, valueJson)),
									resetStateValues: () => call("resetStateValues", (s) => s.resetStateValues()),
								},
								input,
							),
						),
					),
				getSamplePin: () => call("getSamplePin", (s) => s.getSamplePin()),
				setSamplePin: (sampleJson) => call("setSamplePin", (s) => s.setSamplePin(sampleJson)),
				getDecisionFeedback: (decisionKey) =>
					call("getDecisionFeedback", (s) => s.getDecisionFeedback(decisionKey)),
				setDecisionFeedback: (decisionKey, labelsJson) =>
					call("setDecisionFeedback", (s) => s.setDecisionFeedback(decisionKey, labelsJson)),
				// An object still on v0.0.9 keeps no answers: they are used, and asked again the next time.
				recordDecisionAnswers: (decisionKey, question, answers) =>
					call("recordDecisionAnswers", (s) =>
						s.recordDecisionAnswers(decisionKey, question, answers),
					).pipe(whenUpdating(Effect.void)),
				eraseDecisionFeedback: () =>
					call("eraseDecisionFeedback", (s) => s.eraseDecisionFeedback()),
				getSessionCursor: (cursorKey) =>
					call("getSessionCursor", (s) => s.getSessionCursor(cursorKey)),
				commitSessionCursor: (key, expected, next) =>
					call("commitSessionCursor", (s) => s.commitSessionCursor(key, expected, next)),
				setSessionCursor: (cursorKey, cursorJson) =>
					call("setSessionCursor", (s) => s.setSessionCursor(cursorKey, cursorJson)),
				recordMcpEventFiring: (input) =>
					call("recordMcpEventFiring", (s) => s.recordMcpEventFiring(input)),
				getMcpEventFiring: (firingId) =>
					call("getMcpEventFiring", (s) => s.getMcpEventFiring(firingId)).pipe(
						whenUpdating(
							call("listMcpEventFirings", (s) => s.listMcpEventFirings(undefined, 500)).pipe(
								Effect.map((firings) => firings.find((f) => f.firing_id === firingId) ?? null),
							),
						),
					),
				redactMcpEventFiring: (firingId) =>
					call("redactMcpEventFiring", (s) => s.redactMcpEventFiring(firingId)),
				eraseMcpEventFiring: (firingId) =>
					call("eraseMcpEventFiring", (s) => s.eraseMcpEventFiring(firingId)),
				listMcpEventFirings: (subscriptionId, limit) =>
					call("listMcpEventFirings", (s) => s.listMcpEventFirings(subscriptionId, limit)),
				erase: () => call("erase", (s) => s.erase()),
			}
		}

		const forRun = (runId: string): AutomationRunStub => {
			const call = <A, E>(
				method: (keyof AutomationRunStub | keyof AutomationRunObjectV009) & string,
				fn: (stub: ReturnType<typeof runStubs>) => Effect.Effect<A, E, RuntimeContext>,
			): Effect.Effect<A> =>
				traceRpcEffect(
					telemetry,
					"ApiWorker",
					"AutomationRunDO",
					method,
					Effect.suspend(() => run(fn(runStubs(runId)))),
				)
			const endRunV009 = (finish: AutomationRunFinish) =>
				Effect.gen(function* () {
					const meta = yield* call("getRun", (s) => s.getRun())
					if (meta === null || meta.finishedAt !== null) {
						return false
					}
					yield* call("finishRun", (s) => {
						const object: typeof s & Partial<AutomationRunObjectV009> = s
						return object.finishRun === undefined
							? Effect.die(new ObjectUpdating({ method: "finishRun" }))
							: object.finishRun(finish.status, finish.outputsJson, finish.error)
					})
					// The run has ended whatever becomes of its position, and its settlement must go out.
					yield* call("patchDetails", (s) =>
						s.patchDetails({ position_json: finish.positionJson }),
					).pipe(
						Effect.catchDefect((defect) =>
							Effect.logWarning("Ended automation run keeps its old position", runId, defect),
						),
					)
					return true
				})
			return {
				initRun: (input) => call("initRun", (s) => s.initRun(input)),
				getRun: () => call("getRun", (s) => s.getRun()),
				getRecord: () =>
					call("getRecord", (s) => s.getRecord()).pipe(
						whenUpdating(
							Effect.all({
								meta: call("getRun", (s) => s.getRun()),
								details: call("getDetails", (s) => s.getDetails()),
							}),
						),
					),
				keepRunAlive: () => call("keepRunAlive", (s) => s.keepRunAlive()),
				armDrive: (delayMs) => call("armDrive", (s) => s.armDrive(delayMs)),
				recordStep: (input) => call("recordStep", (s) => s.recordStep(input)),
				getWait: (waitId) => call("getWait", (s) => s.getWait(waitId)),
				openWait: (input) => call("openWait", (s) => s.openWait(input)),
				announced: (waitId) =>
					call("announced", (s) => s.announced(waitId)).pipe(whenUpdating(Effect.void)),
				resolveWait: (waitId, signalPayloadJson) =>
					call("resolveWait", (s) => s.resolveWait(waitId, signalPayloadJson)),
				openForkBranch: (branchId, forkNodeId) =>
					call("openForkBranch", (s) => s.openForkBranch(branchId, forkNodeId)),
				settleForkBranch: (branchId, status, outputJson) =>
					call("settleForkBranch", (s) => s.settleForkBranch(branchId, status, outputJson)),
				listForkBranches: (forkNodeId) =>
					call("listForkBranches", (s) => s.listForkBranches(forkNodeId)),
				putBatchItem: (node, visit, item) =>
					call("putBatchItem", (s) => s.putBatchItem(node, visit, item)),
				listBatchItems: (input) => call("listBatchItems", (s) => s.listBatchItems(input)),
				countBatchItems: (node, visit) =>
					call("countBatchItems", (s) => s.countBatchItems(node, visit)),
				latestBatchVisit: (node) => call("latestBatchVisit", (s) => s.latestBatchVisit(node)),
				claimDispatch: (marker) => call("claimDispatch", (s) => s.claimDispatch(marker)),
				isDispatchClaimed: (marker) =>
					call("isDispatchClaimed", (s) => s.isDispatchClaimed(marker)),
				recordModelUsage: (usage, priced) =>
					call("recordModelUsage", (s) => s.recordModelUsage(usage, priced)),
				getModelSpend: () => call("getModelSpend", (s) => s.getModelSpend()),
				reportBudgetSpend: (report) =>
					call("reportBudgetSpend", (s) => s.reportBudgetSpend(report)),
				// An object still on v0.0.9 knows no run budgets, and the run must stay readable.
				getBudgetUse: () =>
					call("getBudgetUse", (s) => s.getBudgetUse()).pipe(whenUpdating(Effect.succeed(null))),
				endRun: (finish) => {
					const end = call("endRun", (s) => s.endRun(finish))
					// An object that refuses both has become new between the two calls.
					return end.pipe(whenUpdating(endRunV009(finish).pipe(whenUpdating(end))))
				},
				settled: () => call("settled", (s) => s.settled()),
				getDetails: () => call("getDetails", (s) => s.getDetails()),
				patchDetails: (patch) => call("patchDetails", (s) => s.patchDetails(patch)),
				eraseContents: () => call("eraseContents", (s) => s.eraseContents()),
				eraseWithBranches: () => call("eraseWithBranches", (s) => s.eraseWithBranches()),
			}
		}

		return {
			forAutomation,
			forRun,
			dispatchPlatform: (page) =>
				Effect.suspend(() => {
					const dispatcher = automationStubs("platform:" + page.event.workspaceId)
					const { eventType, originTurn, originRunId } = page.event
					// An object on older code ignores these fields and could loop. It lacks this method, so
					// it refuses the event. It has always had a Session's own events, and keeps them.
					return (originTurn === undefined && originRunId === undefined) ||
						eventType === "session.status_idled" ||
						eventType === "session.status_terminated"
						? run(dispatcher.dispatchPlatform(page))
						: run(dispatcher.dispatchProduced(page))
				}),
		} satisfies AutomationClientService
	}),
)

export const makeAutomationClientFromStores = (
	getAutomationStore: (automationId: string) => AutomationStore,
	getRunStore: (runId: string) => AutomationRunStore,
	runSync: <A>(fn: () => A) => Effect.Effect<A> = Effect.sync,
	tenants?: TenantClientService,
): AutomationClientService => ({
	forAutomation: (automationId) => {
		const s = () => getAutomationStore(automationId)
		const tenantClient = tenants
			? Effect.succeed(tenants)
			: Effect.map(Effect.serviceOption(TenantClient), Option.getOrUndefined)
		return {
			changeDraft: (input) => runSync(() => s().changeDraft(input)),
			create: (input) =>
				Effect.flatMap(tenantClient, (client) =>
					Effect.flatMap(runSync(s), (store) => createAutomation(store, client, input)),
				),
			publishRevision: (input) =>
				Effect.flatMap(tenantClient, (client) =>
					Effect.flatMap(runSync(s), (store) => publishRevision(store, client, input)),
				),
			releaseUnsavedClaim: (input) =>
				Effect.flatMap(tenantClient, (client) =>
					Effect.flatMap(runSync(s), (store) => releaseUnsavedClaim(store, client, input)),
				),
			archive: (input) =>
				s().serializeRevision(
					Effect.gen(function* () {
						const result = yield* runSync(() => s().archive(input))
						if (result.kind === "archived") {
							const client = yield* tenantClient
							if (client !== undefined) {
								yield* reconcileArchive(s(), client)
							}
						}
						return result
					}),
				),
			upsertConfig: (input) => runSync(() => s().upsertConfig(input)),
			setPauseReason: (...args) => runSync(() => s().setPauseReason(...args)),
			getConfig: () => runSync(() => s().getConfig()),
			getRecord: (cursorKeys) => runSync(() => s().getRecord(cursorKeys)),
			armMcpEventRecovery: () => Effect.void,
			getPollingCursor: (cursorKey) => runSync(() => s().getPollingCursor(cursorKey)),
			setPollingCursor: (cursorKey, cursorValue) =>
				runSync(() => s().setPollingCursor(cursorKey, cursorValue)),
			admitRun: (input) => runSync(() => s().admitRun(input)),
			forgetRunInput: (runId) => Effect.promise(() => s().forgetRunInput(runId)),
			runOfSlot: (slotId) => runSync(() => s().runOfSlot(slotId)),
			releaseRun: (runId, status) => runSync(() => s().releaseRun(runId, status)),
			countRun: (runId, settlement) => runSync(() => s().countRun(runId, settlement)),
			pauseAfterRun: (runId, reason) => runSync(() => s().pauseAfterRun(runId, reason)),
			recordRunEnd: (runId, outcome) => runSync(() => s().recordRunEnd(runId, outcome)),
			getDetails: () => runSync(() => s().getDetails()),
			patchDetails: (patch) =>
				Effect.flatMap(tenantClient, (client) =>
					Effect.flatMap(runSync(s), (store) => patchAutomationDetails(store, client, patch)),
				),
			recordVersion: (input) => runSync(() => s().recordVersion(input)),
			getVersion: (version) => runSync(() => s().getVersion(version)),
			listVersions: (limit) => runSync(() => s().listVersions(limit)),
			getDraft: () => runSync(() => s().getDraft()),
			getStateValues: () => runSync(() => s().getStateValues()),
			setStateValue: (key, valueJson) => runSync(() => s().setStateValue(key, valueJson)),
			resetStateValues: () => runSync(() => s().resetStateValues()),
			replaceState: (input) => runSync(() => s().replaceState(input)),
			getSamplePin: () => runSync(() => s().getSamplePin()),
			setSamplePin: (sampleJson) => runSync(() => s().setSamplePin(sampleJson)),
			getDecisionFeedback: (decisionKey) => runSync(() => s().getDecisionFeedback(decisionKey)),
			setDecisionFeedback: (decisionKey, labelsJson) =>
				runSync(() => s().setDecisionFeedback(decisionKey, labelsJson)),
			recordDecisionAnswers: (decisionKey, question, answers) =>
				runSync(() => s().recordDecisionAnswers(decisionKey, question, answers)),
			eraseDecisionFeedback: () => runSync(() => s().eraseDecisionFeedback()),
			getSessionCursor: (cursorKey) => runSync(() => s().getSessionCursor(cursorKey)),
			commitSessionCursor: (key, expected, next) =>
				runSync(() => s().commitSessionCursor(key, expected, next)),
			setSessionCursor: (cursorKey, cursorJson) =>
				runSync(() => s().setSessionCursor(cursorKey, cursorJson)),
			recordMcpEventFiring: (input) => runSync(() => s().recordMcpEventFiring(input)),
			getMcpEventFiring: (firingId) => runSync(() => s().getMcpEventFiring(firingId)),
			redactMcpEventFiring: (firingId) => runSync(() => s().redactMcpEventFiring(firingId)),
			eraseMcpEventFiring: (firingId) => runSync(() => s().eraseMcpEventFiring(firingId)),
			listMcpEventFirings: (subscriptionId, limit) =>
				runSync(() => s().listMcpEventFirings(subscriptionId, limit)),
			erase: () => runSync(() => s().eraseAll()),
		}
	},
	forRun: (runId) => {
		const s = () => getRunStore(runId)
		return {
			initRun: (input) => runSync(() => s().initRun(input)),
			getRun: () => runSync(() => s().getRun()),
			getRecord: () => runSync(() => ({ meta: s().getRun(), details: s().getDetails() })),
			keepRunAlive: () => Effect.void,
			armDrive: () => Effect.succeed(false),
			recordStep: (input) => runSync(() => s().recordStep(input)),
			getWait: (waitId) => runSync(() => s().getWait(waitId)),
			openWait: (input) => runSync(() => s().openWait(input)),
			announced: () => Effect.void,
			resolveWait: (waitId, signalPayloadJson) =>
				runSync(() => s().resolveWait(waitId, signalPayloadJson, false)),
			openForkBranch: (branchId, forkNodeId) =>
				runSync(() => s().openForkBranch(branchId, forkNodeId)),
			settleForkBranch: (branchId, status, outputJson) =>
				runSync(() => s().settleForkBranch(branchId, status, outputJson)),
			listForkBranches: (forkNodeId) => runSync(() => s().listForkBranches(forkNodeId)),
			putBatchItem: (node, visit, item) => runSync(() => s().putBatchItem(node, visit, item)),
			listBatchItems: (input) => runSync(() => s().listBatchItems(input)),
			countBatchItems: (node, visit) => runSync(() => s().countBatchItems(node, visit)),
			latestBatchVisit: (node) => runSync(() => s().latestBatchVisit(node)),
			claimDispatch: (marker) => runSync(() => s().claimDispatch(marker)),
			isDispatchClaimed: (marker) => runSync(() => s().isDispatchClaimed(marker)),
			recordModelUsage: (usage, priced) => runSync(() => s().recordModelRequest(usage, priced)),
			getModelSpend: () => runSync(() => s().getModelSpend()),
			reportBudgetSpend: (report) => runSync(() => s().reportBudgetSpend(report)),
			getBudgetUse: () => runSync(() => s().getBudgetUse()),
			endRun: (finish) => runSync(() => s().finishRun(finish)),
			settled: () => Effect.void,
			getDetails: () => runSync(() => s().getDetails()),
			patchDetails: (patch) => runSync(() => s().patchDetails(patch)),
			eraseContents: () => runSync(() => s().eraseContents()),
			eraseWithBranches: () => runSync(() => s().eraseAll()),
		}
	},
})
