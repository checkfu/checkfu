import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { BackgroundWaitUntil } from "../CloudflareWaitUntil.ts"
import { Metrics } from "../Metrics.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "../Session/SessionState.ts"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { makeObjectAlarms } from "../Sqlite/ObjectAlarms.ts"
import type { AlarmPlatformPort, ScheduleAlarmJobInput } from "../Sqlite/AlarmJobs.ts"
import { RECOVERY_STRIKE_EXHAUSTED_MESSAGE } from "../Sqlite/RecoveryStrikes.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import { instrumentDurableObjectSql, readTurnTelemetryReporter } from "../Sqlite/TurnTelemetry.ts"
import { publishBudgetAlerts } from "../Webhooks/BudgetAlerts.ts"
import { AutomationRunSettlement, makeAutomationRunStore } from "./AutomationStore.ts"
import type {
	AutomationRunDetailsRecord,
	AutomationRunFinish,
	AutomationRunMeta,
	AutomationRunStore,
	RunBatchCounts,
	RunBatchItem,
	RunBatchItemState,
	RunForkBranchRecord,
	RunBudgetAnswer,
	RunBudgetReport,
	RunBudgetUse,
	RecordedModelRequest,
	RunModelSpend,
	RunModelUsage,
	RunStepRecord,
	RunStepInput,
	AutomationRunInit,
	InitializedAutomationRun,
	RunDetailsPatch,
	RunWaitRecord,
} from "./AutomationStore.ts"
import { withObjectLogs } from "../ObjectLogs.ts"
import { previousReleaseRunCalls } from "./PreviousRelease.ts"

/** Stable `alarm_jobs.job_id` for an automation run's recovery tick alarm. */
export const RUN_RECOVERY_JOB_ID = "automation-run:recovery"
/** Stable `alarm_jobs.kind` for an automation run's recovery tick alarm. */
const RUN_RECOVERY_JOB_KIND = "automation_run_recovery"
/** Stable `alarm_jobs.kind` for an automation run's per-wait timeout/delay alarm. */
export const WAIT_TIMEOUT_JOB_KIND = "automation_run_wait_timeout"
/** Stable `alarm_jobs.job_id` for the alarm that drives an automation run's next piece. */
const RUN_DRIVE_JOB_ID = "automation-run:drive"
/** Stable `alarm_jobs.kind` for the alarm that drives an automation run's next piece. */
export const RUN_DRIVE_JOB_KIND = "automation_run_drive"

/** Stable `alarm_jobs.job_id` for the alarm that delivers a run's model usage to its workspace. */
export const RUN_SETTLE_JOB_ID = "automation-run:settle"

const RUN_SETTLE_JOB_KIND = "automation_run_settle"

/** Stable `alarm_jobs.job_id` for the alarm that announces a wait nobody was told of. */
const announceJobId = (waitId: string) => `automation-run:announce:${waitId}`
const RUN_ANNOUNCE_JOB_KIND = "automation_run_announce"

const RUN_USAGE_JOB_ID = "automation-run:usage"
/** Stable `alarm_jobs.kind` for the alarm that delivers a run's model usage to its workspace. */
const RUN_USAGE_JOB_KIND = "automation_run_usage"

/** Strict zero-default payload stored in `alarm_jobs.payload_json` for wait timeout/delay jobs. */
export const AutomationWaitTimeoutPayload = Schema.Struct({
	waitId: Schema.String,
})

/** Strict zero-default payload stored in `run_waits.signal_payload_json` for wait resolution. */
export const AutomationWaitSignalPayload = Schema.Struct({
	resolution: Schema.optionalKey(Schema.String),
	timed_out: Schema.optionalKey(Schema.Boolean),
})

const RecoveryPositionWaitSchema = Schema.Struct({
	active_wait: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				wait_id: Schema.String,
			}),
		),
	),
	pending_join: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				fork_node_id: Schema.optionalKey(Schema.String),
				wait_id: Schema.String,
			}),
		),
	),
})

