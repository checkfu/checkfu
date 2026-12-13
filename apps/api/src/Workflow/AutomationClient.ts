import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { placedStub, placement } from "../Placement.ts"
import { AutomationDO } from "./Automation.do.ts"
import type { AutomationObjectShape } from "./Automation.do.ts"
import { AutomationRunDO } from "./AutomationRun.do.ts"
import type { AutomationRunObjectShape } from "./AutomationRun.do.ts"
import type { AutomationRunStore, AutomationStore } from "./AutomationStore.ts"

export type AutomationStub = AutomationObjectShape
export type AutomationRunStub = AutomationRunObjectShape

export interface AutomationClientService {
	readonly forAutomation: (automationId: string) => AutomationStub
	readonly forRun: (runId: string) => AutomationRunStub
}

export class AutomationClient extends Context.Service<AutomationClient, AutomationClientService>()(
	"@checkfu/api/AutomationClient",
) {}

export const AutomationClientLive = Layer.effect(
	AutomationClient,
	Effect.gen(function* () {
		const automationNamespace = yield* AutomationDO
		const runNamespace = yield* AutomationRunDO
		const where = yield* Effect.orDie(placement)
		const runtime = yield* Cloudflare.Worker
		const automationStubs = placedStub(automationNamespace, where)
		const runStubs = placedStub(runNamespace, where)
		const run = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A> =>
			effect.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)

		const forAutomation = (automationId: string): AutomationStub => {
			const call = <A, E>(
				fn: (stub: ReturnType<typeof automationStubs>) => Effect.Effect<A, E, RuntimeContext>,
			): Effect.Effect<A> => Effect.suspend(() => run(fn(automationStubs(automationId))))
			return {
				upsertConfig: (input) => call((s) => s.upsertConfig(input)),
				getConfig: () => call((s) => s.getConfig()),
				armNextSchedule: (nextDueAtMs) => call((s) => s.armNextSchedule(nextDueAtMs)),
				armMcpEventRecovery: (input) => call((s) => s.armMcpEventRecovery(input)),
				armPolling: (dueAtMs) => call((s) => s.armPolling(dueAtMs)),
				claimScheduledSlot: (input) => call((s) => s.claimScheduledSlot(input)),
				getPollingCursor: (cursorKey) => call((s) => s.getPollingCursor(cursorKey)),
				setPollingCursor: (cursorKey, cursorValue) =>
					call((s) => s.setPollingCursor(cursorKey, cursorValue)),
				admitRun: (input) => call((s) => s.admitRun(input)),
				releaseRun: (runId, status) => call((s) => s.releaseRun(runId, status)),
				resolveOrBindReusableSession: (reuseKey, candidateSessionId) =>
					call((s) => s.resolveOrBindReusableSession(reuseKey, candidateSessionId)),
				getDetails: () => call((s) => s.getDetails()),
				patchDetails: (patch) => call((s) => s.patchDetails(patch)),
				recordVersion: (input) => call((s) => s.recordVersion(input)),
				getVersion: (version) => call((s) => s.getVersion(version)),
				listVersions: (limit) => call((s) => s.listVersions(limit)),
				getDraft: () => call((s) => s.getDraft()),
				saveDraft: (baseVersion, definitionJson) =>
					call((s) => s.saveDraft(baseVersion, definitionJson)),
				discardDraft: () => call((s) => s.discardDraft()),
				getStateValues: () => call((s) => s.getStateValues()),
				setStateValue: (key, valueJson) => call((s) => s.setStateValue(key, valueJson)),
				resetStateValues: () => call((s) => s.resetStateValues()),
				getSamplePin: () => call((s) => s.getSamplePin()),
				setSamplePin: (sampleJson) => call((s) => s.setSamplePin(sampleJson)),
				getDecisionFeedback: (decisionKey) => call((s) => s.getDecisionFeedback(decisionKey)),
				setDecisionFeedback: (decisionKey, labelsJson) =>
					call((s) => s.setDecisionFeedback(decisionKey, labelsJson)),
				eraseDecisionFeedback: () => call((s) => s.eraseDecisionFeedback()),
				getSessionCursor: (cursorKey) => call((s) => s.getSessionCursor(cursorKey)),
				setSessionCursor: (cursorKey, cursorJson) =>
					call((s) => s.setSessionCursor(cursorKey, cursorJson)),
				recordMcpEventFiring: (input) => call((s) => s.recordMcpEventFiring(input)),
				redactMcpEventFiring: (firingId) => call((s) => s.redactMcpEventFiring(firingId)),
				eraseMcpEventFiring: (firingId) => call((s) => s.eraseMcpEventFiring(firingId)),
				listMcpEventFirings: (subscriptionId, limit) =>
					call((s) => s.listMcpEventFirings(subscriptionId, limit)),
				erase: () => call((s) => s.erase()),
			}
		}

		const forRun = (runId: string): AutomationRunStub => {
			const call = <A, E>(
				fn: (stub: ReturnType<typeof runStubs>) => Effect.Effect<A, E, RuntimeContext>,
			): Effect.Effect<A> => Effect.suspend(() => run(fn(runStubs(runId))))
			return {
				initRun: (input) => call((s) => s.initRun(input)),
				getRun: () => call((s) => s.getRun()),
				keepRunAlive: () => call((s) => s.keepRunAlive()),
				recordStep: (input) => call((s) => s.recordStep(input)),
				listSteps: (limit) => call((s) => s.listSteps(limit)),
				getWait: (waitId) => call((s) => s.getWait(waitId)),
				openWait: (input) => call((s) => s.openWait(input)),
				resolveWait: (waitId, signalPayloadJson) =>
					call((s) => s.resolveWait(waitId, signalPayloadJson)),
				openForkBranch: (branchId, forkNodeId) =>
					call((s) => s.openForkBranch(branchId, forkNodeId)),
				settleForkBranch: (branchId, status, outputJson) =>
					call((s) => s.settleForkBranch(branchId, status, outputJson)),
				listForkBranches: (forkNodeId) => call((s) => s.listForkBranches(forkNodeId)),
				claimDispatch: (marker) => call((s) => s.claimDispatch(marker)),
				isDispatchClaimed: (marker) => call((s) => s.isDispatchClaimed(marker)),
				finishRun: (status, outputsJson, error) =>
					call((s) => s.finishRun(status, outputsJson, error)),
				getDetails: () => call((s) => s.getDetails()),
				patchDetails: (patch) => call((s) => s.patchDetails(patch)),
				erase: () => call((s) => s.erase()),
			}
		}

		return { forAutomation, forRun } satisfies AutomationClientService
	}),
)

