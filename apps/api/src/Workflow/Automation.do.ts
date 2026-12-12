import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import { makeAutomationStore } from "./AutomationStore.ts"
import type {
	AutomationConfigRecord,
	AutomationDetailsRecord,
	AutomationDraftRecord,
	AutomationStore,
	AutomationVersionRecord,
	InboundBindingRecord,
	McpEventFiringRecord,
} from "./AutomationStore.ts"

const SCHEDULE_TICK_JOB_ID = "automation:schedule-tick"
const SCHEDULE_TICK_JOB_KIND = "automation_schedule_tick"
const POLL_TICK_JOB_ID = "automation:poll-tick"
const POLL_TICK_JOB_KIND = "automation_poll_tick"

export type AutomationObjectShape = {
	readonly upsertConfig: (input: {
		readonly automationId: string
		readonly tenantId: string
		readonly name: string
		readonly status: AutomationConfigRecord["status"]
		readonly graphJson: string
		readonly maxConcurrency?: number
		readonly reuseKey?: string | null
		readonly scheduleCron?: string | null
	}) => Effect.Effect<AutomationConfigRecord>
	readonly getConfig: () => Effect.Effect<AutomationConfigRecord | null>
	readonly armNextSchedule: (nextDueAtMs: number) => Effect.Effect<void>
	readonly armNextPoll: (nextDueAtMs: number, cursorKey: string) => Effect.Effect<void>
	readonly claimScheduledSlot: (input: {
		readonly scheduledForMs: number
		readonly runId: string
	}) => Effect.Effect<{
		readonly claimed: boolean
		readonly slotId: string
		readonly runId: string
	}>
	readonly getPollingCursor: (cursorKey: string) => Effect.Effect<string | null>
	readonly setPollingCursor: (cursorKey: string, cursorValue: string) => Effect.Effect<void>
	readonly admitRun: (input: {
		readonly runId: string
		readonly slotId?: string | null
		readonly allowPaused?: boolean
	}) => Effect.Effect<
		| { readonly admitted: true; readonly activeCount: number }
		| {
				readonly admitted: false
				readonly reason: "paused" | "at_capacity"
				readonly activeCount: number
		  }
	>
	readonly releaseRun: (
		runId: string,
		status: "completed" | "failed" | "cancelled",
	) => Effect.Effect<void>
	readonly bindInbound: (input: {
		readonly bindingId: string
		readonly channel: string
		readonly externalId: string
		readonly configJson: string
	}) => Effect.Effect<InboundBindingRecord>
	readonly listInboundBindings: () => Effect.Effect<ReadonlyArray<InboundBindingRecord>>
	readonly resolveOrBindReusableSession: (
		reuseKey: string,
		candidateSessionId: string,
	) => Effect.Effect<{ readonly sessionId: string; readonly reused: boolean }>
	readonly getDetails: () => Effect.Effect<AutomationDetailsRecord>
	readonly patchDetails: (
		patch: Partial<AutomationDetailsRecord>,
	) => Effect.Effect<AutomationDetailsRecord>
	readonly recordVersion: (
		input: Omit<AutomationVersionRecord, "created_at">,
	) => Effect.Effect<AutomationVersionRecord>
	readonly getVersion: (version: number) => Effect.Effect<AutomationVersionRecord | null>
	readonly listVersions: (limit?: number) => Effect.Effect<ReadonlyArray<AutomationVersionRecord>>
	readonly getDraft: () => Effect.Effect<AutomationDraftRecord | null>
	readonly saveDraft: (
		baseVersion: number,
		definitionJson: string,
	) => Effect.Effect<AutomationDraftRecord>
	readonly discardDraft: () => Effect.Effect<void>
	readonly getStateValues: () => Effect.Effect<Readonly<Record<string, string>>>
	readonly setStateValue: (key: string, valueJson: string) => Effect.Effect<void>
	readonly resetStateValues: () => Effect.Effect<void>
	readonly getSamplePin: () => Effect.Effect<string | null>
	readonly setSamplePin: (sampleJson: string | null) => Effect.Effect<void>
	readonly getDecisionFeedback: (decisionKey: string) => Effect.Effect<string | null>
	readonly setDecisionFeedback: (decisionKey: string, labelsJson: string) => Effect.Effect<void>
	readonly eraseDecisionFeedback: () => Effect.Effect<void>
	readonly getSessionCursor: (cursorKey: string) => Effect.Effect<string | null>
	readonly setSessionCursor: (cursorKey: string, cursorJson: string) => Effect.Effect<void>
	readonly recordMcpEventFiring: (input: {
		readonly firing_id: string
		readonly subscription_id: string
		readonly event_id: string
		readonly run_id: string | null
		readonly payload_json: string
		readonly status: string
	}) => Effect.Effect<McpEventFiringRecord>
	readonly redactMcpEventFiring: (firingId: string) => Effect.Effect<boolean>
	readonly eraseMcpEventFiring: (firingId: string) => Effect.Effect<boolean>
	readonly listMcpEventFirings: (
		subscriptionId?: string,
		limit?: number,
	) => Effect.Effect<ReadonlyArray<McpEventFiringRecord>>
	readonly erase: () => Effect.Effect<void>
}