const decodeSettlement = Schema.decodeUnknownSync(Schema.fromJsonString(AutomationRunSettlement))
const decodeWaitTimeoutPayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(AutomationWaitTimeoutPayload),
)
const decodeWaitSignalPayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(AutomationWaitSignalPayload),
)
const decodeRecoveryPositionWait = Schema.decodeUnknownOption(
	Schema.fromJsonString(RecoveryPositionWaitSchema),
)

/** Payload delivered by `AutomationRunDO` alarms to re-drive the executor after wait resolution. */
interface AutomationRunWaitResumeInput {
	readonly runId: string
	readonly waitId: string
	readonly resolution: string
	readonly timedOut: boolean
}

/** Service interface invoked by `AutomationRunDO` alarms to resume waiting runs autonomously. */
export interface AutomationRunDriverService {
	readonly resumeAfterWait: (input: AutomationRunWaitResumeInput) => Effect.Effect<void>
	/** Resumes a running run whose executor fell silent mid-action, as after a Worker crash. */
	readonly resumeInterruptedRun?: (input: { readonly runId: string }) => Effect.Effect<void>
	/** Settles a run its recovery strikes have just failed: its slot, listing, event and parent. */
	readonly settleExhaustedRun?: (input: { readonly runId: string }) => Effect.Effect<void>
	/** Announces the open wait of a run whose drive was cut or failed while doing so. */
	readonly announceWait?: (input: { readonly runId: string }) => Effect.Effect<void>
	/** Delivers the settlement of an ended run whose drive was cut or failed while doing so. */
	readonly settleRun?: (input: {
		readonly runId: string
		readonly settlement: AutomationRunSettlement
	}) => Effect.Effect<void>
	/**
	 * Drives one piece of a run from where it stands, inside its run object's alarm. A piece that
	 * leaves the run waiting on an agent's turn rings the alarm again with `armDrive`.
	 */
	readonly drivePiece?: (input: {
		readonly runId: string
		/** the run as its object read it for this piece */
		readonly meta: AutomationRunMeta
		/**
		 * Whether the recovery tick drives this piece. Only then is an action a cut drive left in
		 * flight taken up; a ring takes up no more than an agent's turn it can ask after.
		 */
		readonly recovering: boolean
	}) => Effect.Effect<void>
}

/**
 * The run object a drive runs inside, which it calls directly: a call through the object's own
 * stub nests another subrequest, and the platform refuses one nested a few deep.
 */
export const LocalAutomationRun = Context.Reference<{
	readonly runId: string
	readonly run: AutomationRunObjectShape
} | null>("@checkfu/api/Workflow/LocalAutomationRun", { defaultValue: () => null })

/** Effect service tag providing alarm-driven automation run re-drive to `AutomationRunDO`. */
export class AutomationRunDriver extends Context.Service<
	AutomationRunDriver,
	AutomationRunDriverService
>()("@checkfu/api/Workflow/AutomationRunDriver") {}

/** A run with its details, as one read of its object has them. */
interface AutomationRunRecord {
	readonly meta: AutomationRunMeta | null
	readonly details: AutomationRunDetailsRecord
}