export const makeAutomationClientFromStores = (
	getAutomationStore: (automationId: string) => AutomationStore,
	getRunStore: (runId: string) => AutomationRunStore,
	runSync: <A>(fn: () => A) => Effect.Effect<A> = Effect.sync,
): AutomationClientService => ({
	forAutomation: (automationId) => {
		const s = () => getAutomationStore(automationId)
		return {
			upsertConfig: (input) => runSync(() => s().upsertConfig(input)),
			getConfig: () => runSync(() => s().getConfig()),
			armNextSchedule: () => Effect.void,
			armMcpEventRecovery: () => Effect.void,
			armPolling: () => Effect.void,
			claimScheduledSlot: (input) => runSync(() => s().claimScheduledSlot(input)),
			getPollingCursor: (cursorKey) => runSync(() => s().getPollingCursor(cursorKey)),
			setPollingCursor: (cursorKey, cursorValue) =>
				runSync(() => s().setPollingCursor(cursorKey, cursorValue)),
			admitRun: (input) => runSync(() => s().admitRun(input)),
			releaseRun: (runId, status) => runSync(() => s().releaseRun(runId, status)),
			resolveOrBindReusableSession: (reuseKey, candidateSessionId) =>
				runSync(() => s().resolveOrBindReusableSession(reuseKey, () => candidateSessionId)),
			getDetails: () => runSync(() => s().getDetails()),
			patchDetails: (patch) => runSync(() => s().patchDetails(patch)),
			recordVersion: (input) => runSync(() => s().recordVersion(input)),
			getVersion: (version) => runSync(() => s().getVersion(version)),
			listVersions: (limit) => runSync(() => s().listVersions(limit)),
			getDraft: () => runSync(() => s().getDraft()),
			saveDraft: (baseVersion, definitionJson) =>
				runSync(() => s().saveDraft(baseVersion, definitionJson)),
			discardDraft: () => runSync(() => s().discardDraft()),
			getStateValues: () => runSync(() => s().getStateValues()),
			setStateValue: (key, valueJson) => runSync(() => s().setStateValue(key, valueJson)),
			resetStateValues: () => runSync(() => s().resetStateValues()),
			getSamplePin: () => runSync(() => s().getSamplePin()),
			setSamplePin: (sampleJson) => runSync(() => s().setSamplePin(sampleJson)),
			getDecisionFeedback: (decisionKey) => runSync(() => s().getDecisionFeedback(decisionKey)),
			setDecisionFeedback: (decisionKey, labelsJson) =>
				runSync(() => s().setDecisionFeedback(decisionKey, labelsJson)),
			eraseDecisionFeedback: () => runSync(() => s().eraseDecisionFeedback()),
			getSessionCursor: (cursorKey) => runSync(() => s().getSessionCursor(cursorKey)),
			setSessionCursor: (cursorKey, cursorJson) =>
				runSync(() => s().setSessionCursor(cursorKey, cursorJson)),
			recordMcpEventFiring: (input) => runSync(() => s().recordMcpEventFiring(input)),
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
			keepRunAlive: () => Effect.void,
			recordStep: (input) => runSync(() => s().recordStep(input)),
			listSteps: (limit) => runSync(() => s().listSteps(limit)),
			getWait: (waitId) => runSync(() => s().getWait(waitId)),
			openWait: (input) => runSync(() => s().openWait(input)),
			resolveWait: (waitId, signalPayloadJson) =>
				runSync(() => s().resolveWait(waitId, signalPayloadJson, false)),
			openForkBranch: (branchId, forkNodeId) =>
				runSync(() => s().openForkBranch(branchId, forkNodeId)),
			settleForkBranch: (branchId, status, outputJson) =>
				runSync(() => s().settleForkBranch(branchId, status, outputJson)),
			listForkBranches: (forkNodeId) => runSync(() => s().listForkBranches(forkNodeId)),
			claimDispatch: (marker) => runSync(() => s().claimDispatch(marker)),
			isDispatchClaimed: (marker) => runSync(() => s().isDispatchClaimed(marker)),
			finishRun: (status, outputsJson, error) =>
				runSync(() => s().finishRun(status, outputsJson, error)),
			getDetails: () => runSync(() => s().getDetails()),
			patchDetails: (patch) => runSync(() => s().patchDetails(patch)),
			erase: () => runSync(() => s().eraseAll()),
		}
	},
})
