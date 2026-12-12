import * as Cloudflare from "@alchemy.run/cloudflare"
import { DELETED } from "@checkfu/domain/Listing"
import { submittedSessionEventId } from "@checkfu/domain/Session"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ArtifactBucket } from "../Artifacts/ArtifactStore.ts"
import { BackgroundWaitUntil } from "../CloudflareWaitUntil.ts"
import { RepoClient } from "../Repo/RepoClient.ts"
import type { RepoClientService } from "../Repo/RepoClient.ts"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import type { AlarmPlatformPort } from "../Sqlite/AlarmJobs.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import { instrumentDurableObjectSql, readTurnTelemetryReporter } from "../Sqlite/TurnTelemetry.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { SessionEventBus } from "./SessionEventBus.ts"
import type { SessionEventBusService } from "./SessionEventBus.ts"
import {
	EMPTY_MODEL_USAGE,
	EMPTY_PREVIEW_STATE,
	decodeSessionExtendedContext,
} from "./SessionSnapshotCodec.ts"
import { RECOVERY_TICK_INTERVAL_MS, isAutoDrainableStopReason } from "./SessionState.ts"
import type {
	ContainerRebuildSeed,
	JournalStepSummary,
	SessionAction,
	SessionCoreState,
	SessionTransitionResult,
} from "./SessionState.ts"
import {
	decodeSessionStatusSyncOutboxPayload,
	decodeSessionUsageSettlementOutboxPayload,
	makeSessionStore,
} from "./SessionStore.ts"
import type {
	BeginDeletionResult,
	ChildSessionRecord,
	DrainPendingInputsResult,
	OutboxFlushResult,
	PendingInputRow,
	SessionDetailsRecord,
	SessionEventPage,
	SessionEventRow,
	SessionForkSnapshot,
	SessionMeta,
	SessionModelRequestPageItem,
	SessionModelRequestRecord,
	SessionOutboxItem,
	SessionOutputRecord,
	SessionSnapshot,
	SessionSpilloverR2Port,
	SessionStore,
	SessionToolConfirmationRecord,
	SessionUsageSummaryRecord,
	SubmitUserInputRequest,
	SubmitUserInputResult,
} from "./SessionStore.ts"

/** Stable `alarm_jobs.job_id` for a session's autonomous recovery tick alarm. */
export const RECOVERY_JOB_ID = "session:recovery-tick"
/** Stable `alarm_jobs.kind` for a session's autonomous recovery tick alarm. */
export const RECOVERY_JOB_KIND = "session_recovery_tick"
/** Stable `alarm_jobs.job_id` for a session's durable deletion cleanup alarm. */
export const DELETION_CLEANUP_JOB_ID = "session:deletion-cleanup"
/** Stable `alarm_jobs.kind` for a session's durable deletion cleanup alarm. */
export const DELETION_CLEANUP_JOB_KIND = "session_deletion_cleanup"

const OUTBOX_FLUSH_JOB_ID = "session:tenant-outbox-flush"
const OUTBOX_JOB_KIND = "session_tenant_outbox"
const OUTBOX_INITIAL_DELAY_MS = 3000
const OUTBOX_RETRY_DELAY_MS = 5000
const PENDING_DRAIN_RECOVERY_DELAY_MS = 5000
const R2_DELETE_LIST_LIMIT = 1000
const R2_DELETE_BATCH_LIMIT = 1000
const RECOVERY_EXHAUSTED_MESSAGE =
	"The run was sealed after 3 crash recovery strikes within 15 minutes."

const deleteR2Prefix = async (r2: SessionSpilloverR2Port, prefix: string): Promise<void> => {
	if (prefix.length === 0 || r2.list === undefined || r2.deleteMany === undefined) {
		return
	}
	if (!prefix.endsWith("/")) {
		throw new Error(`Refusing non-slash-terminated R2 deletion prefix: ${prefix}`)
	}
	let cursor: string | undefined
	for (;;) {
		const page = await r2.list({
			prefix,
			...(cursor === undefined ? {} : { cursor }),
			limit: R2_DELETE_LIST_LIMIT,
		})
		if (page.keys.length > 0) {
			// Keep R2 calls strictly sequential (concurrency 1 <= 6) and bounded per delete batch.
			for (let offset = 0; offset < page.keys.length; offset += R2_DELETE_BATCH_LIMIT) {
				await r2.deleteMany(page.keys.slice(offset, offset + R2_DELETE_BATCH_LIMIT))
			}
		}
		if (!page.truncated || page.cursor === undefined) {
			return
		}
		cursor = page.cursor
	}
}

/** Configurable interval in milliseconds for `SessionDO` recovery ticks (defaults to `RECOVERY_TICK_INTERVAL_MS`). */
export const SessionRecoveryTickMs = Context.Reference<number>(
	"@checkfu/api/Session/SessionRecoveryTickMs",
	{ defaultValue: () => RECOVERY_TICK_INTERVAL_MS },
)