/** RPC surface exposed by a per-run `AutomationRunDO` Durable Object. */
export type AutomationRunObjectShape = {
	readonly initRun: (input: AutomationRunInit) => Effect.Effect<InitializedAutomationRun>
	readonly getRun: () => Effect.Effect<AutomationRunMeta | null>
	readonly getRecord: () => Effect.Effect<AutomationRunRecord>
	/** Called by the executor while it works on the run, more often than the recovery interval. */
	readonly keepRunAlive: () => Effect.Effect<void>
	/**
	 * Rings the run's alarm after `delayMs` to drive its next piece; false when this object has no
	 * driver for pieces, and the caller drives the run itself.
	 */
	readonly armDrive: (delayMs: number) => Effect.Effect<boolean>
	readonly recordStep: (input: RunStepInput) => Effect.Effect<RunStepRecord>
	readonly getWait: (waitId: string) => Effect.Effect<RunWaitRecord | null>
	readonly openWait: (input: {
		readonly waitId: string
		readonly nodeId: string
		readonly kind: string
		readonly deadlineAt?: number | null
		/** Has the alarm announce the wait unless `announced` comes first. */
		readonly announce?: boolean
	}) => Effect.Effect<RunWaitRecord>
	readonly announced: (waitId: string) => Effect.Effect<void>
	readonly resolveWait: (waitId: string, signalPayloadJson: string) => Effect.Effect<boolean>
	readonly openForkBranch: (branchId: string, forkNodeId: string) => Effect.Effect<void>
	readonly settleForkBranch: (
		branchId: string,
		status: "completed" | "failed",
		outputJson: string,
	) => Effect.Effect<{ readonly allSettled: boolean }>
	readonly listForkBranches: (
		forkNodeId: string,
	) => Effect.Effect<ReadonlyArray<RunForkBranchRecord>>
	/** Keeps a batch step's item; an item that already has an outcome keeps it. */
	readonly putBatchItem: (node: string, visit: number, item: RunBatchItem) => Effect.Effect<void>
	readonly listBatchItems: (input: {
		readonly node: string
		readonly visit: number
		readonly status?: RunBatchItemState["type"]
		readonly afterIndex?: number
		readonly limit: number
	}) => Effect.Effect<ReadonlyArray<RunBatchItem>>
	readonly countBatchItems: (node: string, visit: number) => Effect.Effect<RunBatchCounts>
	readonly latestBatchVisit: (node: string) => Effect.Effect<number | null>
	/** Claims a non-idempotent action before it is sent; false when an earlier attempt claimed it. */
	readonly claimDispatch: (marker: string) => Effect.Effect<boolean>
	readonly isDispatchClaimed: (marker: string) => Effect.Effect<boolean>
	/**
	 * Keeps a model request the run or one of its branches made, on the run they belong to, and
	 * delivers it to the workspace's usage ledger and budgets, again from the run's alarm until the
	 * workspace has it. Returns the run's model spend with it.
	 */
	readonly recordModelUsage: (
		usage: RunModelUsage,
		priced: boolean,
	) => Effect.Effect<RecordedModelRequest>
	readonly getModelSpend: () => Effect.Effect<RunModelSpend>
	/** Records what a Session or a child run has spent, when given, and answers whether this run's own budget allows another model request. */
	readonly reportBudgetSpend: (report?: RunBudgetReport) => Effect.Effect<RunBudgetAnswer>
	/** What the run has spent of its own budget; null when it has none. */
	readonly getBudgetUse: () => Effect.Effect<RunBudgetUse | null>
	/**
	 * Ends the run; false when it had already ended. Its settlement is delivered again from the alarm
	 * until `settled` clears it. Not `finishRun`, which v0.0.9 has with other arguments.
	 */
	readonly endRun: (finish: AutomationRunFinish) => Effect.Effect<boolean>
	readonly settled: () => Effect.Effect<void>
	readonly getDetails: () => Effect.Effect<AutomationRunDetailsRecord>
	readonly patchDetails: (patch: RunDetailsPatch) => Effect.Effect<AutomationRunDetailsRecord>
	/** Deletes the run's contents and keeps its history; answers its inline branches. */
	readonly eraseContents: () => Effect.Effect<ReadonlyArray<string>>
	/**
	 * Erases the run, stops any drive of it, and returns the inline branches to erase with it. Not
	 * named `erase`: an object still on the release before has one that drops the branches unnamed.
	 */
	readonly eraseWithBranches: () => Effect.Effect<ReadonlyArray<string>>
}