export class AutomationDO extends Cloudflare.DurableObject<AutomationDO, AutomationObjectShape>()(
	"AutomationDO",
) {}

export const AutomationDOLive = AutomationDO.make(
	Effect.map(Cloudflare.DurableObjectState, (state) => {
		const { storage } = state.raw
		const sql = wrapDurableObjectSql(storage)
		let storeInstance: AutomationStore | undefined
		let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined

		const store = () => (storeInstance ??= makeAutomationStore(sql))
		const alarms = () =>
			(alarmsInstance ??= makeAlarmJobs(sql, {
				setAlarm: (at) => storage.setAlarm(at),
				deleteAlarm: () => storage.deleteAlarm(),
			}))

		const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
			Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
				Effect.promise(async () => {
					store()
					await alarms().runDue(nowMs, {
						[SCHEDULE_TICK_JOB_KIND]: () => undefined,
						[POLL_TICK_JOB_KIND]: () => undefined,
					})
				}),
			)

		return Effect.succeed<AutomationObjectShape & Cloudflare.DurableObjectShape>({
			alarm,
			upsertConfig: (input) => Effect.sync(() => store().upsertConfig(input)),
			getConfig: () => Effect.sync(() => store().getConfig()),
			armNextSchedule: (nextDueAtMs) =>
				Effect.promise(async () => {
					store()
					await alarms().schedule({
						jobId: SCHEDULE_TICK_JOB_ID,
						kind: SCHEDULE_TICK_JOB_KIND,
						dueAt: nextDueAtMs,
						policy: "retry",
					})
				}),
			armNextPoll: (nextDueAtMs, cursorKey) =>
				Effect.promise(async () => {
					store()
					await alarms().schedule({
						jobId: `${POLL_TICK_JOB_ID}:${cursorKey}`,
						kind: POLL_TICK_JOB_KIND,
						dueAt: nextDueAtMs,
						policy: "retry",
						payload: { cursorKey },
					})
				}),
			claimScheduledSlot: (input) => Effect.sync(() => store().claimScheduledSlot(input)),
			getPollingCursor: (cursorKey) => Effect.sync(() => store().getPollingCursor(cursorKey)),
			setPollingCursor: (cursorKey, cursorValue) =>
				Effect.sync(() => store().setPollingCursor(cursorKey, cursorValue)),
			admitRun: (input) => Effect.sync(() => store().admitRun(input)),
			releaseRun: (runId, status) => Effect.sync(() => store().releaseRun(runId, status)),
			bindInbound: (input) => Effect.sync(() => store().bindInbound(input)),
			listInboundBindings: () => Effect.sync(() => store().listInboundBindings()),
			resolveOrBindReusableSession: (reuseKey, candidateSessionId) =>
				Effect.sync(() => store().resolveOrBindReusableSession(reuseKey, () => candidateSessionId)),
			getDetails: () => Effect.sync(() => store().getDetails()),
			patchDetails: (patch) => Effect.sync(() => store().patchDetails(patch)),
			recordVersion: (input) => Effect.sync(() => store().recordVersion(input)),
			getVersion: (version) => Effect.sync(() => store().getVersion(version)),
			listVersions: (limit) => Effect.sync(() => store().listVersions(limit)),
			getDraft: () => Effect.sync(() => store().getDraft()),
			saveDraft: (baseVersion, definitionJson) =>
				Effect.sync(() => store().saveDraft(baseVersion, definitionJson)),
			discardDraft: () => Effect.sync(() => store().discardDraft()),
			getStateValues: () => Effect.sync(() => store().getStateValues()),
			setStateValue: (key, valueJson) => Effect.sync(() => store().setStateValue(key, valueJson)),
			resetStateValues: () => Effect.sync(() => store().resetStateValues()),
			getSamplePin: () => Effect.sync(() => store().getSamplePin()),
			setSamplePin: (sampleJson) => Effect.sync(() => store().setSamplePin(sampleJson)),
			getDecisionFeedback: (decisionKey) =>
				Effect.sync(() => store().getDecisionFeedback(decisionKey)),
			setDecisionFeedback: (decisionKey, labelsJson) =>
				Effect.sync(() => store().setDecisionFeedback(decisionKey, labelsJson)),
			eraseDecisionFeedback: () => Effect.sync(() => store().eraseDecisionFeedback()),
			getSessionCursor: (cursorKey) => Effect.sync(() => store().getSessionCursor(cursorKey)),
			setSessionCursor: (cursorKey, cursorJson) =>
				Effect.sync(() => store().setSessionCursor(cursorKey, cursorJson)),
			recordMcpEventFiring: (input) => Effect.sync(() => store().recordMcpEventFiring(input)),
			redactMcpEventFiring: (firingId) => Effect.sync(() => store().redactMcpEventFiring(firingId)),
			eraseMcpEventFiring: (firingId) => Effect.sync(() => store().eraseMcpEventFiring(firingId)),
			listMcpEventFirings: (subscriptionId, limit) =>
				Effect.sync(() => store().listMcpEventFirings(subscriptionId, limit)),
			erase: () =>
				Effect.promise(async () => {
					store().eraseAll()
					await storage.deleteAlarm()
				}),
		})
	}),
)
