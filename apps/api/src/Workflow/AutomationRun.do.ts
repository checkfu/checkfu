import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { RECOVERY_TICK_INTERVAL_MS } from "../Session/SessionState.ts"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import { makeAutomationRunStore } from "./AutomationStore.ts"
import type {
	AutomationRunDetailsRecord,
	AutomationRunMeta,
	AutomationRunStore,
	RunStepRecord,
	RunWaitRecord,
} from "./AutomationStore.ts"

const RUN_RECOVERY_JOB_ID = "automation-run:recovery"
const RUN_RECOVERY_JOB_KIND = "automation_run_recovery"
const WAIT_TIMEOUT_JOB_KIND = "automation_run_wait_timeout"

const WaitTimeoutPayloadSchema = Schema.Struct({
	waitId: Schema.optionalKey(Schema.String),
})
const decodeWaitTimeoutPayload = Schema.decodeUnknownSync(
	Schema.fromJsonString(WaitTimeoutPayloadSchema),
)

export type AutomationRunObjectShape = {
	readonly initRun: (input: {
		readonly runId: string
		readonly automationId: string
		readonly tenantId: string
		readonly triggerJson: string
		readonly graphJson: string
	}) => Effect.Effect<AutomationRunMeta>
	readonly getRun: () => Effect.Effect<AutomationRunMeta | null>
	/** Called by the executor while it works on the run, more often than the recovery interval. */
	readonly keepRunAlive: () => Effect.Effect<void>
	readonly recordStep: (input: {
		readonly nodeId: string
		readonly status: "running" | "completed" | "failed"
		readonly inputJson: string
		readonly outputJson?: string | null
		readonly error?: string | null
		readonly stepSchemaVersion?: number
	}) => Effect.Effect<RunStepRecord>
	readonly listSteps: (limit?: number) => Effect.Effect<ReadonlyArray<RunStepRecord>>
	readonly openWait: (input: {
		readonly waitId: string
		readonly nodeId: string
		readonly kind: string
		readonly deadlineAt?: number | null
	}) => Effect.Effect<RunWaitRecord>
	readonly resolveWait: (waitId: string, signalPayloadJson: string) => Effect.Effect<boolean>
	readonly openForkBranch: (branchId: string, forkNodeId: string) => Effect.Effect<void>
	readonly settleForkBranch: (
		branchId: string,
		status: "completed" | "failed",
		outputJson: string,
	) => Effect.Effect<{ readonly allSettled: boolean }>
	readonly finishRun: (
		status: "completed" | "failed" | "cancelled",
		outputsJson: string,
		error?: string | null,
	) => Effect.Effect<void>
	readonly getDetails: () => Effect.Effect<AutomationRunDetailsRecord>
	readonly patchDetails: (
		patch: Partial<AutomationRunDetailsRecord>,
	) => Effect.Effect<AutomationRunDetailsRecord>
	readonly erase: () => Effect.Effect<void>
}

export class AutomationRunDO extends Cloudflare.DurableObject<
	AutomationRunDO,
	AutomationRunObjectShape
>()("AutomationRunDO") {}

export const AutomationRunDOLive = AutomationRunDO.make(
	Effect.map(Cloudflare.DurableObjectState, (state) => {
		const { storage } = state.raw
		const sql = wrapDurableObjectSql(storage)
		let storeInstance: AutomationRunStore | undefined
		let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined

		const store = () => (storeInstance ??= makeAutomationRunStore(sql))
		const alarms = () =>
			(alarmsInstance ??= makeAlarmJobs(sql, {
				setAlarm: (at) => storage.setAlarm(at),
				deleteAlarm: () => storage.deleteAlarm(),
			}))

		const syncRecoveryAlarm = async (nowMs: number) => {
			const meta = store().getRun()
			if (meta !== null && meta.status === "running") {
				await alarms().schedule({
					jobId: RUN_RECOVERY_JOB_ID,
					kind: RUN_RECOVERY_JOB_KIND,
					dueAt: nowMs + RECOVERY_TICK_INTERVAL_MS,
					policy: "retry",
				})
			} else {
				await alarms().cancel(RUN_RECOVERY_JOB_ID)
			}
		}

		const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
			Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const currentAlarms = alarms()
					await currentAlarms.runDue(nowMs, {
						[RUN_RECOVERY_JOB_KIND]: async () => {
							const outcome = currentStore.recordRecoveryStrike(nowMs)
							if (!outcome.exhausted) {
								await syncRecoveryAlarm(nowMs)
							}
						},
						[WAIT_TIMEOUT_JOB_KIND]: async (job) => {
							const payload = decodeWaitTimeoutPayload(job.payloadJson)
							if (payload.waitId !== undefined) {
								currentStore.resolveWait(payload.waitId, JSON.stringify({ timed_out: true }), true)
								await syncRecoveryAlarm(nowMs)
							}
						},
					})
				}),
			)

		return Effect.succeed<AutomationRunObjectShape & Cloudflare.DurableObjectShape>({
			alarm,
			initRun: (input) =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const meta = store().initRun(input)
						await syncRecoveryAlarm(nowMs)
						return meta
					}),
				),
			getRun: () => Effect.sync(() => store().getRun()),
			keepRunAlive: () =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(() => syncRecoveryAlarm(nowMs)),
				),
			recordStep: (input) => Effect.sync(() => store().recordStep(input)),
			listSteps: (limit) => Effect.sync(() => store().listSteps(limit)),
			openWait: (input) =>
				Effect.promise(async () => {
					const wait = store().openWait(input)
					await alarms().cancel(RUN_RECOVERY_JOB_ID)
					if (input.deadlineAt !== undefined && input.deadlineAt !== null) {
						await alarms().schedule({
							jobId: `wait:${input.waitId}`,
							kind: WAIT_TIMEOUT_JOB_KIND,
							dueAt: input.deadlineAt,
							policy: "retry",
							payload: { waitId: input.waitId },
						})
					}
					return wait
				}),
			resolveWait: (waitId, signalPayloadJson) =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const resolved = store().resolveWait(waitId, signalPayloadJson, false)
						if (resolved) {
							await alarms().cancel(`wait:${waitId}`)
							await syncRecoveryAlarm(nowMs)
						}
						return resolved
					}),
				),
			openForkBranch: (branchId, forkNodeId) =>
				Effect.sync(() => store().openForkBranch(branchId, forkNodeId)),
			settleForkBranch: (branchId, status, outputJson) =>
				Effect.sync(() => store().settleForkBranch(branchId, status, outputJson)),
			finishRun: (status, outputsJson, error) =>
				Effect.promise(async () => {
					store().finishRun(status, outputsJson, error)
					await alarms().cancel(RUN_RECOVERY_JOB_ID)
				}),
			getDetails: () => Effect.sync(() => store().getDetails()),
			patchDetails: (patch) => Effect.sync(() => store().patchDetails(patch)),
			erase: () =>
				Effect.promise(async () => {
					store().eraseAll()
					await storage.deleteAlarm()
				}),
		})
	}),
)