/** Configuration accepted by `makeAutomationRunObjectController` for live `AutomationRunDO` and tests. */
export interface AutomationRunObjectControllerOptions {
	readonly sql: DoSql
	readonly alarmPlatform: AlarmPlatformPort
	readonly now?: () => number
	readonly driver?: AutomationRunDriverService
	readonly deliverUsage?: (usage: RunModelUsage) => Effect.Effect<void>
	readonly onUsageStuck?: () => void
	readonly waitUntil?: (promise: Promise<unknown>) => void
	readonly runEffect?: <A>(effect: Effect.Effect<A>) => Promise<A>
}

/** Controller exposing `AutomationRunObjectShape` plus direct alarm execution and store access. */
export type AutomationRunObjectController = AutomationRunObjectShape & {
	readonly fireAlarm: (atMs?: number) => Promise<void>
	readonly store: AutomationRunStore
}

const findUnresumedResolvedWait = (
	currentStore: AutomationRunStore,
): {
	readonly wait: RunWaitRecord
	readonly resolution: string
	readonly timedOut: boolean
} | null => {
	const details = currentStore.getDetails()
	const pos = Option.getOrUndefined(decodeRecoveryPositionWait(details.position_json))
	const candidateWaitId = pos?.active_wait?.wait_id ?? pos?.pending_join?.wait_id
	if (candidateWaitId === undefined) {
		return null
	}
	const wait = currentStore.getWait(candidateWaitId)
	if (wait === null || wait.status === "open") {
		return null
	}
	const timedOut = wait.status === "timed_out"
	const parsedSignal =
		wait.signalPayloadJson === null
			? undefined
			: Option.getOrUndefined(decodeWaitSignalPayload(wait.signalPayloadJson))
	const fallbackResolution = timedOut
		? wait.kind === "delay"
			? "elapsed"
			: "timed_out"
		: "received"
	return {
		wait,
		resolution: parsedSignal?.resolution ?? fallbackResolution,
		timedOut: parsedSignal?.timed_out ?? timedOut,
	}
}

/**
 * Constructs the full `AutomationRunObjectShape` and alarm-driven wait/recovery controller over a
 * SQLite `DoSql` handle, alarm platform port, and optional `AutomationRunDriver`.
 */