/** Service interface invoked by `SessionDO` alarms to resume stale runs or drain pending inputs. */
export interface SessionRecoveryDriverService {
	readonly recoverSession: (sessionId: string, workspaceId: string) => Effect.Effect<void>
}

/** Effect service tag providing alarm-driven session recovery to `SessionDO`. */
export class SessionRecoveryDriver extends Context.Service<
	SessionRecoveryDriver,
	SessionRecoveryDriverService
>()("@checkfu/api/Session/SessionRecoveryDriver") {}

/** Service interface invoked by `SessionDO` deletion cleanup alarms for idempotent workspace teardown. */
export interface SessionDeletionDriverService {
	readonly discardWorkspace: (sessionId: string) => Effect.Effect<void>
}

/** Effect service tag providing alarm-driven workspace teardown during session deletion to `SessionDO`. */
export class SessionDeletionDriver extends Context.Service<
	SessionDeletionDriver,
	SessionDeletionDriverService
>()("@checkfu/api/Session/SessionDeletionDriver") {}

/** RPC surface exposed by a per-session `SessionDO` Durable Object. */
export type SessionObjectShape = {
	readonly init: (input: {
		readonly sessionId: string
		readonly tenantId: string
		readonly agentId: string
		readonly agentVersion: number
		readonly environmentId: string
		readonly harness: string
		readonly model: string
		readonly lineageId?: string
		readonly refName?: string
		readonly harnessHomeRef?: string
		readonly parentSessionId?: string | null
		readonly limitMicroUsd?: number
		readonly maxSteps?: number
	}) => Effect.Effect<{ readonly meta: SessionMeta; readonly state: SessionCoreState }>
	readonly getMeta: () => Effect.Effect<SessionMeta>
	readonly getState: () => Effect.Effect<SessionCoreState>
	readonly getSnapshot: () => Effect.Effect<SessionSnapshot | null>
	readonly applyAction: (action: SessionAction) => Effect.Effect<SessionTransitionResult>
	readonly submitUserInput: (input: SubmitUserInputRequest) => Effect.Effect<SubmitUserInputResult>
	readonly listPendingInputs: () => Effect.Effect<ReadonlyArray<PendingInputRow>>
	readonly countPendingInputs: () => Effect.Effect<number>
	readonly drainPendingInputs: (input: {
		readonly runId: string
	}) => Effect.Effect<DrainPendingInputsResult>
	readonly heartbeatRun: (runId: string) => Effect.Effect<boolean>
	readonly appendEvent: (input: {
		readonly eventId: string
		readonly turn: number
		readonly type: string
		readonly payload: unknown
		readonly commitId?: string | null
	}) => Effect.Effect<SessionEventRow>
	readonly listEvents: (options?: {
		readonly afterSeq?: number
		readonly limit?: number
		readonly maxBytes?: number
		readonly order?: "asc" | "desc"
		readonly types?: ReadonlyArray<string>
	}) => Effect.Effect<SessionEventPage>
	readonly getLatestSeq: () => Effect.Effect<number>
	readonly recordStep: (input: {
		readonly runId: string
		readonly turn: number
		readonly kind: string
		readonly commitId?: string | null
		readonly payload: unknown
		readonly compactionSummary?: string | null
		readonly stepSchemaVersion?: number
	}) => Effect.Effect<JournalStepSummary>
	readonly rebuildSeedForContainer: (maxRecentSteps?: number) => Effect.Effect<ContainerRebuildSeed>
	readonly exportForkSnapshot: (atSeq?: number) => Effect.Effect<SessionForkSnapshot>
	readonly importForkEvents: (
		events: ReadonlyArray<SessionEventRow>,
		headCommitId: string | null,
	) => Effect.Effect<void>
	readonly registerChild: (input: {
		readonly childSessionId: string
		readonly parentTurn: number
		readonly harness: string
	}) => Effect.Effect<ChildSessionRecord>
	readonly settleChild: (
		childSessionId: string,
		status: "completed" | "failed" | "aborted",
	) => Effect.Effect<void>
	readonly listChildren: () => Effect.Effect<ReadonlyArray<ChildSessionRecord>>
	readonly receiveTenantBudgetStop: () => Effect.Effect<SessionTransitionResult>
	readonly getDetails: () => Effect.Effect<SessionDetailsRecord>
	readonly patchDetails: (
		patch: Partial<SessionDetailsRecord>,
	) => Effect.Effect<SessionDetailsRecord>
	readonly putToolConfirmation: (input: {
		readonly id: string
		readonly turn: number
		readonly tool_use_id: string
		readonly tool_name: string
		readonly server_name?: string | null
		readonly input_json: string
		readonly kind: "confirmation" | "custom_tool"
	}) => Effect.Effect<SessionToolConfirmationRecord>
	readonly getToolConfirmation: (id: string) => Effect.Effect<SessionToolConfirmationRecord | null>
	readonly resolveToolConfirmation: (input: {
		readonly id: string
		readonly status: "approved" | "denied" | "returned" | "cancelled"
		readonly approved?: boolean | null
		readonly result_json?: string | null
	}) => Effect.Effect<SessionToolConfirmationRecord | null>
	readonly listPendingToolConfirmations: (
		turn?: number,
	) => Effect.Effect<ReadonlyArray<SessionToolConfirmationRecord>>
	readonly putSessionOutputs: (input: {
		readonly turn: number
		readonly saved_json: string
		readonly skipped_json: string
	}) => Effect.Effect<SessionOutputRecord>
	readonly getSessionOutputs: (turn: number) => Effect.Effect<SessionOutputRecord | null>
	readonly listSessionOutputs: (options?: {
		readonly order?: "asc" | "desc"
		readonly after_turn?: number
		readonly limit?: number
	}) => Effect.Effect<{
		readonly data: ReadonlyArray<SessionOutputRecord>
		readonly next_cursor: string | null
	}>
	readonly beginModelRequest: (input: {
		readonly request_id: string
		readonly turn: number
		readonly provider: string
		readonly model: string
		readonly pricing_json?: string
	}) => Effect.Effect<SessionModelRequestRecord>
	readonly settleModelRequest: (input: {
		readonly request_id: string
		readonly status: "settled" | "failed"
		readonly input_tokens: number
		readonly output_tokens: number
		readonly total_tokens: number
		readonly cost_micro_usd: number
		readonly priced: boolean
	}) => Effect.Effect<SessionModelRequestRecord | null>
	readonly getModelRequest: (requestId: string) => Effect.Effect<SessionModelRequestRecord | null>
	readonly listModelRequests: (options?: {
		readonly order?: "asc" | "desc"
		readonly after?: number
		readonly limit?: number
	}) => Effect.Effect<{
		readonly data: ReadonlyArray<SessionModelRequestPageItem>
		readonly next_cursor: string | null
	}>
	readonly getUsageSummary: () => Effect.Effect<SessionUsageSummaryRecord>
	readonly claimIdempotency: (input: {
		readonly key_hash: string
		readonly fingerprint: string
		readonly result_json: string
	}) => Effect.Effect<
		| { readonly status: "claimed" }
		| { readonly status: "reused"; readonly result_json: string }
		| { readonly status: "conflict" }
	>
	readonly flushTenantOutbox: () => Effect.Effect<OutboxFlushResult>
	readonly pendingOutboxCount: () => Effect.Effect<number>
	readonly beginDeletion: (input?: {
		readonly workspaceId?: string
	}) => Effect.Effect<BeginDeletionResult>
	readonly driveDeletionCleanup: () => Effect.Effect<boolean>
	readonly erase: () => Effect.Effect<void>
}

