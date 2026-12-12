import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ArtifactBucket } from "../Artifacts/ArtifactStore.ts"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import { instrumentDurableObjectSql, readTurnTelemetryReporter } from "../Sqlite/TurnTelemetry.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "./SessionState.ts"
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
	ChildSessionRecord,
	OutboxFlushResult,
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
	SessionStore,
	SessionToolConfirmationRecord,
	SessionUsageSummaryRecord,
} from "./SessionStore.ts"
import {
	RECOVERY_JOB_KIND,
	SessionTurnRecovery,
	syncTurnRecoveryAlarm,
} from "./SessionTurnRecovery.ts"

const OUTBOX_FLUSH_JOB_ID = "session:tenant-outbox-flush"
const OUTBOX_JOB_KIND = "session_tenant_outbox"
const OUTBOX_INITIAL_DELAY_MS = 3000
const OUTBOX_RETRY_DELAY_MS = 5000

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
	/** Called by the runner while it executes a turn, more often than the recovery interval. */
	readonly keepTurnAlive: () => Effect.Effect<void>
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
	readonly erase: () => Effect.Effect<void>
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
			const recovery = Option.getOrUndefined(yield* Effect.serviceOption(SessionTurnRecovery))
			return { state, bucket, tenants, recovery }
		}),
		({ state, bucket, tenants, recovery }) =>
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

				let storeInstance: SessionStore | undefined
				let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined
				let outboxAlarmArmed = false
				// Unknown until this instance first syncs the recovery job with the stored status.
				let recoveryArmed: boolean | undefined
				// When the runner last reported. Kept in memory so a report writes no row.
				let turnReportedAt: number | undefined
				// Whether the recovery job is the only alarm job, so a report may move the alarm past
				// its due time. Undefined until the next report reads it.
				let recoveryOnlyJob: boolean | undefined

				const store = () =>
					(storeInstance ??= makeSessionStore(sql, {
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
						},
					}))

				const alarms = () =>
					(alarmsInstance ??= makeAlarmJobs(sql, {
						setAlarm: (at) => storage.setAlarm(at),
						deleteAlarm: () => storage.deleteAlarm(),
					}))

				const syncRecoveryAlarm = async (status: SessionCoreState["status"], nowMs: number) => {
					const running = status === "running"
					if (recoveryArmed === running) {
						return
					}
					await syncTurnRecoveryAlarm(alarms(), status, nowMs)
					recoveryArmed = running
					recoveryOnlyJob = undefined
					turnReportedAt = running ? nowMs : undefined
				}

				const keepTurnAlive = async (nowMs: number) => {
					if (recoveryArmed === false) {
						return
					}
					if (recoveryArmed === undefined) {
						// A new instance does not know what is scheduled: read it once.
						await syncRecoveryAlarm(store().getState().status, nowMs)
						return
					}
					turnReportedAt = nowMs
					recoveryOnlyJob ??= alarms().list(2).length === 1
					if (recoveryOnlyJob) {
						await storage.setAlarm(nowMs + RECOVERY_TICK_INTERVAL_MS)
					}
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
					recoveryOnlyJob = false
				}

				const deliverOutboxItem = async (
					tenantClient: TenantClientService,
					item: SessionOutboxItem,
				): Promise<void> => {
					if (item.kind === "usage_settlement") {
						const payload = decodeSessionUsageSettlementOutboxPayload(item.payloadJson)
						await runWith(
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
					await runWith(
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
									session_status: payload.status,
									session_status_seq: payload.syncedAt,
									session_requires_action: null,
								},
							],
							[],
						),
					)
				}

				const drainTenantOutbox = async (nowMs: number): Promise<OutboxFlushResult> => {
					const currentStore = store()
					if (tenants === undefined) {
						return {
							attempted: 0,
							flushed: 0,
							failed: 0,
							stuck: 0,
							remaining: currentStore.countPendingOutbox(),
							maxLagMs: 0,
						}
					}
					return currentStore.flushTenantOutbox((item) => deliverOutboxItem(tenants, item), nowMs)
				}

				const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(async () => {
							const currentAlarms = alarms()
							await currentAlarms.runDue(nowMs, {
								[RECOVERY_JOB_KIND]: async () => {
									const current = store()
									if (recovery === undefined || current.getState().status !== "running") {
										recoveryArmed = undefined
										return
									}
									// The alarm also fires for other jobs: a runner that reported within the
									// interval is alive, and the job moves to one interval after its report.
									const alive =
										turnReportedAt !== undefined &&
										nowMs - turnReportedAt < RECOVERY_TICK_INTERVAL_MS
									// Re-arm before recovering, so a recovery that dies with this object is retried.
									await syncTurnRecoveryAlarm(
										currentAlarms,
										"running",
										alive && turnReportedAt !== undefined ? turnReportedAt : nowMs,
									)
									recoveryArmed = true
									if (alive) {
										return
									}
									const meta = current.getMeta()
									await runWith(recovery.recover(meta.sessionId, meta.tenantId))
								},
								[OUTBOX_JOB_KIND]: async () => {
									outboxAlarmArmed = false
									const report = await drainTenantOutbox(nowMs)
									if (report.remaining > 0) {
										await scheduleOutboxFlush(nowMs, OUTBOX_RETRY_DELAY_MS)
									} else {
										recoveryOnlyJob = undefined
									}
								},
							})
						}),
					)

				return {
					alarm,
					init: (input) => Effect.sync(() => store().initSession(input)),
					getMeta: () => Effect.sync(() => store().getMeta()),
					getState: () => Effect.sync(() => store().getState()),
					getSnapshot: () => Effect.sync(() => store().getSnapshot()),
					applyAction: (action) =>
						Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
							Effect.promise(async () => {
								const currentStore = store()
								const result = currentStore.applyAction(action)
								await syncRecoveryAlarm(result.state.status, nowMs)
								if (!outboxAlarmArmed && currentStore.countPendingOutbox() > 0) {
									await scheduleOutboxFlush(nowMs)
								}
								return result
							}),
						),
					keepTurnAlive: () =>
						Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
							Effect.promise(() => keepTurnAlive(nowMs)),
						),
					appendEvent: (input) => Effect.promise(() => store().appendEvent(input)),
					listEvents: (options) => Effect.sync(() => store().listEvents(options)),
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
						Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
							Effect.promise(async () => {
								const result = store().applyAction({ type: "tenant_budget_stop" })
								await syncRecoveryAlarm(result.state.status, nowMs)
								return result
							}),
						),
					getDetails: () => Effect.sync(() => store().getDetails()),
					patchDetails: (patch) => Effect.sync(() => store().patchDetails(patch)),
					putToolConfirmation: (input) => Effect.sync(() => store().putToolConfirmation(input)),
					getToolConfirmation: (id) => Effect.sync(() => store().getToolConfirmation(id)),
					resolveToolConfirmation: (input) =>
						Effect.sync(() => store().resolveToolConfirmation(input)),
					listPendingToolConfirmations: (turn) =>
						Effect.sync(() => store().listPendingToolConfirmations(turn)),
					putSessionOutputs: (input) => Effect.sync(() => store().putSessionOutputs(input)),
					getSessionOutputs: (turn) => Effect.sync(() => store().getSessionOutputs(turn)),
					listSessionOutputs: (options) => Effect.sync(() => store().listSessionOutputs(options)),
					beginModelRequest: (input) => Effect.sync(() => store().beginModelRequest(input)),
					settleModelRequest: (input) =>
						Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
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
					listModelRequests: (options) => Effect.sync(() => store().listModelRequests(options)),
					getUsageSummary: () => Effect.sync(() => store().getUsageSummary()),
					claimIdempotency: (input) => Effect.sync(() => store().claimIdempotency(input)),
					flushTenantOutbox: () =>
						Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
							Effect.promise(() => drainTenantOutbox(nowMs)),
						),
					pendingOutboxCount: () => Effect.sync(() => store().countPendingOutbox()),
					erase: () =>
						Effect.promise(async () => {
							outboxAlarmArmed = false
							recoveryArmed = undefined
							store().eraseAll()
							await storage.deleteAlarm()
						}),
				} satisfies SessionObjectShape & Cloudflare.DurableObjectShape
			}),
	),
)