export const makeAutomationRunObjectController = (
	options: AutomationRunObjectControllerOptions,
): AutomationRunObjectController => {
	const runEffect =
		options.runEffect ?? (<A>(effect: Effect.Effect<A>) => Effect.runPromise(effect))
	const readNow = (fallbackClock: Effect.Effect<number>): Effect.Effect<number> =>
		options.now !== undefined ? Effect.sync(options.now) : fallbackClock

	let storeInstance: AutomationRunStore | undefined
	let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined
	// The platform warns about an object that sets its alarm often. While the alarm fires, every
	// change waits for its end, which sets the nearest due time once; an unchanged time is not set.
	let firing = false
	let armedAt: number | null | undefined
	let pendingAt: number | null | undefined
	const armPlatform = async (at: number | null) => {
		if (firing) {
			pendingAt = at
		} else if (at !== armedAt) {
			await (at === null
				? options.alarmPlatform.deleteAlarm?.()
				: options.alarmPlatform.setAlarm(at))
			armedAt = at
		}
	}
	const platform: AlarmPlatformPort = {
		setAlarm: (at) => armPlatform(at),
		deleteAlarm: () => armPlatform(null),
		onFailure: (job, error, dropped) => options.alarmPlatform.onFailure?.(job, error, dropped),
	}

	const store = () => (storeInstance ??= makeAutomationRunStore(options.sql, options.now))
	const alarms = () => (alarmsInstance ??= makeAlarmJobs(options.sql, platform))
	const schedule = async (job: ScheduleAlarmJobInput): Promise<void> => {
		if (!store().isErased()) {
			await alarms().schedule(job)
		}
	}

	const syncRecoveryAlarm = async (nowMs: number, meta = store().getRun()) => {
		if (meta !== null && meta.status === "running") {
			await schedule({
				jobId: RUN_RECOVERY_JOB_ID,
				kind: RUN_RECOVERY_JOB_KIND,
				dueAt: nowMs + RECOVERY_TICK_INTERVAL_MS,
				policy: "retry",
			})
		} else {
			await alarms().cancel(RUN_RECOVERY_JOB_ID)
		}
	}

	const runDriver = async (
		runId: string,
		drive: (driver: AutomationRunDriverService) => Effect.Effect<void> | undefined,
	): Promise<void> => {
		const effect = options.driver === undefined ? undefined : drive(options.driver)
		if (effect === undefined) {
			return
		}
		const local = effect.pipe(Effect.provideService(LocalAutomationRun, { runId, run: shape }))
		const retained =
			options.waitUntil === undefined
				? local
				: local.pipe(Effect.provideService(BackgroundWaitUntil, options.waitUntil))
		await runEffect(retained)
	}
	const settleExhausted = (runId: string): Promise<void> =>
		runDriver(runId, (driver) => driver.settleExhaustedRun?.({ runId }))
	const invokeDriver = (input: AutomationRunWaitResumeInput) =>
		runDriver(input.runId, (driver) => driver.resumeAfterWait(input))
	const scheduleDrive = (dueAt: number) =>
		schedule({ jobId: RUN_DRIVE_JOB_ID, kind: RUN_DRIVE_JOB_KIND, dueAt, policy: "retry" })

	const flushUsage = async (nowMs: number): Promise<void> => {
		const { deliverUsage } = options
		if (deliverUsage === undefined) {
			return
		}
		// armed before the delivery, so usage outlives an object cut while it is sent
		await schedule({
			jobId: RUN_USAGE_JOB_ID,
			kind: RUN_USAGE_JOB_KIND,
			dueAt: nowMs + RECOVERY_TICK_INTERVAL_MS,
			policy: "retry",
		})
		await store().flushUsageOutbox(
			(usage) => runEffect(deliverUsage(usage)),
			nowMs,
			options.onUsageStuck,
		)
		const next = store().nextUsageAttemptAt()
		if (next === null) {
			await alarms().cancel(RUN_USAGE_JOB_ID)
		} else {
			await schedule({
				jobId: RUN_USAGE_JOB_ID,
				kind: RUN_USAGE_JOB_KIND,
				dueAt: Math.max(next, nowMs + 1),
				policy: "retry",
			})
		}
	}

	const fireAlarm = async (atMs?: number): Promise<void> => {
		const nowMs = atMs ?? (options.now !== undefined ? options.now() : Date.now())
		const currentStore = store()
		const currentAlarms = alarms()
		// the firing alarm is spent
		firing = true
		armedAt = undefined
		pendingAt = undefined
		try {
			await runDueJobs(nowMs, currentStore, currentAlarms)
		} finally {
			firing = false
			if (pendingAt !== undefined) {
				await armPlatform(pendingAt)
			}
		}
	}

	const runDueJobs = (
		nowMs: number,
		currentStore: AutomationRunStore,
		currentAlarms: ReturnType<typeof makeAlarmJobs>,
	) =>
		currentAlarms.runDue(nowMs, {
			[RUN_RECOVERY_JOB_KIND]: async (job) => {
				const meta = currentStore.getRun()
				if (meta === null) {
					return
				}
				// only a settle that failed before it finished the run leaves one its strikes have ended
				if (meta.status === "failed" && meta.error === RECOVERY_STRIKE_EXHAUSTED_MESSAGE) {
					await settleExhausted(meta.runId)
					return
				}
				if (meta.status !== "running") {
					return
				}
				const unresumed = findUnresumedResolvedWait(currentStore)
				const outcome = currentStore.recordRecoveryStrike(nowMs)
				if (outcome.exhausted) {
					await settleExhausted(meta.runId)
					return
				}
				await syncRecoveryAlarm(nowMs, meta)
				try {
					await (unresumed === null
						? runDriver(meta.runId, (driver) =>
								driver.drivePiece === undefined
									? driver.resumeInterruptedRun?.({ runId: meta.runId })
									: driver.drivePiece({ runId: meta.runId, meta, recovering: true }),
							)
						: invokeDriver({
								runId: meta.runId,
								waitId: unresumed.wait.waitId,
								resolution: unresumed.resolution,
								timedOut: unresumed.timedOut,
							}))
				} catch (error) {
					// Recovery alarm remains armed for bounded retry.
					platform.onFailure?.(job, error, false)
				}
			},
			[RUN_USAGE_JOB_KIND]: () => flushUsage(nowMs),
			[RUN_ANNOUNCE_JOB_KIND]: async () => {
				const meta = currentStore.getRun()
				if (meta?.status === "waiting") {
					await runDriver(meta.runId, (driver) => driver.announceWait?.({ runId: meta.runId }))
				}
			},
			[RUN_SETTLE_JOB_KIND]: async (job) => {
				const runId = currentStore.getRun()?.runId
				if (runId === undefined) {
					return
				}
				const settlement = decodeSettlement(job.payloadJson)
				await runDriver(runId, (driver) => driver.settleRun?.({ runId, settlement }))
			},
			[RUN_DRIVE_JOB_KIND]: async () => {
				const meta = currentStore.getRun()
				if (meta === null || meta.status !== "running") {
					return
				}
				await runDriver(meta.runId, (driver) =>
					driver.drivePiece?.({ runId: meta.runId, meta, recovering: false }),
				)
			},
			[WAIT_TIMEOUT_JOB_KIND]: async (job) => {
				const payload = Option.getOrUndefined(decodeWaitTimeoutPayload(job.payloadJson))
				if (payload === undefined) {
					return
				}
				const wait = currentStore.getWait(payload.waitId)
				if (wait === null || wait.status !== "open") {
					return
				}
				const timeoutOutcome = wait.kind === "delay" ? "elapsed" : "timed_out"
				const resolved = currentStore.resolveWait(
					payload.waitId,
					JSON.stringify({ resolution: timeoutOutcome, timed_out: true }),
					true,
				)
				if (!resolved) {
					return
				}
				const meta = currentStore.getRun()
				await syncRecoveryAlarm(nowMs, meta)
				if (meta !== null) {
					try {
						await invokeDriver({
							runId: meta.runId,
							waitId: payload.waitId,
							resolution: timeoutOutcome,
							timedOut: true,
						})
					} catch (error) {
						// Recovery alarm remains armed to retry re-drive if driver failed or is unavailable.
						platform.onFailure?.(job, error, false)
					}
				}
			},
		})

	const shape: AutomationRunObjectShape = {
		initRun: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const meta = store().initRun(input)
					await syncRecoveryAlarm(nowMs, meta)
					return meta
				}),
			),
		getRun: () => Effect.sync(() => store().getRun()),
		getRecord: () => Effect.sync(() => ({ meta: store().getRun(), details: store().getDetails() })),
		keepRunAlive: () =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(() => syncRecoveryAlarm(nowMs)),
			),
		armDrive: (delayMs) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					if (options.driver?.drivePiece === undefined) {
						return false
					}
					// a run that waits for its next ring is at work until then, and no piece moves its
					// recovery alarm on as it begins
					if (delayMs > 0) {
						await syncRecoveryAlarm(nowMs + delayMs)
					}
					await scheduleDrive(nowMs + delayMs)
					return true
				}),
			),
		recordStep: (input) => Effect.sync(() => store().recordStep(input)),
		getWait: (waitId) => Effect.sync(() => store().getWait(waitId)),
		openWait: ({ announce, ...input }) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const wait = store().openWait(input)
					if (input.kind === "parallel") {
						const join = Option.getOrUndefined(
							decodeRecoveryPositionWait(store().getDetails().position_json),
						)?.pending_join
						// A sibling may have finished before this replacement opened. The caller may never get our answer.
						if (
							join?.fork_node_id !== undefined &&
							join.wait_id === input.waitId &&
							join.fork_node_id !== input.waitId &&
							store()
								.listForkBranches(join.fork_node_id)
								.every((row) => row.status !== "running") &&
							store().resolveWait(input.waitId, JSON.stringify({ resolution: "settled" }))
						) {
							const meta = store().getRun()
							await syncRecoveryAlarm(nowMs, meta)
							if (meta !== null) {
								await invokeDriver({
									runId: meta.runId,
									waitId: input.waitId,
									resolution: "settled",
									timedOut: false,
								})
							}
							return wait
						}
					}
					await alarms().cancel(RUN_RECOVERY_JOB_ID)
					if (announce === true) {
						await schedule({
							jobId: announceJobId(input.waitId),
							kind: RUN_ANNOUNCE_JOB_KIND,
							dueAt: nowMs + RECOVERY_TICK_INTERVAL_MS,
							policy: "retry",
						})
					}
					if (input.deadlineAt !== undefined && input.deadlineAt !== null) {
						await schedule({
							jobId: `wait:${input.waitId}`,
							kind: WAIT_TIMEOUT_JOB_KIND,
							dueAt: input.deadlineAt,
							policy: "retry",
							payload: { waitId: input.waitId },
						})
					}
					return wait
				}),
			),
		announced: (waitId) =>
			Effect.promise(async () => void (await alarms().cancel(announceJobId(waitId)))),
		resolveWait: (waitId, signalPayloadJson) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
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
		listForkBranches: (forkNodeId) => Effect.sync(() => store().listForkBranches(forkNodeId)),
		putBatchItem: (node, visit, item) => Effect.sync(() => store().putBatchItem(node, visit, item)),
		listBatchItems: (input) => Effect.sync(() => store().listBatchItems(input)),
		countBatchItems: (node, visit) => Effect.sync(() => store().countBatchItems(node, visit)),
		latestBatchVisit: (node) => Effect.sync(() => store().latestBatchVisit(node)),
		claimDispatch: (marker) => Effect.sync(() => store().claimDispatch(marker)),
		isDispatchClaimed: (marker) => Effect.sync(() => store().isDispatchClaimed(marker)),
		recordModelUsage: (usage, priced) =>
			Effect.gen(function* () {
				const spend = store().recordModelRequest(usage, priced)
				// The row's due time is assigned by the insert. A clock read before it can miss that row.
				const nowMs = yield* readNow(Clock.currentTimeMillis)
				yield* Effect.promise(() => flushUsage(nowMs))
				const pending_delivery = store().pendingModelDebit(usage.id)
				return pending_delivery === undefined ? spend : { ...spend, pending_delivery }
			}),
		getModelSpend: () => Effect.sync(() => store().getWorkspaceModelSpend()),
		reportBudgetSpend: (report) => Effect.sync(() => store().reportBudgetSpend(report)),
		getBudgetUse: () => Effect.sync(() => store().getBudgetUse()),
		endRun: ({ settlement, ...finish }) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					if (!store().finishRun(finish)) {
						return false
					}
					await alarms().schedule({
						jobId: RUN_SETTLE_JOB_ID,
						kind: RUN_SETTLE_JOB_KIND,
						dueAt: nowMs + RECOVERY_TICK_INTERVAL_MS,
						policy: "retry",
						payload: settlement,
					})
					await alarms().cancel(RUN_RECOVERY_JOB_ID)
					await alarms().cancelByKind(WAIT_TIMEOUT_JOB_KIND)
					return true
				}),
			),
		settled: () => Effect.promise(async () => void (await alarms().cancel(RUN_SETTLE_JOB_ID))),
		getDetails: () => Effect.sync(() => store().getDetails()),
		patchDetails: (patch) => Effect.sync(() => store().patchDetails(patch)),
		eraseContents: () => Effect.sync(() => store().eraseContents()),
		eraseWithBranches: () =>
			Effect.promise(async () => {
				const branches = store().eraseAll()
				if (options.alarmPlatform.deleteAlarm !== undefined) {
					await options.alarmPlatform.deleteAlarm()
				}
				return branches
			}),
	}

	return {
		...shape,
		fireAlarm,
		get store() {
			return store()
		},
	}
}