/** Configuration accepted by `makeSessionObjectController` for live `SessionDO` instances and tests. */
export interface SessionObjectControllerOptions {
	readonly sql: DoSql
	readonly alarmPlatform: AlarmPlatformPort
	readonly now?: () => number
	readonly spillover?: SessionSpilloverR2Port
	readonly tenants?: TenantClientService
	readonly repos?: RepoClientService
	readonly recoveryDriver?: SessionRecoveryDriverService
	readonly deletionDriver?: SessionDeletionDriverService
	readonly eventBus?: SessionEventBusService
	readonly recoveryTickMs?: number
	readonly waitUntil?: (promise: Promise<unknown>) => void
	readonly runEffect?: <A>(effect: Effect.Effect<A>) => Promise<A>
}

/** Controller exposing `SessionObjectShape` plus direct alarm execution and store access. */
export type SessionObjectController = SessionObjectShape & {
	readonly fireAlarm: (atMs?: number) => Promise<void>
	readonly store: SessionStore
}

/**
 * Constructs the full `SessionObjectShape` and alarm-driven recovery controller over a SQLite
 * `DoSql` handle, alarm platform port, and optional tenant/spillover/recovery collaborators.
 */
export const makeSessionObjectController = (
	options: SessionObjectControllerOptions,
): SessionObjectController => {
	const recoveryTickMs = Math.max(1, options.recoveryTickMs ?? RECOVERY_TICK_INTERVAL_MS)
	const runEffect =
		options.runEffect ?? (<A>(effect: Effect.Effect<A>) => Effect.runPromise(effect))
	const readNow = (fallbackClock: Effect.Effect<number>): Effect.Effect<number> =>
		options.now !== undefined ? Effect.sync(options.now) : fallbackClock

	let storeInstance: SessionStore | undefined
	let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined
	let outboxAlarmArmed = false
	let recoveryAlarmArmed = false
	let activeDeletionCleanup: Promise<boolean> | undefined

	const store = () =>
		(storeInstance ??= makeSessionStore(options.sql, {
			...(options.spillover === undefined ? {} : { spillover: options.spillover }),
			...(options.now === undefined ? {} : { now: options.now }),
		}))

	const alarms = () => (alarmsInstance ??= makeAlarmJobs(options.sql, options.alarmPlatform))

	const runDeletionCleanup = async (): Promise<boolean> => {
		const currentStore = store()
		const marker = currentStore.getDeletionMarker()
		if (marker === null) {
			return false
		}
		if (options.tenants !== undefined) {
			await runEffect(
				options.tenants.forTenant(marker.workspace_id).recordListingRows(
					[
						{
							kind: "session",
							id: marker.session_id,
							workspace_id: marker.workspace_id,
							created_at: marker.created_at,
							agent_id: null,
							status: DELETED,
							resource_created_at: null,
							resource_name_search: null,
							resource_name_version: null,
							session_agent_version: null,
							session_title_search: null,
							file_name_search: null,
							file_session_id: null,
							deployment_id: null,
							run_trigger: null,
							run_has_error: null,
							run_status: null,
							session_status: null,
							session_status_seq: null,
							session_requires_action: null,
						},
					],
					[],
				),
			)
			await runEffect(options.tenants.directory.deleteSessionDirectory(marker.session_id))
		}
		if (options.repos !== undefined && marker.lineage_id.length > 0) {
			const refs = Array.from(
				new Set([marker.ref_name, marker.harness_home_ref].filter((ref) => ref.length > 0)),
			)
			if (refs.length > 0) {
				await runEffect(options.repos.forLineage(marker.lineage_id).deleteRefsAndGc(refs))
			}
		}
		if (options.deletionDriver !== undefined) {
			await runEffect(options.deletionDriver.discardWorkspace(marker.session_id))
		}
		if (options.spillover !== undefined) {
			await deleteR2Prefix(options.spillover, marker.spillover_prefix)
			if (options.spillover.deleteMany !== undefined && marker.dep_cache_key.length > 0) {
				await options.spillover.deleteMany([marker.dep_cache_key])
			}
			await deleteR2Prefix(options.spillover, marker.dep_cache_prefix)
		}
		outboxAlarmArmed = false
		recoveryAlarmArmed = false
		currentStore.eraseAll()
		if (options.alarmPlatform.deleteAlarm !== undefined) {
			await options.alarmPlatform.deleteAlarm()
		}
		return true
	}

	const executeDeletionCleanup = (): Promise<boolean> => {
		if (activeDeletionCleanup !== undefined) {
			return activeDeletionCleanup
		}
		const run = runDeletionCleanup().finally(() => {
			if (activeDeletionCleanup === run) {
				activeDeletionCleanup = undefined
			}
		})
		activeDeletionCleanup = run
		return run
	}

	const scheduleOutboxFlush = async (nowMs: number, delayMs = OUTBOX_INITIAL_DELAY_MS) => {
		if (outboxAlarmArmed && delayMs === OUTBOX_INITIAL_DELAY_MS) {
			return
		}
		await alarms().schedule({
			jobId: OUTBOX_FLUSH_JOB_ID,
			kind: OUTBOX_JOB_KIND,
			dueAt: nowMs + delayMs,
			policy: "retry",
		})
		outboxAlarmArmed = true
	}

	const scheduleRecoveryAlarm = async (dueAt: number) => {
		await alarms().schedule({
			jobId: RECOVERY_JOB_ID,
			kind: RECOVERY_JOB_KIND,
			dueAt,
			policy: "retry",
		})
		recoveryAlarmArmed = true
	}

	const cancelRecoveryAlarm = async () => {
		recoveryAlarmArmed = false
		await alarms().cancel(RECOVERY_JOB_ID)
	}

	const syncNonRunningRecoveryAlarm = async (nowMs: number, state: SessionCoreState) => {
		const currentStore = store()
		if (
			state.status === "idle" &&
			isAutoDrainableStopReason(state.lastStopReason) &&
			currentStore.countPendingInputs() > 0
		) {
			await scheduleRecoveryAlarm(nowMs + Math.min(recoveryTickMs, PENDING_DRAIN_RECOVERY_DELAY_MS))
			return
		}
		await cancelRecoveryAlarm()
	}

	const publishEventIfBus = async (sessionId: string, row: SessionEventRow) => {
		if (options.eventBus === undefined) {
			return
		}
		await runEffect(options.eventBus.publish(sessionId, row).pipe(Effect.ignore))
	}

	const invokeRecoveryDriver = async (sessionId: string, workspaceId: string) => {
		if (options.recoveryDriver === undefined) {
			return
		}
		const effect = options.recoveryDriver.recoverSession(sessionId, workspaceId)
		const retained =
			options.waitUntil === undefined
				? effect
				: effect.pipe(Effect.provideService(BackgroundWaitUntil, options.waitUntil))
		await runEffect(retained)
	}

	const sealRecoveryExhausted = async (
		currentStore: SessionStore,
		snapshot: SessionSnapshot,
	): Promise<void> => {
		const { meta, state, details } = snapshot
		const turn = state.turn
		const segment = Math.max(1, details.model_requests_started)
		const openRequestId = details.open_model_request_id
		const pendingConfirmations = currentStore.listPendingToolConfirmations(turn)
		const cancelledIds: Array<string> = []
		for (const call of pendingConfirmations) {
			currentStore.resolveToolConfirmation({ id: call.id, status: "cancelled" })
			cancelledIds.push(call.tool_use_id)
		}
		if (openRequestId !== null) {
			const reqEndRow = await currentStore.appendEvent({
				eventId: submittedSessionEventId(meta.sessionId, `req-end:${turn}:${segment}`),
				turn,
				type: "span.model_request_end",
				payload: {
					type: "span.model_request_end",
					turn,
					request_seq: segment,
					model_request_start_id: openRequestId,
					model_usage: EMPTY_MODEL_USAGE,
					is_error: true,
				},
			})
			await publishEventIfBus(meta.sessionId, reqEndRow)
		}
		const errRow = await currentStore.appendEvent({
			eventId: submittedSessionEventId(meta.sessionId, `err:${turn}:${segment}`),
			turn,
			type: "session.error",
			payload: {
				type: "session.error",
				turn,
				error: {
					type: "recovery_exhausted",
					message: RECOVERY_EXHAUSTED_MESSAGE,
					retry_status: { type: "exhausted" },
				},
			},
		})
		await publishEventIfBus(meta.sessionId, errRow)
		const preExt = decodeSessionExtendedContext(details.system_context_json)
		currentStore.patchDetails({
			open_model_request_id: null,
			interrupted: false,
			paused: false,
		})
		const idleRow = await currentStore.appendEvent({
			eventId: submittedSessionEventId(meta.sessionId, `idle:${turn}:${segment}`),
			turn,
			type: "session.status_idle",
			payload: {
				type: "session.status_idle",
				turn,
				stop_reason: { type: "retries_exhausted" },
				...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
				usage: preExt.turn_usage,
			},
		})
		await publishEventIfBus(meta.sessionId, idleRow)
		const refreshedDetails = currentStore.getDetails()
		const refreshedExt = decodeSessionExtendedContext(refreshedDetails.system_context_json)
		currentStore.patchDetails({
			system_context_json: JSON.stringify({
				...refreshedExt,
				preview: {
					...EMPTY_PREVIEW_STATE,
					stopped_request_id: openRequestId ?? refreshedExt.preview.stopped_request_id,
				},
				turn_completed_at: {
					...(refreshedExt.turn_completed_at ?? {}),
					[String(turn)]: refreshedExt.turn_completed_at?.[String(turn)] ?? idleRow.createdAt,
				},
			}),
		})
	}

	const deliverOutboxItem = async (
		tenantClient: TenantClientService,
		item: SessionOutboxItem,
	): Promise<void> => {
		if (item.kind === "usage_settlement") {
			const payload = decodeSessionUsageSettlementOutboxPayload(item.payloadJson)
			await runEffect(
				tenantClient.forTenant(payload.workspaceId).recordUsageLedgerRow({
					id: payload.requestId,
					workspace_id: payload.workspaceId,
					session_id: payload.sessionId,
					agent_id: payload.agentId,
					model: payload.model,
					input_tokens: payload.inputTokens,
					output_tokens: payload.outputTokens,
					total_tokens: payload.totalTokens,
					cost_micro_usd: payload.costMicroUsd ?? 0,
					occurred_at_ms: payload.settledAt,
				}),
			)
			return
		}
		const payload = decodeSessionStatusSyncOutboxPayload(item.payloadJson)
		await runEffect(
			tenantClient.forTenant(payload.workspaceId).recordListingRows(
				[
					{
						kind: "session",
						id: payload.sessionId,
						workspace_id: payload.workspaceId,
						created_at: payload.syncedAt,
						agent_id: null,
						status: payload.status === "terminated" ? 1 : 0,
						resource_created_at: null,
						resource_name_search: null,
						resource_name_version: null,
						session_agent_version: null,
						session_title_search: null,
						file_name_search: null,
						file_session_id: null,
						deployment_id: null,
						run_trigger: null,
						run_has_error: null,
						run_status: null,
						session_status: payload.status === "paused" ? "idle" : payload.status,
						session_status_seq: payload.syncedAt,
						session_requires_action: payload.status === "paused" ? 1 : 0,
					},
				],
				[],
			),
		)
	}

	const drainTenantOutbox = async (nowMs: number): Promise<OutboxFlushResult> => {
		const currentStore = store()
		if (options.tenants === undefined) {
			return {
				attempted: 0,
				flushed: 0,
				failed: 0,
				stuck: 0,
				remaining: currentStore.countPendingOutbox(),
				maxLagMs: 0,
			}
		}
		const tenantClient = options.tenants
		return currentStore.flushTenantOutbox((item) => deliverOutboxItem(tenantClient, item), nowMs)
	}

	const handleRecoveryTick = async (nowMs: number): Promise<void> => {
		recoveryAlarmArmed = false
		const currentStore = store()
		const snapshot = currentStore.getSnapshot()
		if (snapshot === null) {
			return
		}
		const { meta, state, details } = snapshot
		if (
			details.deleted ||
			details.archived ||
			state.status === "terminated" ||
			state.status === "paused" ||
			details.paused
		) {
			return
		}

		// Case 1: idle with undrained pending inputs (completing isolate crashed before draining).
		if (state.status === "idle") {
			if (!isAutoDrainableStopReason(state.lastStopReason)) {
				return
			}
			const pendingCount = currentStore.countPendingInputs()
			if (pendingCount === 0) {
				return
			}
			await invokeRecoveryDriver(meta.sessionId, meta.tenantId)
			const afterState = currentStore.getState()
			if (afterState.status === "idle" && currentStore.countPendingInputs() > 0) {
				await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
			}
			return
		}

		// status === "running": inspect active run heartbeat.
		const activeRun = currentStore.getActiveRunHeartbeat()
		const lastHeartbeatAt = activeRun?.lastHeartbeatAt ?? meta.updatedAt

		// Case 2: heartbeat is fresh -> healthy isolate, record 0 strikes and reschedule.
		if (nowMs - lastHeartbeatAt < recoveryTickMs) {
			const minDelay = Math.min(1000, recoveryTickMs)
			await scheduleRecoveryAlarm(Math.max(nowMs + minDelay, lastHeartbeatAt + recoveryTickMs))
			return
		}

		// Case 3: heartbeat is stale -> record ONE recovery_strike right here (alarm-only strikes).
		const strike = currentStore.applyAction({ type: "recovery_strike", atMs: nowMs }, nowMs)
		if (strike.failedByRecoveryExhaustion) {
			await sealRecoveryExhausted(currentStore, snapshot)
			if (!outboxAlarmArmed && currentStore.countPendingOutbox() > 0) {
				await scheduleOutboxFlush(nowMs)
			}
			await cancelRecoveryAlarm()
			return
		}

		// Strike 1 or 2: bump heartbeat, reschedule next tick, and drive recovery.
		currentStore.touchActiveRunHeartbeat(nowMs)
		await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
		if (!outboxAlarmArmed && currentStore.countPendingOutbox() > 0) {
			await scheduleOutboxFlush(nowMs)
		}
		await invokeRecoveryDriver(meta.sessionId, meta.tenantId)
	}

	const fireAlarm = async (atMs?: number): Promise<void> => {
		const nowMs = atMs ?? (options.now !== undefined ? options.now() : Date.now())
		const currentAlarms = alarms()
		await currentAlarms.runDue(nowMs, {
			[DELETION_CLEANUP_JOB_KIND]: async () => {
				await executeDeletionCleanup()
			},
			[RECOVERY_JOB_KIND]: async () => {
				await handleRecoveryTick(nowMs)
			},
			[OUTBOX_JOB_KIND]: async () => {
				outboxAlarmArmed = false
				const report = await drainTenantOutbox(nowMs)
				if (report.remaining > 0) {
					await scheduleOutboxFlush(nowMs, OUTBOX_RETRY_DELAY_MS)
				}
			},
		})
	}

	const shape: SessionObjectShape = {
		init: (input) => Effect.sync(() => store().initSession(input)),
		getMeta: () => Effect.sync(() => store().getMeta()),
		getState: () => Effect.sync(() => store().getState()),
		getSnapshot: () => Effect.sync(() => store().getSnapshot()),
		applyAction: (action) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const result = currentStore.applyAction(action, nowMs)
					if (
						result.turnStarted ||
						(action.type === "resume_action" && result.state.status === "running")
					) {
						await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
					} else if (
						result.state.status !== "running" &&
						(recoveryAlarmArmed ||
							action.type === "complete_turn" ||
							action.type === "interrupt_turn" ||
							action.type === "pause_for_action" ||
							action.type === "archive" ||
							result.abortedForRunawaySpend ||
							result.failedByRecoveryExhaustion)
					) {
						await syncNonRunningRecoveryAlarm(nowMs, result.state)
					}
					if (!outboxAlarmArmed && currentStore.countPendingOutbox() > 0) {
						await scheduleOutboxFlush(nowMs)
					}
					return result
				}),
			),
		submitUserInput: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const result = await currentStore.submitUserInput(input, nowMs)
					if (result.status === "started") {
						await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
						if (!outboxAlarmArmed && currentStore.countPendingOutbox() > 0) {
							await scheduleOutboxFlush(nowMs)
						}
					}
					return result
				}),
			),
		listPendingInputs: () => Effect.sync(() => store().listPendingInputs()),
		countPendingInputs: () => Effect.sync(() => store().countPendingInputs()),
		drainPendingInputs: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const result = currentStore.drainPendingInputs(input, nowMs)
					if (result.claimed) {
						await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
						if (!outboxAlarmArmed && currentStore.countPendingOutbox() > 0) {
							await scheduleOutboxFlush(nowMs)
						}
					}
					return result
				}),
			),
		heartbeatRun: (runId) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.sync(() => store().heartbeatRun(runId, nowMs)),
			),
		appendEvent: (input) => Effect.promise(() => store().appendEvent(input)),
		listEvents: (opts) => Effect.sync(() => store().listEvents(opts)),
		getLatestSeq: () => Effect.sync(() => store().getLatestSeq()),
		recordStep: (input) => Effect.promise(() => store().recordStep(input)),
		rebuildSeedForContainer: (maxRecentSteps) =>
			Effect.sync(() => store().rebuildSeedForContainer(maxRecentSteps)),
		exportForkSnapshot: (atSeq) => Effect.sync(() => store().exportForkSnapshot(atSeq)),
		importForkEvents: (events, headCommitId) =>
			Effect.sync(() => store().importForkEvents(events, headCommitId)),
		registerChild: (input) => Effect.sync(() => store().registerChild(input)),
		settleChild: (childSessionId, status) =>
			Effect.sync(() => store().settleChild(childSessionId, status)),
		listChildren: () => Effect.sync(() => store().listChildren()),
		receiveTenantBudgetStop: () =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const result = currentStore.applyAction({ type: "tenant_budget_stop" }, nowMs)
					if (result.abortedForRunawaySpend || recoveryAlarmArmed) {
						await syncNonRunningRecoveryAlarm(nowMs, result.state)
					}
					if (!outboxAlarmArmed && currentStore.countPendingOutbox() > 0) {
						await scheduleOutboxFlush(nowMs)
					}
					return result
				}),
			),
		getDetails: () => Effect.sync(() => store().getDetails()),
		patchDetails: (patch) => Effect.sync(() => store().patchDetails(patch)),
		putToolConfirmation: (input) => Effect.sync(() => store().putToolConfirmation(input)),
		getToolConfirmation: (id) => Effect.sync(() => store().getToolConfirmation(id)),
		resolveToolConfirmation: (input) => Effect.sync(() => store().resolveToolConfirmation(input)),
		listPendingToolConfirmations: (turn) =>
			Effect.sync(() => store().listPendingToolConfirmations(turn)),
		putSessionOutputs: (input) => Effect.sync(() => store().putSessionOutputs(input)),
		getSessionOutputs: (turn) => Effect.sync(() => store().getSessionOutputs(turn)),
		listSessionOutputs: (opts) => Effect.sync(() => store().listSessionOutputs(opts)),
		beginModelRequest: (input) => Effect.sync(() => store().beginModelRequest(input)),
		settleModelRequest: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const result = currentStore.settleModelRequest(input)
					if (!outboxAlarmArmed && currentStore.countPendingOutbox() > 0) {
						await scheduleOutboxFlush(nowMs)
					}
					return result
				}),
			),
		getModelRequest: (requestId) => Effect.sync(() => store().getModelRequest(requestId)),
		listModelRequests: (opts) => Effect.sync(() => store().listModelRequests(opts)),
		getUsageSummary: () => Effect.sync(() => store().getUsageSummary()),
		claimIdempotency: (input) => Effect.sync(() => store().claimIdempotency(input)),
		flushTenantOutbox: () =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(() => drainTenantOutbox(nowMs)),
			),
		pendingOutboxCount: () => Effect.sync(() => store().countPendingOutbox()),
		beginDeletion: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const result = store().beginDeletion(input, nowMs)
					if (result.status === "not_found") {
						return result
					}
					outboxAlarmArmed = false
					recoveryAlarmArmed = false
					// Schedule durable deletion cleanup BEFORE cancelling older jobs so the platform alarm never drops.
					await alarms().schedule({
						jobId: DELETION_CLEANUP_JOB_ID,
						kind: DELETION_CLEANUP_JOB_KIND,
						dueAt: nowMs,
						policy: "retry",
					})
					await alarms().cancel(OUTBOX_FLUSH_JOB_ID)
					await alarms().cancel(RECOVERY_JOB_ID)
					return result
				}),
			),
		driveDeletionCleanup: () => Effect.promise(() => executeDeletionCleanup()),
		erase: () =>
			Effect.promise(async () => {
				outboxAlarmArmed = false
				recoveryAlarmArmed = false
				store().eraseAll()
				if (options.alarmPlatform.deleteAlarm !== undefined) {
					await options.alarmPlatform.deleteAlarm()
				}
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

/** Durable Object binding for authoritative per-session state, events, and step journals. */
export class SessionDO extends Cloudflare.DurableObject<SessionDO, SessionObjectShape>()(
	"SessionDO",
) {}

/** Live `SessionDO` Durable Object implementation backed by SQLite, R2 spillover, and tenant outbox delivery. */
export const SessionDOLive = SessionDO.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
			const tenants = Option.getOrUndefined(yield* Effect.serviceOption(TenantClient))
			const repos = Option.getOrUndefined(yield* Effect.serviceOption(RepoClient))
			const recoveryDriver = Option.getOrUndefined(
				yield* Effect.serviceOption(SessionRecoveryDriver),
			)
			const deletionDriver = Option.getOrUndefined(
				yield* Effect.serviceOption(SessionDeletionDriver),
			)
			const eventBus = Option.getOrUndefined(yield* Effect.serviceOption(SessionEventBus))
			const recoveryTickMs = yield* SessionRecoveryTickMs
			return {
				state,
				bucket,
				tenants,
				repos,
				recoveryDriver,
				deletionDriver,
				eventBus,
				recoveryTickMs,
			}
		}),
		({ state, bucket, tenants, repos, recoveryDriver, deletionDriver, eventBus, recoveryTickMs }) =>
			Effect.gen(function* () {
				const runtime = yield* RuntimeContext
				const runWith = Effect.runPromiseWith(yield* Effect.context<never>())
				const telemetry = yield* readTurnTelemetryReporter
				const { storage } = state.raw
				const sql = wrapDurableObjectSql(
					instrumentDurableObjectSql("SessionDO", storage, telemetry, (p) =>
						state.raw.waitUntil(p),
					),
				)

				const controller = makeSessionObjectController({
					sql,
					alarmPlatform: {
						setAlarm: (at) => storage.setAlarm(at),
						deleteAlarm: () => storage.deleteAlarm(),
					},
					spillover: {
						put: (key, bytes) =>
							runWith(
								bucket
									.put(key, bytes)
									.pipe(Effect.provideService(RuntimeContext, runtime), Effect.asVoid),
							),
						get: (key) =>
							runWith(
								Effect.gen(function* () {
									const obj = yield* bucket.get(key)
									return obj === null ? null : yield* obj.bytes()
								}).pipe(Effect.provideService(RuntimeContext, runtime)),
							),
						list: ({ prefix, cursor, limit }) =>
							runWith(
								bucket
									.list({
										prefix,
										...(cursor === undefined ? {} : { cursor }),
										...(limit === undefined ? {} : { limit }),
									})
									.pipe(
										Effect.map((page) =>
											page.truncated
												? {
														keys: page.objects.map((object) => object.key),
														truncated: true as const,
														cursor: page.cursor,
													}
												: {
														keys: page.objects.map((object) => object.key),
														truncated: false as const,
													},
										),
										Effect.provideService(RuntimeContext, runtime),
									),
							),
						deleteMany: (keys) =>
							keys.length === 0
								? Promise.resolve()
								: runWith(
										bucket.delete([...keys]).pipe(Effect.provideService(RuntimeContext, runtime)),
									),
					},
					...(tenants === undefined ? {} : { tenants }),
					...(repos === undefined ? {} : { repos }),
					...(recoveryDriver === undefined ? {} : { recoveryDriver }),
					...(deletionDriver === undefined ? {} : { deletionDriver }),
					...(eventBus === undefined ? {} : { eventBus }),
					recoveryTickMs,
					waitUntil: (p) => state.raw.waitUntil(p),
					runEffect: runWith,
				})

				const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(() => controller.fireAlarm(nowMs)),
					)

				return {
					alarm,
					init: controller.init,
					getMeta: controller.getMeta,
					getState: controller.getState,
					getSnapshot: controller.getSnapshot,
					applyAction: controller.applyAction,
					submitUserInput: controller.submitUserInput,
					listPendingInputs: controller.listPendingInputs,
					countPendingInputs: controller.countPendingInputs,
					drainPendingInputs: controller.drainPendingInputs,
					heartbeatRun: controller.heartbeatRun,
					appendEvent: controller.appendEvent,
					listEvents: controller.listEvents,
					getLatestSeq: controller.getLatestSeq,
					recordStep: controller.recordStep,
					rebuildSeedForContainer: controller.rebuildSeedForContainer,
					exportForkSnapshot: controller.exportForkSnapshot,
					importForkEvents: controller.importForkEvents,
					registerChild: controller.registerChild,
					settleChild: controller.settleChild,
					listChildren: controller.listChildren,
					receiveTenantBudgetStop: controller.receiveTenantBudgetStop,
					getDetails: controller.getDetails,
					patchDetails: controller.patchDetails,
					putToolConfirmation: controller.putToolConfirmation,
					getToolConfirmation: controller.getToolConfirmation,
					resolveToolConfirmation: controller.resolveToolConfirmation,
					listPendingToolConfirmations: controller.listPendingToolConfirmations,
					putSessionOutputs: controller.putSessionOutputs,
					getSessionOutputs: controller.getSessionOutputs,
					listSessionOutputs: controller.listSessionOutputs,
					beginModelRequest: controller.beginModelRequest,
					settleModelRequest: controller.settleModelRequest,
					getModelRequest: controller.getModelRequest,
					listModelRequests: controller.listModelRequests,
					getUsageSummary: controller.getUsageSummary,
					claimIdempotency: controller.claimIdempotency,
					flushTenantOutbox: controller.flushTenantOutbox,
					pendingOutboxCount: controller.pendingOutboxCount,
					beginDeletion: controller.beginDeletion,
					driveDeletionCleanup: controller.driveDeletionCleanup,
					erase: controller.erase,
				} satisfies SessionObjectShape & Cloudflare.DurableObjectShape
			}),
	),
)