/** Durable Object binding for authoritative per-run automation state, waits, branches, and alarms. */
export class AutomationRunDO extends Cloudflare.DurableObject<
	AutomationRunDO,
	AutomationRunObjectShape
>()("AutomationRunDO") {}

/** Live `AutomationRunDO` Durable Object implementation with alarm-driven wait re-drive. */
export const AutomationRunDOLive = AutomationRunDO.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const driver = yield* AutomationRunDriver
			const tenants = Option.getOrUndefined(yield* Effect.serviceOption(TenantClient))
			const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
			const metrics = yield* Metrics
			const telemetry = yield* readTurnTelemetryReporter
			return { state, driver, tenants, webhookEvents, metrics, telemetry }
		}),
		({ state, driver, tenants, webhookEvents, metrics, telemetry }) =>
			Effect.gen(function* () {
				const runWith = Effect.runPromiseWith(yield* Effect.context<never>())
				const { storage } = state.raw
				const sql = wrapDurableObjectSql(
					instrumentDurableObjectSql("AutomationRunDO", storage, telemetry, (p) =>
						state.raw.waitUntil(p),
					),
				)

				const controller = makeAutomationRunObjectController({
					sql,
					alarmPlatform: yield* makeObjectAlarms("AutomationRunDO"),
					driver,
					...(tenants === undefined
						? {}
						: {
								deliverUsage: (usage: RunModelUsage) => {
									const workspaceId = WorkspaceId.make(usage.workspace_id)
									return tenants
										.forTenant(workspaceId)
										.recordUsageSettlement(usage)
										.pipe(
											Effect.flatMap((alerts) =>
												publishBudgetAlerts(webhookEvents, workspaceId, alerts),
											),
										)
								},
							}),
					onUsageStuck: () => {
						void runWith(
							metrics.outboxDeliveryStuck({ object: "AutomationRunDO", item: "usage_settlement" }),
						)
					},
					waitUntil: (p) => state.raw.waitUntil(p),
					runEffect: runWith,
				})

				const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(() => controller.fireAlarm(nowMs)),
					)

				return {
					alarm,
					initRun: controller.initRun,
					getRun: controller.getRun,
					getRecord: controller.getRecord,
					keepRunAlive: controller.keepRunAlive,
					armDrive: controller.armDrive,
					recordStep: controller.recordStep,
					getWait: controller.getWait,
					openWait: controller.openWait,
					announced: controller.announced,
					resolveWait: controller.resolveWait,
					openForkBranch: controller.openForkBranch,
					settleForkBranch: controller.settleForkBranch,
					listForkBranches: controller.listForkBranches,
					putBatchItem: controller.putBatchItem,
					listBatchItems: controller.listBatchItems,
					countBatchItems: controller.countBatchItems,
					latestBatchVisit: controller.latestBatchVisit,
					claimDispatch: controller.claimDispatch,
					isDispatchClaimed: controller.isDispatchClaimed,
					recordModelUsage: controller.recordModelUsage,
					getModelSpend: controller.getModelSpend,
					reportBudgetSpend: controller.reportBudgetSpend,
					getBudgetUse: controller.getBudgetUse,
					endRun: controller.endRun,
					settled: controller.settled,
					getDetails: controller.getDetails,
					patchDetails: controller.patchDetails,
					eraseContents: controller.eraseContents,
					eraseWithBranches: controller.eraseWithBranches,
					...previousReleaseRunCalls(controller),
				} satisfies AutomationRunObjectShape & Cloudflare.DurableObjectShape
			}).pipe(withObjectLogs(() => ({ automation_run_id: state.raw.id.name }))),
	),
)
