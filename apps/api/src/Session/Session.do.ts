import { sha256Hex } from "../Sha256Hex.ts"
import { MetricWriter } from "../MetricWriter.ts"
import { LAST_WAKE, MAX_PROCESS_WAKES, isProcessWake } from "./ProcessWakeLimit.ts"
import { observeDatabase } from "../Sqlite/DatabasePressure.ts"
import { deliverTrace, queueTraces } from "./TraceOutbox.ts"
import { scoreRunGoals } from "./RunGoals.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { automationRunPosition } from "@checkfu/domain/Automation"
import { DELETED } from "@checkfu/domain/Listing"
import { Harness, OutputsSaver, SessionId, toolConfirmationId } from "@checkfu/domain/Session"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { MAX_SCHEDULED_USER_MESSAGES } from "@checkfu/sdk/Limits"
import { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import { ArtifactBucket } from "../Artifacts/ArtifactBucket.ts"
import { EvalSettlement, isLastEvalTry } from "../Evals/EvalSettlement.ts"
import { BackgroundWaitUntil } from "../CloudflareWaitUntil.ts"
import { ConnectionExecutor } from "../Connection/CredentialCustody.ts"
import type { ConnectionExecutorService } from "../Connection/CredentialCustody.ts"
import type { ToolUrlAnswer } from "../Connection/ToolUrlCall.ts"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import type { ProviderCredentialAdminCalls } from "../Connection/ProviderCredentialRegistry.ts"
import { FileStore } from "../Files/FileStore.ts"
import { ResourceEvents } from "../ResourceEvents.ts"
import type { FileStoreService } from "../Files/FileStore.ts"
import { OutputsSaverLive } from "../Files/OutputsSaverLive.ts"
import { SessionHarnessLive } from "../Harness/SessionHarness.ts"
import { TurnExecutor } from "../Harness/TurnExecutor.ts"
import type { TurnExecutorService } from "../Harness/TurnExecutor.ts"
import { Metrics, deliveryObservations } from "../Metrics.ts"
import type { MetricsService } from "../Metrics.ts"
import { RepoClient } from "../Repo/RepoClient.ts"
import type { RepoClientService } from "../Repo/RepoClient.ts"
import { lifecycleBoundary } from "../LifecycleBoundary.ts"
import { makeAlarmJobs, saveAlarmJob } from "../Sqlite/AlarmJobs.ts"
import { makeObjectAlarms } from "../Sqlite/ObjectAlarms.ts"
import { OUTBOX_STUCK_ATTEMPTS } from "../Sqlite/Outbox.ts"
import type { AlarmPlatformPort } from "../Sqlite/AlarmJobs.ts"
import { rowNumber, rowString, sqlOne, wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import {
	TurnTelemetryCaller,
	instrumentDurableObjectSql,
	readTurnTelemetryReporter,
} from "../Sqlite/TurnTelemetry.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type { TenantListingEntry } from "../Tenant/TenantStore.ts"
import { publishBudgetAlerts } from "../Webhooks/BudgetAlerts.ts"
import { PreloadedWebhookFirstPage, WebhookFirstPageUsed } from "../Webhooks/WebhookEventsLive.ts"
import type { PreloadedWebhookFirstPageValue } from "../Webhooks/WebhookEventsLive.ts"
import { AutomationClient, runBudgetStanding } from "../Workflow/AutomationClient.ts"
import type { AutomationClientService } from "../Workflow/AutomationClient.ts"
import { TraceTransport } from "../Webhooks/TraceTransport.ts"
import { SessionWorkspaces } from "../Workspace/SessionWorkspaces.ts"
import { makeSessionClient, SessionClient } from "./SessionClient.ts"
import type { SessionClientService } from "./SessionClient.ts"
import { SessionDO } from "./SessionDoDef.ts"
import type { SessionObjectShape } from "./SessionDoDef.ts"
import { SessionEventBus, makeSessionEventBus } from "./SessionEventBus.ts"
import { automationOutcomeOf } from "./SessionRunStatus.ts"
import type {
	SessionEventBusOptions,
	SessionEventBusService,
	SessionEventStreamChunk,
} from "./SessionEventBus.ts"
import { publishSessionTo, sessionWebhookEvent } from "./SessionPublication.ts"
import { makeSessionRunner } from "./SessionRunner.ts"
import { archiveSubagentsOf, archiveWithSubagents } from "./SubagentArchive.ts"
import type { SessionRunnerService } from "./SessionRunner.ts"
import { decodeSessionExtendedContext, decodeSessionRuntimeJson } from "./SessionSnapshotCodec.ts"
import {
	acceptsModelRequest,
	RECOVERY_TICK_INTERVAL_MS,
	SessionRecoveryTickMs,
	isAutoDrainableStopReason,
} from "./SessionState.ts"
import type { SessionCoreState } from "./SessionState.ts"
import { sessionDepCacheArchiveKey, sessionDepCachePrefix } from "./SessionDepCache.ts"
import {
	decodeSessionStatusSyncOutboxPayload,
	decodeSessionTimeUsageOutboxPayload,
	decodeIdleWebhook,
	decodeOutputsWebhook,
	decodeEvalSettlementOutboxPayload,
	decodeSessionRunSummaryOutboxPayload,
	decodeSessionUsageSettlementOutboxPayload,
	keptRunBudgetReport,
	makeSessionStore,
	sessionSpilloverPrefix,
} from "./SessionStore.ts"
import type {
	BeginDeletionResult,
	OutboxFlushResult,
	SessionDeletionMarker,
	SessionEventRow,
	SessionOutboxItem,
	SessionRunSummaryOutboxPayload,
	SessionSnapshot,
	SessionSpilloverR2Port,
	SessionStore,
	SessionTerminatedEvent,
} from "./SessionStore.ts"
import { withObjectLogs } from "../ObjectLogs.ts"

export { SessionDO } from "./SessionDoDef.ts"
export type { SessionObjectShape } from "./SessionDoDef.ts"

/** Stable `alarm_jobs.job_id` for a session's autonomous recovery tick alarm. */
export const RECOVERY_JOB_ID = "session:recovery-tick"
/** Stable `alarm_jobs.kind` for a session's autonomous recovery tick alarm. */
export const RECOVERY_JOB_KIND = "session_recovery_tick"
/** Stable `alarm_jobs.job_id` for a session's durable deletion cleanup alarm. */
export const DELETION_CLEANUP_JOB_ID = "session:deletion-cleanup"
/** Stable `alarm_jobs.kind` for a session's durable deletion cleanup alarm. */
export const DELETION_CLEANUP_JOB_KIND = "session_deletion_cleanup"
/** Stable `alarm_jobs.job_id` for stopping an archived session's turn and discarding its workspace. */
const ARCHIVE_TEARDOWN_JOB_ID = "session:archive-teardown"
/** Stable `alarm_jobs.kind` for stopping an archived session's turn and discarding its workspace. */
const ARCHIVE_TEARDOWN_JOB_KIND = "session_archive_teardown"
const ADMISSION_JOB_ID = "session:admission-wait"
const ADMISSION_JOB_KIND = "session_admission_wait"
const ACTION_EXPIRY_JOB_ID = "session:action-expiry"
const ACTION_EXPIRY_JOB_KIND = "session_action_expiry"
const ARCHIVE_JOB_KIND = "session_archive"
const TOOL_URL_JOB_KIND = "session_tool_url"
const toolUrlJobId = (id: string) => `session:tool-url:${id}`
const SCHEDULED_INPUT_JOB_KIND = "session_scheduled_input"
const scheduledInputJobId = (id: string) => `session:scheduled-input:${id}`
const ScheduledInputJob = Schema.Struct({ input_id: Schema.String })
const decodeScheduledInputJob = Schema.decodeUnknownOption(Schema.fromJsonString(ScheduledInputJob))
const TOOL_URL_DEADLINE_MS = 120_000
const TOOL_URL_CUT_OFF =
	"The call to the tool's URL was cut off before it answered. It may have taken effect."
const TOOL_URL_UNAVAILABLE = "This deployment cannot call a custom tool's URL."

const callbackToken = (): string =>
	`tcb_${Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`
/** Stable `alarm_jobs.job_id` for finishing or undoing a session that is not yet published. */
const CREATION_JOB_ID = "session:creation"
/** Stable `alarm_jobs.kind` for finishing or undoing a session that is not yet published. */
const CREATION_JOB_KIND = "session_creation"
// An operation still running in this isolate finishes its own teardown; its alarm job waits this
// long before taking over, and takes over at once in an isolate that never saw the operation.
const INLINE_TEARDOWN_HOLD_MS = 120_000
// How long an archive waits for its teardown before answering; a slower one, such as a machine no
// runner is polling to remove, goes on here and under the archive alarm.
const ARCHIVE_TEARDOWN_WAIT = Duration.seconds(2)
const INLINE_RECHECK_MS = 5000

const OUTBOX_FLUSH_JOB_ID = "session:tenant-outbox-flush"
const OUTBOX_JOB_KIND = "session_tenant_outbox"
const OUTBOX_INITIAL_DELAY_MS = 3000
const OUTBOX_RETRY_DELAY_MS = 5000
/** Well inside the outbox claim, so a send that hangs is over before another one starts. */
const IDLE_WEBHOOK_TIMEOUT = "10 seconds"
/** How long a deletion waits for the session's records to be delivered before it erases the session. */
const DELETION_DELIVERY_WAIT = "2 seconds"

const outboxJob = (dueAt: number) => ({
	jobId: OUTBOX_FLUSH_JOB_ID,
	kind: OUTBOX_JOB_KIND,
	dueAt,
	policy: "retry" as const,
})

const PENDING_DRAIN_RECOVERY_DELAY_MS = 5000
/** The longest a waiting message goes unlooked at in a paused workspace, so also its delay after the resume. */
const PAUSED_LOOK_MAX_MS = 2 * 60_000
const AUTOMATION_PAGE_LIMIT = 32
const R2_DELETE_BATCH_LIMIT = 1000
const deleteR2Page = async (r2: SessionSpilloverR2Port, prefix: string) => {
	if (r2.list === undefined || r2.deleteMany === undefined) {
		return true
	}
	const page = await r2.list({ prefix, limit: R2_DELETE_BATCH_LIMIT })
	if (
		page.keys.length > R2_DELETE_BATCH_LIMIT ||
		page.keys.some((key) => !key.startsWith(prefix))
	) {
		throw new Error("Unexpected Session deletion page")
	}
	if (page.keys.length > 0) {
		await r2.deleteMany(page.keys)
	}
	return !page.truncated
}

/** Service interface invoked by `SessionDO` alarms to resume stale runs or drain pending inputs. */
export interface SessionRecoveryDriverService {
	readonly recoverSession: (sessionId: string, workspaceId: string) => Effect.Effect<void>
}

/** Harness calls a session's archive and deletion alarms make; each is idempotent and retried until it succeeds. */
export type SessionTeardownService = Pick<
	Harness["Service"],
	"interrupt" | "eraseSession" | "discardWorkspace"
>

const ArchiveTeardownPayload = Schema.Struct({
	turn: Schema.Int,
	interrupt: Schema.Boolean,
	runtime_json: Schema.NullOr(Schema.String),
	// The archive's `session.status_terminated` webhook is still to be delivered.
	webhook_pending: Schema.Boolean,
})
const decodeArchiveTeardownPayload = Schema.decodeUnknownSync(
	Schema.fromJsonString(ArchiveTeardownPayload),
)
// A new session is erased until all of it is written. A fork is undone until its events are in; a session past that point is published.
const CreationPayload = Schema.Struct({
	mode: Schema.Literals(["open", "fork", "publish"]),
	/** The call that is opening the session. */
	opener: Schema.optionalKey(Schema.String),
})
const decodeCreationPayload = Schema.decodeUnknownSync(Schema.fromJsonString(CreationPayload))
// A session waiting for a running slot asks the workspace again this often until its wait ends.
const ADMISSION_POLL_MS = 2000
const decodeAdmissionJob = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ expires_at: Schema.Finite })),
)
const decodeToolUrlJob = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ id: Schema.String, tool_use_id: Schema.String })),
)
const DeletionRequestPayload = Schema.Struct({ workspace_id: Schema.String })
const decodeDeletionRequestPayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(DeletionRequestPayload),
)

/** Configuration accepted by `makeSessionObjectController` for live `SessionDO` instances and tests. */
export interface SessionObjectControllerOptions {
	readonly evalSettlement?: EvalSettlement["Service"]
	readonly sql: DoSql
	readonly alarmPlatform: AlarmPlatformPort
	readonly now?: () => number
	readonly spillover?: SessionSpilloverR2Port
	readonly tenants?: TenantClientService
	readonly repos?: RepoClientService
	readonly sessionClient?: SessionClientService
	readonly fileStore?: FileStoreService
	readonly webhookEvents?: WebhookEvents["Service"]
	readonly resourceEvents?: ResourceEvents["Service"]
	readonly automations?: AutomationClientService
	readonly turnExecutor?: TurnExecutorService
	readonly traces?: TraceTransport["Service"]
	readonly workspaces?: SessionWorkspaces["Service"]
	readonly connections?: ConnectionExecutorService
	readonly providerCredentialRegistry?: ProviderCredentialAdminCalls | null
	readonly metrics?: MetricsService
	readonly digest?: Digest.Digest["Service"]
	readonly random?: SecureRandom.SecureRandom["Service"]
	readonly harness?: Harness["Service"]
	readonly recoveryDriver?: SessionRecoveryDriverService
	/** Runs a waiting session's admission where turns run, when that is not this object's own runner. */
	readonly admissionRunner?: Pick<SessionRunnerService, "admitQueued" | "expireAdmission">
	readonly teardown?: SessionTeardownService
	readonly eventBus?: SessionEventBusService
	readonly eventBusOptions?: SessionEventBusOptions
	readonly recoveryTickMs?: number
	readonly waitUntil?: (promise: Promise<unknown>) => void
	readonly runEffect?: <A>(effect: Effect.Effect<A>) => Promise<A>
}

/** Controller exposing `SessionObjectShape` plus direct alarm execution and store access. */
export type SessionObjectController = SessionObjectShape & {
	readonly resume: (nowMs: number) => Promise<void>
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

	const instanceScope = Scope.makeUnsafe()
	const localBus = makeSessionEventBus(options.eventBusOptions)
	const inDoEventBus: SessionEventBusService = {
		publish: () => Effect.void,
		open: localBus.open,
		subscribe: localBus.subscribe,
	}
	const inDoRunnerLock = Semaphore.makeUnsafe(1)

	let storeInstance: SessionStore | undefined
	let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined
	let inDoRunnerInstance: SessionRunnerService | undefined
	let localSessionId: string | undefined
	let outboxDueAt: number | null = null
	// Set when a turn took its workspace's last running slot: its end is synced at once, so the slot frees.
	let expediteTurnEnd = false
	let recoveryAlarmArmed = false
	let activeDeletionCleanup: Promise<boolean> | undefined

	const store = () =>
		(storeInstance ??= makeSessionStore(options.sql, {
			...(options.spillover === undefined ? {} : { spillover: options.spillover }),
			...(options.now === undefined ? {} : { now: options.now }),
			awaitingAdmission,
		}))

	const alarms = () => (alarmsInstance ??= makeAlarmJobs(options.sql, options.alarmPlatform))

	let teardownInstance: SessionTeardownService | null | undefined
	const getTeardown = (): Effect.Effect<SessionTeardownService | null> =>
		Effect.suspend(() => {
			if (teardownInstance !== undefined) {
				return Effect.succeed(teardownInstance)
			}
			if (options.teardown !== undefined) {
				teardownInstance = options.teardown
				return Effect.succeed(teardownInstance)
			}
			const workspaces = options.workspaces
			const fromWorkspaces: SessionTeardownService | null =
				workspaces === undefined
					? null
					: {
							interrupt: ({ session_id, turn }) =>
								Effect.orDie(workspaces.interruptWorkspace(session_id, { turn })),
							eraseSession: () => Effect.void,
							discardWorkspace: ({ session_id }) =>
								Effect.orDie(workspaces.discardWorkspace(session_id)),
						}
			const built =
				options.tenants === undefined ? Effect.undefined : getInDoHarness(options.tenants)
			return Effect.map(built, (harness) => {
				teardownInstance = harness ?? fromWorkspaces
				return teardownInstance
			})
		})

	const runTeardown = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
		runEffect(Effect.orDie(effect).pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO")))

	const inlineHolds = new Map<string, number>()
	const holdForInline = (jobId: string, nowMs: number) => {
		inlineHolds.set(jobId, nowMs + INLINE_TEARDOWN_HOLD_MS)
	}
	// Puts off a job this isolate is still finishing inline, and says whether it did. It checks back
	// every few seconds, so a process killed mid-operation leaves the job due soon, not at hold end.
	const deferToInline = async (jobId: string, kind: string, payload: unknown, nowMs: number) => {
		const heldUntil = inlineHolds.get(jobId)
		if (heldUntil === undefined || heldUntil <= nowMs) {
			inlineHolds.delete(jobId)
			return false
		}
		await alarms().schedule({
			jobId,
			kind,
			dueAt: Math.min(heldUntil, nowMs + INLINE_RECHECK_MS),
			payload,
			policy: "retry",
		})
		return true
	}

	const pendingArchiveTeardown = () => {
		const job = alarms()
			.list()
			.find((candidate) => candidate.jobId === ARCHIVE_TEARDOWN_JOB_ID)
		return job === undefined ? undefined : decodeArchiveTeardownPayload(job.payloadJson)
	}

	const getSnapshot = () => {
		const snapshot = store().getSnapshot()
		return snapshot?.details.archived === true && pendingArchiveTeardown() !== undefined
			? { ...snapshot, details: { ...snapshot.details, stopping: true as const } }
			: snapshot
	}

	const publishTerminatedWebhook = async (
		workspaceId: string,
		sessionId: string,
		event: SessionTerminatedEvent | null,
	) => {
		if (options.webhookEvents !== undefined && event !== null) {
			await runTeardown(
				options.webhookEvents.publish(
					sessionWebhookEvent(workspaceId, sessionId, event, "session.status_terminated"),
				),
			)
		}
	}

	const runArchiveTeardown = async (): Promise<boolean> => {
		const payload = pendingArchiveTeardown()
		const snapshot = store().getSnapshot()
		if (payload === undefined || snapshot === null) {
			return false
		}
		const sessionId = SessionId.make(snapshot.meta.sessionId)
		if (payload.webhook_pending) {
			await publishTerminatedWebhook(
				snapshot.meta.tenantId,
				sessionId,
				store().latestTerminatedEvent(),
			)
		}
		const teardown = await runEffect(getTeardown())
		if (teardown !== null) {
			if (payload.interrupt) {
				const runtime = decodeSessionRuntimeJson(payload.runtime_json)
				await runTeardown(lifecycleBoundary("archive.interrupt", sessionId))
				await runTeardown(
					teardown.interrupt({
						session_id: sessionId,
						turn: payload.turn,
						...(runtime === undefined ? {} : { runtime }),
					}),
				)
			}
			await runTeardown(lifecycleBoundary("archive.discard", sessionId))
			await runTeardown(teardown.discardWorkspace({ session_id: sessionId }))
		}
		inlineHolds.delete(ARCHIVE_TEARDOWN_JOB_ID)
		await alarms().cancel(ARCHIVE_TEARDOWN_JOB_ID)
		return true
	}

	let activeArchiveTeardown: Promise<boolean> | undefined
	const executeArchiveTeardown = (): Promise<boolean> => {
		if (activeArchiveTeardown !== undefined) {
			return activeArchiveTeardown
		}
		const run = runArchiveTeardown().finally(() => {
			if (activeArchiveTeardown === run) {
				activeArchiveTeardown = undefined
			}
		})
		activeArchiveTeardown = run
		return run
	}

	const startDeletion = async (
		input: { readonly workspaceId?: string; readonly retireId?: boolean } | undefined,
		nowMs: number,
	): Promise<BeginDeletionResult> => {
		// Goals are measured on the run's events and output, which the deletion erases.
		await runEffect(
			Effect.promise(() => drainTenantOutbox(nowMs)).pipe(
				Effect.timeoutOption(DELETION_DELIVERY_WAIT),
				Effect.ignoreCause,
			),
		)
		const pending = pendingArchiveTeardown()
		const result = store().beginDeletion(
			{
				...(input?.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
				...(input?.retireId === true ? { retireId: true } : {}),
				...(pending?.interrupt === true ? { unstoppedTurn: pending.turn } : {}),
				...(pending?.webhook_pending === true ? { webhookPending: true } : {}),
			},
			nowMs,
		)
		if (result.status === "not_found") {
			return result
		}
		outboxDueAt = null
		recoveryAlarmArmed = false
		inlineHolds.delete(DELETION_CLEANUP_JOB_ID)
		// Schedule durable deletion cleanup BEFORE cancelling older jobs so the platform alarm never drops.
		await alarms().schedule({
			jobId: DELETION_CLEANUP_JOB_ID,
			kind: DELETION_CLEANUP_JOB_KIND,
			dueAt: nowMs,
			payload: { workspace_id: result.marker.workspace_id },
			policy: "retry",
		})
		await alarms().cancel(OUTBOX_FLUSH_JOB_ID)
		await alarms().cancel(RECOVERY_JOB_ID)
		await alarms().cancel(ARCHIVE_TEARDOWN_JOB_ID)
		inlineHolds.delete(CREATION_JOB_ID)
		await alarms().cancel(CREATION_JOB_ID)
		return result
	}

	const archiveBoundAutomations = async (
		sessionId: string,
		workspaceId: string,
		after: TenantListingEntry | undefined,
	) => {
		const automations = options.automations
		const tenants = options.tenants
		if (automations === undefined || tenants === undefined) {
			return
		}
		const rows = await runTeardown(
			tenants.forTenant(workspaceId).pageListingRows(
				{
					kind: "automation",
					session_id: sessionId,
					workspace_id: workspaceId,
					agent_id: null,
					order: "asc",
					include_archived: false,
				},
				after,
				AUTOMATION_PAGE_LIMIT,
			),
		)
		for (const row of rows) {
			await runTeardown(
				automations.forAutomation(row.id).archive({ workspaceId, parentSessionId: sessionId }),
			)
		}
		return rows.length === AUTOMATION_PAGE_LIMIT ? rows.at(-1) : undefined
	}

	const runDeletionCleanup = async (): Promise<boolean> => {
		const currentStore = store()
		const marker = currentStore.getDeletionMarker()
		if (marker === null) {
			return currentStore.deletionComplete()
		}
		const sessionId = SessionId.make(marker.session_id)
		let progress = marker.progress
		const checkpoint = (next: NonNullable<typeof marker.progress>) =>
			currentStore.checkpointDeletion(marker, next)
		const resume = async (dueAt = (options.now?.() ?? Date.now()) + 1) => {
			await alarms().schedule({
				jobId: DELETION_CLEANUP_JOB_ID,
				kind: DELETION_CLEANUP_JOB_KIND,
				dueAt,
				policy: "retry",
				payload: { workspace_id: marker.workspace_id },
			})
			return false
		}
		if (progress === undefined) {
			await publishTerminatedWebhook(marker.workspace_id, sessionId, marker.terminated_webhook)
			const teardown = await runEffect(getTeardown())
			if (teardown !== null) {
				const runtime = decodeSessionRuntimeJson(marker.runtime_json)
				if (marker.stop_turn !== null) {
					await runTeardown(lifecycleBoundary("delete.interrupt", sessionId))
					await runTeardown(
						teardown.interrupt({
							session_id: sessionId,
							turn: marker.stop_turn,
							...(runtime === undefined ? {} : { runtime }),
						}),
					)
				}
				await runTeardown(lifecycleBoundary("delete.erase_runtime", sessionId))
				await runTeardown(
					teardown.eraseSession({ session_id: sessionId, generation: runtime?.generation ?? 0 }),
				)
			}
			progress = checkpoint({ phase: "automations" })
		}
		if (progress.phase === "automations") {
			await runTeardown(lifecycleBoundary("delete.automations", sessionId))
			const after = await archiveBoundAutomations(
				marker.session_id,
				marker.workspace_id,
				progress.after,
			)
			if (after !== undefined) {
				checkpoint({ phase: "automations", after })
				return resume()
			}
			progress = checkpoint({ phase: "tenant" })
		}
		if (progress.phase === "tenant") {
			if (options.tenants !== undefined) {
				await runTeardown(lifecycleBoundary("delete.tenant_listing", sessionId))
				await runTeardown(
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
				await runTeardown(lifecycleBoundary("delete.tenant_images", sessionId))
				for (let more = true; more;) {
					more = await runTeardown(
						options.tenants.forTenant(marker.workspace_id).deleteSessionImages(marker.session_id),
					)
				}
				await runTeardown(lifecycleBoundary("delete.tenant_directory", sessionId))
				await runTeardown(
					options.tenants
						.forTenant(marker.workspace_id)
						.writeHistoryStore(marker.workspace_id, marker.session_id, null),
				)
				await runTeardown(options.tenants.directory.deleteSessionDirectory(marker.session_id))
			}
			progress = checkpoint({ phase: "machine" })
		}
		const removeMachine = async () => {
			const teardown = await runEffect(getTeardown())
			if (teardown !== null) {
				await runTeardown(lifecycleBoundary("delete.machine", sessionId))
				await runTeardown(teardown.discardWorkspace({ session_id: sessionId }))
			}
		}
		if (progress.phase === "machine") {
			// A machine out of reach, such as one whose runner is offline, does not keep the rest stored.
			const removed = await removeMachine().then(
				() => true,
				() => false,
			)
			progress = checkpoint(removed ? { phase: "refs" } : { phase: "refs", machine: "waits" })
		}
		const machineWaits = "machine" in progress && progress.machine === "waits"
		const checkpointStored = (phase: "spillover" | "cache" | "outbox") =>
			checkpoint(machineWaits ? { phase, machine: "waits" } : { phase })
		if (progress.phase === "refs") {
			if (options.repos !== undefined && marker.lineage_id.length > 0) {
				const refs = Array.from(
					new Set([marker.ref_name, marker.harness_home_ref].filter((ref) => ref.length > 0)),
				)
				if (refs.length > 0) {
					await runTeardown(lifecycleBoundary("delete.repo_refs", sessionId))
					await runTeardown(options.repos.forLineage(marker.lineage_id).deleteRefsAndGc(refs))
				}
			}
			progress = checkpointStored("spillover")
		}
		const r2 = options.spillover
		if (progress.phase === "spillover") {
			if (r2 !== undefined) {
				if (
					!marker.workspace_id ||
					!marker.session_id ||
					marker.spillover_prefix !== sessionSpilloverPrefix(marker.workspace_id, sessionId) ||
					marker.dep_cache_prefix !== sessionDepCachePrefix(marker.workspace_id, sessionId) ||
					marker.dep_cache_key !== sessionDepCacheArchiveKey(marker.workspace_id, sessionId)
				) {
					throw new Error("Refusing unscoped Session cleanup")
				}
				await runTeardown(lifecycleBoundary("delete.r2", sessionId))
				if (!(await deleteR2Page(r2, marker.spillover_prefix))) {
					return resume()
				}
				await r2.deleteMany?.([marker.dep_cache_key])
			}
			progress = checkpointStored("cache")
		}
		if (progress.phase === "cache") {
			if (
				r2 !== undefined &&
				!(await deleteR2Page(r2, sessionDepCachePrefix(marker.workspace_id, sessionId)))
			) {
				return resume()
			}
			checkpointStored("outbox")
		}
		await runTeardown(lifecycleBoundary("delete.outbox", sessionId))
		const drainedAt = options.now?.() ?? Date.now()
		const report = await drainTenantOutbox(drainedAt)
		if (report.remaining > 0 && currentStore.blocksErasure()) {
			const next = currentStore.nextOutboxAttemptAt()
			if (report.attempted === 0 && next !== null && next > drainedAt) {
				return resume(next)
			}
			if (report.flushed === 0) {
				throw new Error(
					`${report.remaining} of the session's usage and run records could not be delivered yet, so its deletion waits and retries.`,
				)
			}
			return resume()
		}
		if (machineWaits) {
			await removeMachine()
			// Again, for what the machine's last work stored and the machine time it reported.
			checkpoint({ phase: "refs" })
			return resume()
		}
		const tenant = options.tenants?.forTenant(marker.workspace_id)
		// The deletion marker still refuses a retry here, so the listing it makes afterwards is its own.
		const retired = currentStore.isRetired()
		if (tenant !== undefined && !retired) {
			await runTeardown(tenant.confirmSessionCleanup(marker.workspace_id, marker.session_id, true))
		}
		outboxDueAt = null
		recoveryAlarmArmed = false
		currentStore.eraseAll()
		if (options.alarmPlatform.deleteAlarm !== undefined) {
			await options.alarmPlatform.deleteAlarm()
		}
		if (tenant !== undefined && retired) {
			await runTeardown(tenant.confirmSessionCleanup(marker.workspace_id, marker.session_id))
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

	const pendingCreation = () => {
		const job = sqlOne(
			options.sql,
			"SELECT payload_json FROM alarm_jobs WHERE job_id = ?",
			CREATION_JOB_ID,
		)
		return job === undefined ? undefined : decodeCreationPayload(rowString(job, "payload_json"))
	}

	const eraseObject = async () => {
		outboxDueAt = null
		recoveryAlarmArmed = false
		store().eraseAll()
		if (options.alarmPlatform.deleteAlarm !== undefined) {
			await options.alarmPlatform.deleteAlarm()
		}
	}

	const runCreation = async (nowMs: number): Promise<boolean> => {
		const payload = pendingCreation()
		const snapshot = store().getSnapshot()
		if (payload === undefined || snapshot === null || store().getDeletionMarker() !== null) {
			return false
		}
		if (payload.mode === "open") {
			// Nothing outside this object knows the session yet, so its id stays free for a retry.
			inlineHolds.delete(CREATION_JOB_ID)
			await eraseObject()
			return true
		}
		if (
			payload.mode === "publish" &&
			(options.tenants === undefined ||
				(await runTeardown(publishSessionTo(options.tenants, snapshot))))
		) {
			inlineHolds.delete(CREATION_JOB_ID)
			await alarms().cancel(CREATION_JOB_ID)
			return true
		}
		// A fork whose events never all arrived, and a session its workspace no longer takes, are
		// undone the way a deleted session is.
		if (
			(await startDeletion({ workspaceId: snapshot.meta.tenantId }, nowMs)).status === "not_found"
		) {
			return false
		}
		await executeDeletionCleanup()
		return true
	}

	let activeCreation: Promise<boolean> | undefined
	const executeCreation = (nowMs: number): Promise<boolean> => {
		if (activeCreation !== undefined) {
			return activeCreation
		}
		const run = runCreation(nowMs).finally(() => {
			if (activeCreation === run) {
				activeCreation = undefined
			}
		})
		activeCreation = run
		return run
	}

	const scheduleCreation = async (payload: typeof CreationPayload.Type, nowMs: number) => {
		holdForInline(CREATION_JOB_ID, nowMs)
		await alarms().schedule({
			jobId: CREATION_JOB_ID,
			kind: CREATION_JOB_KIND,
			dueAt: nowMs + INLINE_RECHECK_MS,
			payload,
			policy: "retry",
		})
	}

	const abandonCreation = (mode: "open" | "fork", opener?: string) =>
		Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
			Effect.promise(async () => {
				const pending = pendingCreation()
				if (pending?.mode !== mode || pending.opener !== opener) {
					return false
				}
				inlineHolds.delete(CREATION_JOB_ID)
				return executeCreation(nowMs)
			}),
		)

	const scheduleOutboxFlush = async (
		nowMs: number,
		mode: "enqueue" | "immediate" | "retry" = "enqueue",
	) => {
		const delay =
			mode === "enqueue" ? OUTBOX_INITIAL_DELAY_MS : mode === "retry" ? OUTBOX_RETRY_DELAY_MS : 0
		const earliest = nowMs + delay
		if (mode !== "retry" && outboxDueAt !== null && outboxDueAt <= earliest) {
			return
		}
		const next = store().nextOutboxAttemptAt()
		if (next === null) {
			if (outboxDueAt !== null) {
				outboxDueAt = null
				await alarms().cancel(OUTBOX_FLUSH_JOB_ID)
			}
			return
		}
		const dueAt = Math.max(earliest, next)
		if (outboxDueAt === null || dueAt < outboxDueAt || (mode === "retry" && next > outboxDueAt)) {
			await alarms().schedule(outboxJob(dueAt))
			outboxDueAt = dueAt
		}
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

	const replaceActionExpiry = (dueAt: number) =>
		alarms().schedule({
			jobId: ACTION_EXPIRY_JOB_ID,
			kind: ACTION_EXPIRY_JOB_KIND,
			dueAt,
			policy: "retry",
		})

	const scheduleActionExpiry = async (dueAt: number) => {
		const armed = alarms()
			.list()
			.find((job) => job.jobId === ACTION_EXPIRY_JOB_ID)
		if (armed !== undefined && armed.dueAt <= dueAt) {
			return
		}
		await replaceActionExpiry(dueAt)
	}

	// The session waits in its workspace's admission queue exactly while this job is armed.
	const awaitingAdmission = () =>
		alarms()
			.list()
			.some((job) => job.jobId === ADMISSION_JOB_ID)

	const scheduleAdmissionPoll = async (expiresAt: number, nowMs: number) => {
		await alarms().schedule({
			jobId: ADMISSION_JOB_ID,
			kind: ADMISSION_JOB_KIND,
			dueAt: nowMs + ADMISSION_POLL_MS,
			payload: { expires_at: expiresAt },
			policy: "retry",
		})
	}

	const pollAdmission = async (payloadJson: string, nowMs: number) => {
		const currentStore = store()
		const meta = currentStore.getSnapshot()?.meta
		const payload = Option.getOrUndefined(decodeAdmissionJob(payloadJson))
		if (
			meta === undefined ||
			payload === undefined ||
			currentStore.getDeletionMarker() !== null ||
			options.tenants === undefined
		) {
			return
		}
		localSessionId = meta.sessionId
		const sessionId = SessionId.make(meta.sessionId)
		const workspaceId = WorkspaceId.make(meta.tenantId)
		const viaRunner = <A>(
			fn: (
				runner: Pick<SessionRunnerService, "admitQueued" | "expireAdmission">,
			) => Effect.Effect<A>,
		) => (options.admissionRunner === undefined ? withInDoRunner(fn) : fn(options.admissionRunner))
		if (nowMs >= (currentStore.admissionExpiresAt() ?? payload.expires_at)) {
			await runEffect(viaRunner((runner) => runner.expireAdmission(sessionId, workspaceId, nowMs)))
			if (currentStore.admissionExpiresAt() === null) {
				// A message with no record that it queued waits on without a place in line.
				if (currentStore.getState().status === "idle" && currentStore.countPendingInputs() > 0) {
					currentStore.releaseHeldInputs()
					await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
				}
				return
			}
		}
		const admitted = await runEffect(
			viaRunner((runner) => runner.admitQueued(sessionId, workspaceId)),
		)
		if (!admitted) {
			await scheduleAdmissionPoll(payload.expires_at, nowMs)
		}
	}

	const expireUnansweredActions = async (nowMs: number) => {
		const currentStore = store()
		const meta = currentStore.getSnapshot()?.meta
		if (meta === undefined || currentStore.getDeletionMarker() !== null || !canBuildInDoRunner()) {
			return
		}
		localSessionId = meta.sessionId
		await runEffect(
			withInDoRunner((runner) =>
				runner.expireUnansweredActions(
					SessionId.make(meta.sessionId),
					WorkspaceId.make(meta.tenantId),
					nowMs,
				),
			),
		)
		const snapshot = currentStore.getSnapshot()
		if (snapshot === null || currentStore.getDeletionMarker() !== null) {
			return
		}
		const { state, details } = snapshot
		if (
			details.deleted ||
			details.archived ||
			details.interrupted ||
			(state.status !== "running" && state.status !== "paused")
		) {
			return
		}
		const next = currentStore
			.listPendingToolConfirmations(state.turn)
			.flatMap((call) => (call.expires_at === null ? [] : [call.expires_at]))
		if (next.length > 0) {
			// The queue removes the firing generation after this handler returns.
			await replaceActionExpiry(Math.max(nowMs + 1, Math.min(...next)))
		}
	}

	const answerToolUrlCall = async (toolUseId: string, answer: ToolUrlAnswer) => {
		const meta = store().getSnapshot()?.meta
		if (meta === undefined || !canBuildInDoRunner()) {
			return
		}
		localSessionId = meta.sessionId
		await runEffect(
			withInDoRunner((runner) =>
				runner.returnCustomToolResult({
					session_id: SessionId.make(meta.sessionId),
					workspace_id: WorkspaceId.make(meta.tenantId),
					tool_use_id: toolUseId,
					text: answer.text,
					is_error: answer.is_error,
				}),
			),
		)
	}

	const callToolUrl: SessionObjectShape["callToolUrl"] = (input) =>
		Effect.flatMap(Clock.currentTimeMillis, (clockMs) =>
			Effect.promise(() => startToolUrlCall(input, options.now?.() ?? clockMs)),
		)

	const startToolUrlCall = async (
		input: Parameters<SessionObjectShape["callToolUrl"]>[0],
		nowMs: number,
	) => {
		const jobId = toolUrlJobId(input.id)
		if (
			store().getToolConfirmation(input.id)?.status !== "pending" ||
			alarms()
				.list()
				.some((job) => job.jobId === jobId)
		) {
			return
		}
		await alarms().schedule({
			jobId,
			kind: TOOL_URL_JOB_KIND,
			dueAt: nowMs + TOOL_URL_DEADLINE_MS,
			payload: { id: input.id, tool_use_id: input.tool_use_id },
			policy: "retry",
		})
		const { call } = input
		const send = options.connections?.callToolUrl
		const sending = (async () => {
			let answer: ToolUrlAnswer
			if ("refused" in call) {
				answer = { text: call.refused, is_error: true }
			} else if (send === undefined) {
				answer = { text: TOOL_URL_UNAVAILABLE, is_error: true }
			} else {
				const token = callbackToken()
				store().setToolCallbackHash(input.id, await sha256Hex(token))
				const { payload, ...sent } = call
				answer = await runEffect(
					send({ ...sent, body: JSON.stringify({ ...payload, callback_token: token }) }).pipe(
						Effect.orElseSucceed(() => ({ text: TOOL_URL_CUT_OFF, is_error: true })),
					),
				)
			}
			if (answer.accepted !== true) {
				await answerToolUrlCall(input.tool_use_id, answer)
			}
			await alarms().cancel(jobId)
		})().catch(() => undefined)
		options.waitUntil?.(sending)
	}

	const answerToolCallback: SessionObjectShape["answerToolCallback"] = (input) =>
		Effect.flatMap(Clock.currentTimeMillis, (clockMs) =>
			Effect.promise(async () => {
				const nowMs = options.now?.() ?? clockMs
				const meta = store().getSnapshot()?.meta
				const id =
					meta === undefined
						? undefined
						: toolConfirmationId(SessionId.make(meta.sessionId), input.tool_use_id)
				const waiting = id === undefined ? null : store().getToolConfirmation(id)
				if (
					waiting === null ||
					waiting.kind !== "custom_tool" ||
					waiting.callback_hash === null ||
					waiting.callback_hash !== (await sha256Hex(input.token))
				) {
					return "unknown" as const
				}
				if (
					waiting.status === "expired" ||
					waiting.status === "cancelled" ||
					(waiting.status === "pending" &&
						waiting.expires_at !== null &&
						nowMs >= waiting.expires_at)
				) {
					return "expired" as const
				}
				if (waiting.status !== "pending") {
					return "answered" as const
				}
				await answerToolUrlCall(input.tool_use_id, { text: input.text, is_error: input.is_error })
				const answered = store().getToolConfirmation(waiting.id)
				return answered?.status === "returned" ? ("accepted" as const) : ("expired" as const)
			}),
		)

	const cancelRecoveryAlarm = async () => {
		recoveryAlarmArmed = false
		await alarms().cancel(RECOVERY_JOB_ID)
	}

	const armScheduledInput = (inputId: string, dueAt: number) =>
		alarms().schedule({
			jobId: scheduledInputJobId(inputId),
			kind: SCHEDULED_INPUT_JOB_KIND,
			dueAt,
			payload: { input_id: inputId },
			policy: "retry",
		})

	const holdUserMessage = async (
		input: Parameters<SessionObjectShape["scheduleUserMessage"]>[0],
		nowMs: number,
		processWakes?: number,
	) => {
		const result = store().scheduleUserMessage({
			inputId: input.input_id,
			text: input.text,
			images: input.images,
			eventPayload: {
				type: "user.message",
				content: input.blocks,
				...(input.images.length === 0 ? {} : { images: input.images }),
				...(input.actor === undefined ? {} : { actor: input.actor }),
				...(input.traceparent === undefined ? {} : { traceparent: input.traceparent }),
				...(processWakes === undefined ? {} : { process_wakes: processWakes }),
			},
			scheduledFor: input.scheduled_for_ms,
			repeat: input.repeat,
			maxScheduled: MAX_SCHEDULED_USER_MESSAGES,
			atMs: nowMs,
		})
		if (result.status === "scheduled") {
			await armScheduledInput(input.input_id, input.scheduled_for_ms)
		}
		return result
	}

	const syncRecoveryAlarm = async (nowMs: number, state: SessionCoreState) => {
		if (state.status === "running") {
			return
		}
		const currentStore = store()
		if (
			state.status === "idle" &&
			isAutoDrainableStopReason(state.lastStopReason) &&
			currentStore.countPendingInputs() > 0 &&
			!awaitingAdmission()
		) {
			await scheduleRecoveryAlarm(nowMs + Math.min(recoveryTickMs, PENDING_DRAIN_RECOVERY_DELAY_MS))
			return
		}
		await cancelRecoveryAlarm()
	}

	/** Written with the archive itself, so a crash after it still stops the turn and frees the workspace. */
	const scheduleArchiveTeardown = async (
		{ state: { status, turn }, details }: SessionSnapshot,
		nowMs: number,
	) => {
		holdForInline(ARCHIVE_TEARDOWN_JOB_ID, nowMs)
		await alarms().schedule({
			jobId: ARCHIVE_TEARDOWN_JOB_ID,
			kind: ARCHIVE_TEARDOWN_JOB_KIND,
			dueAt: nowMs,
			payload: {
				turn,
				interrupt: status === "running" || status === "paused",
				runtime_json: details.runtime_json,
				webhook_pending: true,
			},
			policy: "retry",
		})
	}

	// A stream drops a live row that is not above its cursor, so rows must be published in commit order:
	// call this after the commit with nothing awaited in between except storage.
	const publishCommittedEventEffect = (sessionId: string, row: SessionEventRow) =>
		Effect.gen(function* () {
			yield* localBus.publish(sessionId, row).pipe(Effect.ignore)
			if (options.eventBus !== undefined) {
				yield* options.eventBus.publish(sessionId, row).pipe(Effect.ignore)
			}
		})

	const publishEventIfBus = async (sessionId: string, row: SessionEventRow) => {
		await runEffect(publishCommittedEventEffect(sessionId, row))
	}

	const selfSessionClient: SessionClientService = {
		forSession: (sessionId) => {
			const currentId = localSessionId ?? store().getSnapshot()?.meta.sessionId
			if (currentId === undefined || sessionId === currentId) {
				return shape
			}
			if (options.sessionClient === undefined) {
				throw new Error(`Session ${currentId} has no client to reach session ${sessionId}.`)
			}
			return options.sessionClient.forSession(sessionId)
		},
	}

	/** Archives this session here and any other in its own object. */
	const archiveInOwnObject = (sessionId: SessionId, workspaceId: WorkspaceId) =>
		selfSessionClient.forSession(sessionId).runnerArchiveSession(sessionId, workspaceId)

	const provideInDoCallContext = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> => {
		let out = effect.pipe(
			Effect.provideService(SessionClient, selfSessionClient),
			Effect.provideService(SessionEventBus, inDoEventBus),
			Effect.provideService(SessionRecoveryTickMs, recoveryTickMs),
			Effect.provideService(TurnTelemetryCaller, "SessionDO"),
		)
		if (options.tenants !== undefined) {
			out = out.pipe(Effect.provideService(TenantClient, options.tenants))
		}
		if (options.repos !== undefined) {
			out = out.pipe(Effect.provideService(RepoClient, options.repos))
		}
		if (options.automations !== undefined) {
			out = out.pipe(Effect.provideService(AutomationClient, options.automations))
		}
		if (options.providerCredentialRegistry !== undefined) {
			out = out.pipe(
				Effect.provideService(ProviderCredentialRegistry, options.providerCredentialRegistry),
			)
		}
		if (options.metrics !== undefined) {
			out = out.pipe(Effect.provideService(Metrics, options.metrics))
		}
		if (options.waitUntil !== undefined) {
			out = out.pipe(Effect.provideService(BackgroundWaitUntil, options.waitUntil))
		}
		return out
	}

	let inDoHarness: Harness["Service"] | null | undefined
	const getInDoHarness = (
		tenants: TenantClientService,
	): Effect.Effect<Harness["Service"] | undefined> =>
		Effect.suspend(() =>
			inDoHarness !== undefined
				? Effect.succeed(inDoHarness ?? undefined)
				: Effect.map(buildInDoHarness(tenants), (harness) => {
						inDoHarness ??= harness ?? null
						return inDoHarness ?? undefined
					}),
		)

	const buildInDoHarness = (
		tenants: TenantClientService,
	): Effect.Effect<Harness["Service"] | undefined> => {
		if (options.harness !== undefined) {
			return Effect.succeed(options.harness)
		}
		if (
			options.turnExecutor === undefined ||
			options.workspaces === undefined ||
			options.fileStore === undefined
		) {
			return Effect.undefined
		}
		const harnessLayer = SessionHarnessLive.pipe(
			Layer.provide([
				Layer.succeed(TenantClient, tenants),
				Layer.succeed(SessionClient, selfSessionClient),
				Layer.succeed(SessionEventBus, inDoEventBus),
				Layer.succeed(FileStore, options.fileStore),
				Layer.succeed(TurnExecutor, options.turnExecutor),
				Layer.succeed(SessionWorkspaces, options.workspaces),
				...(options.metrics === undefined ? [] : [Layer.succeed(Metrics, options.metrics)]),
				...(options.providerCredentialRegistry === undefined
					? []
					: [Layer.succeed(ProviderCredentialRegistry, options.providerCredentialRegistry)]),
			]),
		)
		return Layer.buildWithScope(harnessLayer, instanceScope).pipe(
			Effect.flatMap((services) => Harness.pipe(Effect.provide(services))),
		)
	}

	const buildInDoOutputsSaver = (
		tenants: TenantClientService,
	): Effect.Effect<OutputsSaver["Service"] | undefined> => {
		if (options.workspaces === undefined || options.fileStore === undefined) {
			return Effect.undefined
		}
		if (options.resourceEvents === undefined) {
			return Effect.die(new Error("SessionDO saves outputs only with ResourceEvents."))
		}
		const digestLayer =
			options.digest === undefined
				? Digest.layerWebCrypto
				: Layer.succeed(Digest.Digest, options.digest)
		const saverLayer = OutputsSaverLive.pipe(
			Layer.provide([
				Layer.succeed(SessionWorkspaces, options.workspaces),
				Layer.succeed(SessionClient, selfSessionClient),
				Layer.succeed(TenantClient, tenants),
				Layer.succeed(FileStore, options.fileStore),
				Layer.succeed(ResourceEvents, options.resourceEvents),
				digestLayer,
			]),
		)
		return Layer.buildWithScope(saverLayer, instanceScope).pipe(
			Effect.flatMap((services) => OutputsSaver.pipe(Effect.provide(services))),
		)
	}

	const getInDoRunner = (): Effect.Effect<SessionRunnerService> =>
		Effect.suspend(() => {
			if (inDoRunnerInstance !== undefined) {
				return Effect.succeed(inDoRunnerInstance)
			}
			return inDoRunnerLock.withPermit(
				Effect.gen(function* () {
					if (inDoRunnerInstance !== undefined) {
						return inDoRunnerInstance
					}
					const tenants = options.tenants
					if (tenants === undefined) {
						return yield* Effect.die(new Error("SessionDO in-DO runner requires TenantClient."))
					}
					const harness = yield* getInDoHarness(tenants)
					const outputsSaver = yield* buildInDoOutputsSaver(tenants)
					let runnerEffect: Effect.Effect<SessionRunnerService> = makeSessionRunner.pipe(
						Scope.provide(instanceScope),
						Effect.provideService(SessionClient, selfSessionClient),
						Effect.provideService(TenantClient, tenants),
						Effect.provideService(SessionEventBus, inDoEventBus),
						Effect.provideService(SessionRecoveryTickMs, recoveryTickMs),
						Effect.provideService(TurnTelemetryCaller, "SessionDO"),
					)
					if (options.repos !== undefined) {
						runnerEffect = runnerEffect.pipe(Effect.provideService(RepoClient, options.repos))
					}
					if (harness !== undefined) {
						runnerEffect = runnerEffect.pipe(Effect.provideService(Harness, harness))
					}
					// The harness built here runs turns on this executor, so messages sent mid-turn steer them.
					if (
						options.harness === undefined &&
						harness !== undefined &&
						options.turnExecutor !== undefined
					) {
						runnerEffect = runnerEffect.pipe(
							Effect.provideService(TurnExecutor, options.turnExecutor),
						)
					}
					if (outputsSaver !== undefined) {
						runnerEffect = runnerEffect.pipe(Effect.provideService(OutputsSaver, outputsSaver))
					}
					if (options.webhookEvents !== undefined) {
						runnerEffect = runnerEffect.pipe(
							Effect.provideService(WebhookEvents, options.webhookEvents),
						)
					}
					if (options.automations !== undefined) {
						runnerEffect = runnerEffect.pipe(
							Effect.provideService(AutomationClient, options.automations),
						)
					}
					if (options.random !== undefined) {
						runnerEffect = runnerEffect.pipe(
							Effect.provideService(SecureRandom.SecureRandom, options.random),
						)
					}
					if (options.waitUntil !== undefined) {
						runnerEffect = runnerEffect.pipe(
							Effect.provideService(BackgroundWaitUntil, options.waitUntil),
						)
					}
					const built = yield* runnerEffect
					inDoRunnerInstance = built
					return built
				}),
			)
		})

	const withInDoRunner = <A>(
		fn: (runner: SessionRunnerService) => Effect.Effect<A>,
	): Effect.Effect<A> => provideInDoCallContext(Effect.flatMap(getInDoRunner(), fn))

	const canBuildInDoRunner = (): boolean =>
		options.tenants !== undefined &&
		(options.harness !== undefined ||
			(options.turnExecutor !== undefined &&
				options.workspaces !== undefined &&
				options.fileStore !== undefined))

	const invokeRecoveryDriver = async (sessionId: string, workspaceId: string) => {
		if (options.recoveryDriver !== undefined) {
			const effect = options.recoveryDriver.recoverSession(sessionId, workspaceId)
			const retained =
				options.waitUntil === undefined
					? effect
					: effect.pipe(Effect.provideService(BackgroundWaitUntil, options.waitUntil))
			await runEffect(retained.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO")))
			return
		}
		if (!canBuildInDoRunner()) {
			return
		}
		localSessionId = sessionId
		await runEffect(
			withInDoRunner((runner) =>
				runner.recoverSessionFromAlarm(SessionId.make(sessionId), WorkspaceId.make(workspaceId)),
			),
		)
	}

	const publishFailedTurn = async (
		failure: NonNullable<ReturnType<SessionStore["failRunningTurn"]>>,
		nowMs: number,
	) => {
		await scheduleOutboxFlush(nowMs, "immediate")
		const state = store().getState()
		if (state.status === "idle") {
			await syncRecoveryAlarm(nowMs, state)
		}
		for (const row of failure.events) {
			await publishEventIfBus(failure.sessionId, row)
		}
	}

	/** Notes in the log of the session that started this one that its turn ended. Metadata is the caller's to set, so the parent's own record decides. */
	const tellParent = (parentSessionId: string, run: SessionRunSummaryOutboxPayload) =>
		Effect.gen(function* () {
			const parent = options.sessionClient?.forSession(parentSessionId)
			if (parent === undefined) {
				return
			}
			const snapshot = yield* parent.getSnapshot()
			if (
				snapshot === null ||
				snapshot.details.deleted ||
				snapshot.state.status === "terminated" ||
				snapshot.meta.tenantId !== run.workspaceId ||
				!(yield* parent.listSubagentSessions()).some((child) => child.sessionId === run.sessionId)
			) {
				return
			}
			yield* parent.appendEvent({
				eventId: `subagent_idle_${run.runId}`,
				turn: snapshot.state.turn,
				type: "session.subagent_idle",
				payload: {
					type: "session.subagent_idle",
					subagent_session_id: run.sessionId,
					subagent_turn: run.turn,
					subagent_stop_reason: run.stopReason === null ? null : { type: run.stopReason },
					subagent_usage: { input_tokens: run.inputTokens, output_tokens: run.outputTokens },
				},
			})
		})

	// A turn's idle and outputs webhooks are sent moments apart. The second uses the first's read of the
	// workspace's webhooks, so a turn reads them once. A send from the outbox alarm reads them itself.
	let turnWebhooks: {
		readonly turn: number
		readonly page: Promise<PreloadedWebhookFirstPageValue | undefined>
	} | null = null

	const publishIdleWebhook = async (
		event: ReturnType<typeof decodeIdleWebhook>,
		used?: (page: PreloadedWebhookFirstPageValue) => void,
	) => {
		if (options.webhookEvents !== undefined) {
			await runEffect(
				options.webhookEvents
					.publish(
						sessionWebhookEvent(event.workspaceId, event.sessionId, event, "session.status_idled"),
					)
					.pipe(
						Effect.provideService(WebhookFirstPageUsed, used),
						Effect.timeout(IDLE_WEBHOOK_TIMEOUT),
						Effect.orDie,
					),
			)
		}
	}

	const publishOutputsWebhook = async (
		event: ReturnType<typeof decodeOutputsWebhook>,
		page?: PreloadedWebhookFirstPageValue,
	) => {
		if (options.webhookEvents !== undefined) {
			await runEffect(
				options.webhookEvents
					.publish({
						event_id: `evt_session_outputs_${event.sessionId}_${event.turn}`,
						event_type: "session.outputs_recorded",
						resource_type: "session",
						resource_id: event.sessionId,
						occurred_at: event.occurred_at,
						workspace_id: WorkspaceId.make(event.workspaceId),
						// Automations start only for a turn that saved a file, and only a named turn reaches them.
						...(event.saved_files === true ? { turn: event.turn } : {}),
					})
					.pipe(
						Effect.provideService(PreloadedWebhookFirstPage, page),
						Effect.timeout(IDLE_WEBHOOK_TIMEOUT),
						Effect.orDie,
					),
			)
		}
	}

	/** Sends a stored webhook without holding its caller. If this fails, the outbox alarm sends the same event id. */
	const sendStoredWebhook = (publishing: Promise<void>, outboxSeq: number) => {
		const sending = publishing.then(() => store().deleteOutboxRow(outboxSeq)).catch(() => undefined)
		options.waitUntil?.(sending)
	}

	const deliverOutboxItem = async (
		tenantClient: TenantClientService,
		item: SessionOutboxItem,
		nowMs: number,
	): Promise<void> => {
		if (item.kind === "newer_release") {
			throw new Error(
				`Outbox item ${item.seq} was written by a newer release; it waits for that release to deliver it.`,
			)
		}
		if (item.kind === "idle_webhook") {
			await publishIdleWebhook(decodeIdleWebhook(item.payloadJson))
			return
		}
		if (item.kind === "outputs_webhook") {
			await publishOutputsWebhook(decodeOutputsWebhook(item.payloadJson))
			return
		}
		if (item.kind === "trace_export") {
			const delivered = await runEffect(
				deliverTrace(tenantClient, store(), item, options.traces?.sendTrace).pipe(
					Effect.provide(Digest.layerWebCrypto),
					Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox"),
				),
			)
			if (!delivered) {
				throw new Error("Trace collector did not accept the delivery.")
			}
			return
		}
		if (item.kind === "time_usage") {
			const payload = decodeSessionTimeUsageOutboxPayload(item.payloadJson)
			const alerts = await runEffect(
				tenantClient
					.forTenant(payload.workspaceId)
					.recordTimeUsage({
						id: payload.eventId,
						workspace_id: payload.workspaceId,
						session_id: payload.sessionId,
						agent_id: payload.agentId,
						...(payload.automationId === undefined ? {} : { automation_id: payload.automationId }),
						meter: payload.meter,
						duration_ms: payload.durationMs,
						occurred_at_ms: payload.occurredAt,
					})
					.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox")),
			)
			await runEffect(
				publishBudgetAlerts(options.webhookEvents, WorkspaceId.make(payload.workspaceId), alerts),
			)
			return
		}
		if (item.kind === "run_summary") {
			const run = decodeSessionRunSummaryOutboxPayload(item.payloadJson)
			const goals = await runEffect(
				tenantClient
					.forTenant(run.workspaceId)
					.listGoals(run.workspaceId, run.agentId)
					.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox")),
			)
			const measured = goals.filter((goal) => goal.created_at <= run.finishedAt)
			const results =
				measured.length === 0 || item.run === undefined
					? {}
					: scoreRunGoals(measured, item.run.events, item.run.output)
			await runEffect(
				tenantClient
					.forTenant(run.workspaceId)
					.recordRunIndex({
						goal_results: results,
						id: run.runId,
						workspace_id: run.workspaceId,
						session_id: run.sessionId,
						agent_id: run.agentId,
						agent_version: run.agentVersion,
						turn: run.turn,
						status: run.status,
						stop_reason: run.stopReason,
						error_type: run.errorType,
						actor: run.actor ?? null,
						cost_micro_usd: run.costMicroUsd,
						...(run.unpricedRequests === undefined
							? {}
							: { unpriced_requests: run.unpricedRequests }),
						input_tokens: run.inputTokens,
						output_tokens: run.outputTokens,
						tool_calls: run.toolCalls,
						started_at: run.startedAt,
						finished_at: run.finishedAt,
						first_token_ms: run.firstTokenMs,
						first_tool_ms: run.firstToolMs,
						handoff_candidate: run.handoffCandidate ?? null,
					})
					.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox")),
			)
			if (run.corrected === true) {
				return
			}
			if (run.parentSessionId !== undefined) {
				await runEffect(tellParent(run.parentSessionId, run))
			}
			const automationId =
				run.endsRunId === undefined ? undefined : automationRunPosition(run.endsRunId)?.id
			if (
				run.endsRunId !== undefined &&
				automationId !== undefined &&
				options.automations !== undefined
			) {
				await runEffect(
					options.automations
						.forAutomation(automationId)
						.recordRunEnd(run.endsRunId, automationOutcomeOf(run))
						.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox")),
				)
			}
			if (options.traces?.sendTrace !== undefined) {
				await runEffect(
					queueTraces(tenantClient, store(), run).pipe(
						Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox"),
					),
				)
			}
			// Its own item, so a grader that is asked again holds up nothing above. Last, so a retry above
			// does not queue it twice; after the run index, which says whether the eval run's cases have settled.
			if (run.evalRunId !== undefined) {
				store().enqueueEvalSettlement(
					{ workspaceId: run.workspaceId, sessionId: run.sessionId, evalRunId: run.evalRunId },
					nowMs,
				)
				// Started now: this flush may still wait for a slow webhook. The alarm delivers it if this fails.
				const settling = flushAndSchedule(nowMs).catch(() => undefined)
				options.waitUntil?.(settling)
			}
			return
		}
		if (item.kind === "eval_settlement") {
			await runEffect(
				options.evalSettlement?.deliver({
					...decodeEvalSettlementOutboxPayload(item.payloadJson),
					lastTry: isLastEvalTry(item, nowMs),
					getRunForEvent: store().getRunForEvent,
				}) ?? Effect.void,
			)
			return
		}
		if (item.kind === "usage_settlement") {
			const payload = decodeSessionUsageSettlementOutboxPayload(item.payloadJson)
			const alerts = await runEffect(
				tenantClient
					.forTenant(payload.workspaceId)
					.recordUsageSettlement({
						actor: payload.actor ?? null,
						id: payload.requestId,
						workspace_id: payload.workspaceId,
						session_id: payload.sessionId,
						agent_id: payload.agentId,
						model: payload.model,
						input_tokens: payload.inputTokens,
						output_tokens: payload.outputTokens,
						total_tokens: payload.totalTokens,
						cost_micro_usd: payload.costMicroUsd ?? 0,
						unpriced: payload.costMicroUsd === null,
						occurred_at_ms: payload.settledAt,
					})
					.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox")),
			)
			await runEffect(
				publishBudgetAlerts(options.webhookEvents, WorkspaceId.make(payload.workspaceId), alerts),
			)
			// The run was told when the request settled, unless this object stopped or the run was out of reach.
			const request = store().getModelRequest(payload.requestId)
			const held =
				request === null
					? keptRunBudgetReport(payload)
					: store().getRunBudgetReport(request.request_id, request.turn)
			if (held !== undefined && held !== null && options.automations !== undefined) {
				await runEffect(
					runBudgetStanding(options.automations, held.runId, held.report).pipe(
						Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox"),
					),
				)
			}
			if (typeof payload.subagentOf === "string" && options.sessionClient !== undefined) {
				await runEffect(
					options.sessionClient.forSession(payload.subagentOf).recordSubagentSpend({
						session_id: payload.sessionId,
						type: "settled",
						request_id: payload.requestId,
						cost_micro_usd: payload.costMicroUsd,
					}),
				)
			}
			return
		}
		const payload = decodeSessionStatusSyncOutboxPayload(item.payloadJson)
		await runEffect(
			tenantClient
				.forTenant(payload.workspaceId)
				.recordListingRows(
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
				)
				.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox")),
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
		const metrics = options.metrics
		const observations = deliveryObservations()
		if (metrics !== undefined) {
			for (const sample of currentStore.sampleTenantOutbox(nowMs)) {
				observations.add(sample.kind, sample)
			}
		}
		try {
			return await currentStore.flushTenantOutbox(
				(item) => deliverOutboxItem(tenantClient, item, nowMs),
				nowMs,
				{
					observe: (item, sample) =>
						observations.add(
							item.kind,
							item.kind === "newer_release" ? { ...sample, failure: "configuration" } : sample,
						),
					onStuck: (item) => {
						// Only a paused workspace keeps an eval settlement waiting this long.
						if (metrics !== undefined && item.kind !== "eval_settlement") {
							void runEffect(metrics.outboxDeliveryStuck({ object: "SessionDO", item: item.kind }))
						}
					},
				},
			)
		} finally {
			if (metrics !== undefined) {
				const write = runEffect(observations.write(metrics))
				options.waitUntil?.(write)
			}
		}
	}

	const flushAndSchedule = async (nowMs: number) => {
		const report = await drainTenantOutbox(nowMs)
		if (report.remaining > 0 || outboxDueAt !== null) {
			await scheduleOutboxFlush(nowMs, "retry")
		}
		return report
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
			state.status === "paused"
		) {
			return
		}

		// Case 1: idle with undrained pending inputs (completing isolate crashed before draining).
		if (state.status === "idle") {
			// A failure can commit just before the outbox alarm is armed.
			await scheduleOutboxFlush(nowMs)
			if (!isAutoDrainableStopReason(state.lastStopReason)) {
				return
			}
			const pendingCount = currentStore.countPendingInputs()
			// Messages waiting for a running slot start when the workspace admits them.
			if (pendingCount === 0 || awaitingAdmission()) {
				return
			}
			let nextLookMs = recoveryTickMs
			try {
				await invokeRecoveryDriver(meta.sessionId, meta.tenantId)
				const oldest = currentStore.listPendingInputs()[0]
				if (
					oldest !== undefined &&
					currentStore.getState().status === "idle" &&
					options.tenants !== undefined &&
					(await runEffect(options.tenants.workspacePaused(meta.tenantId)))
				) {
					// A tenth of the time the message has waited, so a short pause delays it no longer than before.
					nextLookMs = Math.max(
						recoveryTickMs,
						Math.min(Math.round((nowMs - oldest.createdAt) / 10), PAUSED_LOOK_MAX_MS),
					)
				}
			} catch (error) {
				// The next look comes after the usual tick, not after the growing wait of a failed job.
				await runEffect(
					Effect.logWarning("A waiting message was not started", {
						sessionId: meta.sessionId,
						error,
					}),
				)
			}
			const afterState = currentStore.getState()
			if (afterState.status === "idle" && currentStore.countPendingInputs() > 0) {
				await scheduleRecoveryAlarm(nowMs + nextLookMs)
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
		const failure = currentStore.failRunningTurn(
			{
				turn: state.turn,
				segment: details.model_requests_started,
				openRequestId: details.open_model_request_id,
			},
			"recovery_strike",
			nowMs,
		)
		if (failure !== null) {
			await publishFailedTurn(failure, nowMs)
			return
		}

		// Strike 1 or 2: bump heartbeat, reschedule next tick, and drive recovery.
		currentStore.touchActiveRunHeartbeat(nowMs)
		await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
		await scheduleOutboxFlush(nowMs)
		await invokeRecoveryDriver(meta.sessionId, meta.tenantId)
	}

	const fireAlarm = async (atMs?: number): Promise<void> => {
		const nowMs = atMs ?? (options.now !== undefined ? options.now() : Date.now())
		const currentStore = store()
		if (currentStore.getDeletionMarker() === null) {
			currentStore.pruneIdempotency(nowMs)
		}
		const currentAlarms = alarms()
		await currentAlarms.runDue(nowMs, {
			[DELETION_CLEANUP_JOB_KIND]: async (job) => {
				if (currentStore.getDeletionMarker() === null) {
					const request = decodeDeletionRequestPayload(job.payloadJson)
					if (Option.isNone(request)) {
						return
					}
					const { value } = request
					if (
						await deferToInline(DELETION_CLEANUP_JOB_ID, DELETION_CLEANUP_JOB_KIND, value, nowMs)
					) {
						return
					}
					const meta = currentStore.getSnapshot()?.meta
					if (meta !== undefined) {
						await runEffect(
							archiveSubagentsOf(
								selfSessionClient,
								archiveInOwnObject,
								SessionId.make(meta.sessionId),
								WorkspaceId.make(meta.tenantId),
							),
						)
					}
					if (
						(await startDeletion({ workspaceId: value.workspace_id, retireId: true }, nowMs))
							.status === "not_found"
					) {
						return
					}
				}
				await executeDeletionCleanup()
			},
			[CREATION_JOB_KIND]: async (job) => {
				const payload = decodeCreationPayload(job.payloadJson)
				if (await deferToInline(CREATION_JOB_ID, CREATION_JOB_KIND, payload, nowMs)) {
					return
				}
				await executeCreation(nowMs)
			},
			[ARCHIVE_TEARDOWN_JOB_KIND]: async (job) => {
				const payload = decodeArchiveTeardownPayload(job.payloadJson)
				if (
					await deferToInline(ARCHIVE_TEARDOWN_JOB_ID, ARCHIVE_TEARDOWN_JOB_KIND, payload, nowMs)
				) {
					return
				}
				// The calls below reach a harness that may not answer; what the session has yet to report goes first.
				await flushAndSchedule(nowMs)
				await executeArchiveTeardown()
			},
			[ARCHIVE_JOB_KIND]: async () => {
				const meta = currentStore.getSnapshot()?.meta
				if (meta === undefined || !canBuildInDoRunner()) {
					return
				}
				localSessionId = meta.sessionId
				await runEffect(
					archiveWithSubagents(
						selfSessionClient,
						archiveInOwnObject,
						SessionId.make(meta.sessionId),
						WorkspaceId.make(meta.tenantId),
					),
				)
			},
			[RECOVERY_JOB_KIND]: async () => {
				await handleRecoveryTick(nowMs)
			},
			[ACTION_EXPIRY_JOB_KIND]: async () => {
				await expireUnansweredActions(nowMs)
			},
			[ADMISSION_JOB_KIND]: async (job) => {
				await pollAdmission(job.payloadJson, nowMs)
			},
			[SCHEDULED_INPUT_JOB_KIND]: async (job) => {
				const payload = Option.getOrUndefined(decodeScheduledInputJob(job.payloadJson))
				if (payload === undefined) {
					return
				}
				const released = currentStore.releaseScheduledInput(payload.input_id, nowMs)
				const next = currentStore.scheduledTime(payload.input_id)
				if (next !== null) {
					await armScheduledInput(payload.input_id, next)
				}
				const snapshot = currentStore.getSnapshot()
				if (snapshot === null) {
					return
				}
				if (released !== null) {
					await runEffect(publishCommittedEventEffect(snapshot.meta.sessionId, released))
				}
				// With nothing released, the message sent before may still wait: from this repeating one, or from
				// a try that was cut.
				const waiting = released ?? currentStore.waitingFromSchedule(payload.input_id)
				// A message that comes due while the turn waits for answers ends that turn, as a sent one does. Word
				// that a process ended waits for the turn: nobody chose to give up what it asks for.
				if (
					snapshot.state.status === "paused" &&
					waiting !== null &&
					!isProcessWake(waiting.payloadJson) &&
					canBuildInDoRunner()
				) {
					localSessionId = snapshot.meta.sessionId
					await runEffect(
						withInDoRunner((runner) =>
							runner.sendUserInterrupt({
								session_id: SessionId.make(snapshot.meta.sessionId),
								workspace_id: WorkspaceId.make(snapshot.meta.tenantId),
								event_id: `${waiting.eventId}_interrupt`,
							}),
						),
					)
				}
				await syncRecoveryAlarm(nowMs, currentStore.getSnapshot()?.state ?? snapshot.state)
			},
			[TOOL_URL_JOB_KIND]: async (job) => {
				const payload = Option.getOrUndefined(decodeToolUrlJob(job.payloadJson))
				if (
					payload !== undefined &&
					currentStore.getToolConfirmation(payload.id)?.status === "pending"
				) {
					await answerToolUrlCall(payload.tool_use_id, { text: TOOL_URL_CUT_OFF, is_error: true })
				}
			},
			[OUTBOX_JOB_KIND]: async () => {
				outboxDueAt = null
				await flushAndSchedule(nowMs)
			},
		})
	}

	const runnerBeginModelUsage: SessionObjectShape["runnerBeginModelUsage"] = (input) =>
		withInDoRunner((runner) =>
			Effect.gen(function* () {
				// Time not yet delivered would reach a blocking machine_ms or agent_ms budget only after this request.
				if (store().countDeliverableTimeUsage(OUTBOX_STUCK_ATTEMPTS) > 0) {
					const nowMs = yield* Clock.currentTimeMillis
					yield* Effect.promise(() => flushAndSchedule(nowMs))
				}
				const snapshot = store().getSnapshot()
				// A report naming another session than this object's own is refused.
				if (
					snapshot === null ||
					snapshot.meta.tenantId === "" ||
					snapshot.meta.sessionId !== input.session_id
				) {
					return { allowed: false as const, reason: "not_found" as const }
				}
				localSessionId = input.session_id
				if (!acceptsModelRequest(snapshot.state, input)) {
					return { allowed: false as const, reason: "turn_ended" as const }
				}
				const workspaceId = input.workspace_id ?? WorkspaceId.make(snapshot.meta.tenantId)
				return yield* runner.beginModelUsage({
					session_id: input.session_id,
					workspace_id: workspaceId,
					snapshot,
					request_id: input.request_id,
					turn: input.turn,
					provider: input.provider,
					model: input.model,
					...(input.pricing_json === undefined ? {} : { pricing_json: input.pricing_json }),
					...(input.max_cost_micro_usd === undefined
						? {}
						: { max_cost_micro_usd: input.max_cost_micro_usd }),
				})
			}),
		)
	const settleAfterDeletion = (
		marker: SessionDeletionMarker,
		input: Parameters<ReturnType<typeof store>["settleCutCall"]>[0],
	) =>
		Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
			Effect.promise(async () => {
				const kept = store().settleCutCall(input, nowMs)
				if (kept) {
					await alarms().schedule({
						jobId: DELETION_CLEANUP_JOB_ID,
						kind: DELETION_CLEANUP_JOB_KIND,
						dueAt: nowMs,
						policy: "retry",
						payload: { workspace_id: marker.workspace_id },
					})
				}
				return { ok: kept, abortRunaway: false }
			}),
		)

	const runnerSettleModelUsage: SessionObjectShape["runnerSettleModelUsage"] = (input) =>
		Effect.suspend(() => {
			const marker = store().getDeletionMarker()
			return marker === null ? settleInRunner(input) : settleAfterDeletion(marker, input)
		})

	const settleInRunner: SessionObjectShape["runnerSettleModelUsage"] = (input) =>
		withInDoRunner((runner) =>
			Effect.gen(function* () {
				const snapshot = store().getSnapshot()
				if (snapshot !== null && snapshot.meta.sessionId !== input.session_id) {
					return { ok: false, abortRunaway: false }
				}
				localSessionId = input.session_id
				if (snapshot === null || snapshot.meta.tenantId === "") {
					if (input.workspace_id === undefined) {
						return { ok: false, abortRunaway: false }
					}
				}
				const meta = snapshot?.meta
				const workspaceId =
					input.workspace_id ?? WorkspaceId.make(meta === undefined ? "" : meta.tenantId)
				const agentId =
					input.agent_id ?? (meta === undefined || meta.agentId === "" ? "unknown" : meta.agentId)
				return yield* runner.settleModelUsage({
					session_id: input.session_id,
					workspace_id: workspaceId,
					agent_id: agentId,
					request_id: input.request_id,
					status: input.status,
					input_tokens: input.input_tokens,
					output_tokens: input.output_tokens,
					total_tokens: input.total_tokens,
					cost_micro_usd: input.cost_micro_usd,
					priced: input.priced,
					...(input.cost_reported === true ? { cost_reported: true } : {}),
					...(input.cached === undefined ? {} : { cached: input.cached }),
					record_workspace_budgets: input.record_workspace_budgets === true,
					budget_run_id:
						snapshot === null
							? undefined
							: decodeSessionExtendedContext(snapshot.details.system_context_json).budget_run_id,
				})
			}),
		)

	const shape: SessionObjectShape = {
		init: ({ pendingFork, opening, ends, ...input }) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					localSessionId = input.sessionId
					const currentStore = store()
					const fresh = currentStore.getSnapshot() === null
					const result = currentStore.initSession(input)
					if (fresh && ends !== undefined) {
						const payload = { workspace_id: input.tenantId }
						saveAlarmJob(options.sql, {
							jobId: "session:archive",
							kind: ARCHIVE_JOB_KIND,
							dueAt: ends.archive_at,
							payload,
							policy: "retry",
						})
						await alarms().schedule({
							jobId: DELETION_CLEANUP_JOB_ID,
							kind: DELETION_CLEANUP_JOB_KIND,
							dueAt: ends.delete_at,
							payload,
							policy: "retry",
						})
					}
					if (fresh && pendingFork === true) {
						// Written with the session itself, so a fork killed before its events are in is undone.
						await scheduleCreation({ mode: "fork" }, nowMs)
					} else if (opening !== undefined) {
						const pending = pendingCreation()
						if (fresh || pending?.mode === "open") {
							await scheduleCreation(
								result.opened || pending === undefined
									? { mode: "open", opener: opening }
									: pending,
								nowMs,
							)
						}
					}
					return result
				}),
			),
		getMeta: () => Effect.sync(() => store().getMeta()),
		getState: () => Effect.sync(() => store().getState()),
		getSnapshot: () => Effect.sync(getSnapshot),
		getUnreportedSpend: () => Effect.sync(() => store().getUnreportedSpend()),
		slot: () => Effect.sync(() => store().slot()),
		failInterruptedTurn: (fence) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const failure = store().failRunningTurn(fence, "abandon_interrupted_turn", nowMs)
					if (failure === null) {
						return false
					}
					await publishFailedTurn(failure, nowMs)
					return true
				}),
			),
		endTurnSegment: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const archiving =
						input.ending.type === "failed" && input.ending.terminal
							? currentStore.getSnapshot()
							: null
					const result = currentStore.endTurnSegment(input, nowMs)
					if (result === null || result.type === "needs_budget_stop") {
						return result
					}
					const expedite = expediteTurnEnd && result.type !== "continues"
					if (expedite) {
						expediteTurnEnd = false
					}
					// Nothing may be awaited between the commit and these alarms: together they are one write.
					await Promise.all([
						scheduleOutboxFlush(nowMs, expedite ? "immediate" : "enqueue"),
						archiving === null ? undefined : scheduleArchiveTeardown(archiving, nowMs),
						syncRecoveryAlarm(nowMs, result.state),
					])
					if (result.webhook !== null) {
						let used: PreloadedWebhookFirstPageValue | undefined
						const publishing = publishIdleWebhook(result.webhook, (page) => {
							used = page
						})
						turnWebhooks = {
							turn: input.turn,
							page: publishing.then(
								() => used,
								() => undefined,
							),
						}
						sendStoredWebhook(publishing, result.webhook.outboxSeq)
					}
					const sessionId = localSessionId ?? currentStore.getMeta().sessionId
					for (const row of result.events) {
						await publishEventIfBus(sessionId, row)
					}
					return result
				}),
			),
		archive: () =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const before = currentStore.getSnapshot()
					const archiving = currentStore.archive(nowMs)
					if (before === null || archiving === null) {
						return null
					}
					const state = currentStore.getState()
					const expedite = expediteTurnEnd && before.state.status === "running"
					if (expedite) {
						expediteTurnEnd = false
					}
					// Nothing may be awaited between the commit and these alarms: together they are one write.
					await Promise.all([
						scheduleArchiveTeardown(before, nowMs),
						scheduleOutboxFlush(nowMs, expedite ? "immediate" : "enqueue"),
						syncRecoveryAlarm(nowMs, state),
					])
					for (const row of archiving.events) {
						await publishEventIfBus(before.meta.sessionId, row)
					}
					return archiving
				}),
			),
		applyAction: (action) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const archiving = action.type === "archive" ? currentStore.getSnapshot() : null
					const wasRunning = currentStore.getState().status === "running"
					const result = currentStore.applyAction(action, nowMs)
					if (archiving !== null) {
						await scheduleArchiveTeardown(archiving, nowMs)
					}
					if (
						result.turnStarted ||
						(action.type === "resume_action" && result.state.status === "running")
					) {
						await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
					} else if (
						recoveryAlarmArmed ||
						action.type === "complete_turn" ||
						action.type === "interrupt_turn" ||
						action.type === "pause_for_action" ||
						action.type === "archive" ||
						result.failedByRecoveryExhaustion
					) {
						await syncRecoveryAlarm(nowMs, result.state)
					}
					if (expediteTurnEnd && wasRunning && result.state.status !== "running") {
						expediteTurnEnd = false
						await scheduleOutboxFlush(nowMs, "immediate")
					} else {
						await scheduleOutboxFlush(nowMs)
					}
					return result
				}),
			),
		submitUserInput: (input) =>
			Effect.gen(function* () {
				const nowMs = yield* readNow(Clock.currentTimeMillis)
				const currentStore = store()
				const result = yield* Effect.promise(async () => {
					const submitted = await currentStore.submitUserInput(input, nowMs)
					if (
						submitted.status === "started" ||
						(submitted.status === "queued" && submitted.startsWaiting === true)
					) {
						await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
						await scheduleOutboxFlush(nowMs)
					}
					return submitted
				})
				if (
					(result.status === "started" ||
						result.status === "queued" ||
						result.status === "steered") &&
					result.event !== null
				) {
					const sessionId = localSessionId ?? currentStore.getSnapshot()?.meta.sessionId
					if (sessionId !== undefined) {
						localSessionId = sessionId
						for (const row of result.status === "started" ? result.earlierEvents : []) {
							yield* publishCommittedEventEffect(sessionId, row)
						}
						yield* publishCommittedEventEffect(sessionId, result.event)
					}
				}
				return result
			}),
		listPendingInputs: () => Effect.sync(() => store().listPendingInputs()),
		dropLateInputs: (nowMs) =>
			Effect.promise(async () => {
				const error = store().dropLateInputs(nowMs)
				if (error !== null) {
					await scheduleOutboxFlush(nowMs, "immediate")
					await publishEventIfBus(store().getMeta().sessionId, error)
				}
				return store().admissionExpiresAt() !== null
			}),
		awaitAdmission: (expiresAt) =>
			Effect.gen(function* () {
				const nowMs = yield* readNow(Clock.currentTimeMillis)
				yield* Effect.promise(async () => {
					await (expiresAt === null
						? alarms().cancel(ADMISSION_JOB_ID)
						: scheduleAdmissionPoll(expiresAt, nowMs))
				})
			}),
		cancelPendingInput: (inputId) =>
			Effect.promise(async () => {
				await alarms().cancel(scheduledInputJobId(inputId))
				const cancelled = await store().cancelPendingInput(inputId)
				if (cancelled.type === "taken_back") {
					await publishEventIfBus(store().getMeta().sessionId, cancelled.mark)
				}
				return cancelled
			}),
		moveAgentVersion: (move) =>
			Effect.promise(async () => {
				const moved = store().moveAgentVersion(move)
				if (moved.type === "moved") {
					await publishEventIfBus(store().getMeta().sessionId, moved.event)
				}
				return moved
			}),
		agentVersionAt: (seq) => Effect.sync(() => store().agentVersionAt(seq)),
		steerPendingInput: (inputId, turn) =>
			Effect.promise(async () => {
				const mark = store().steerPendingInput(inputId, turn)
				if (mark !== null) {
					await publishEventIfBus(store().getMeta().sessionId, mark)
				}
				return mark
			}),
		listScheduledInputs: () => Effect.sync(() => store().listScheduledInputs()),
		scheduleUserMessage: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(() => holdUserMessage(input, nowMs)),
			),
		wakeForProcess: ({ input_id, turn, text }) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const wakes = store().nextProcessWake(turn)
					if (wakes === null) {
						return true
					}
					const said = wakes === MAX_PROCESS_WAKES ? `${text}\n${LAST_WAKE}` : text
					const actor = store().getTurnActor(turn)
					const { status } = await holdUserMessage(
						{
							input_id,
							text: said,
							blocks: [{ type: "text", text: said }],
							images: [],
							scheduled_for_ms: nowMs,
							...(actor === null ? {} : { actor }),
						},
						nowMs,
						wakes,
					)
					return status !== "full"
				}),
			),
		resultTakenBy: (turn) => Effect.sync(() => store().resultTakenBy(turn)),
		countPendingInputs: () => Effect.sync(() => store().countPendingInputs()),
		recordSubagentSession: (sessionId, turn) =>
			Effect.sync(() => store().recordSubagentSession(sessionId, turn)),
		listSubagentSessions: () => Effect.sync(() => store().listSubagentSessions()),
		importHistory: (input) => Effect.sync(() => store().importHistory(input)),
		drainPendingInputs: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const result = currentStore.drainPendingInputs(input, nowMs)
					if (result.claimed) {
						await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
						await scheduleOutboxFlush(nowMs)
					}
					return result
				}),
			),
		heartbeatRun: (runId) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.sync(() => store().heartbeatRun(runId, nowMs)),
			),
		appendEvent: (input) =>
			Effect.gen(function* () {
				const currentStore = store()
				const row = yield* Effect.promise(() => currentStore.appendEvent(input))
				const sessionId = localSessionId ?? currentStore.getSnapshot()?.meta.sessionId
				if (sessionId !== undefined) {
					localSessionId = sessionId
					yield* publishCommittedEventEffect(sessionId, row)
				}
				return row
			}),
		listEvents: (opts) => Effect.promise(() => store().readEvents(opts)),
		archiveTurns: (keepTurns) => Effect.promise(() => store().archiveTurns(keepTurns)),
		getLatestSeq: () => Effect.sync(() => store().getLatestSeq()),
		historyPassages: (input) => Effect.sync(() => store().historyPassages(input)),
		historyScope: (turn) =>
			Effect.gen(function* () {
				const snapshot = store().getSnapshot()
				if (
					!options.tenants ||
					!snapshot ||
					snapshot.state.status !== "running" ||
					snapshot.state.turn !== turn
				) {
					return null
				}
				const actor = store().getTurnActor(turn)
				if (actor === null) {
					return null
				}
				const { tenantId: workspace, sessionId } = snapshot.meta
				const scope = yield* options.tenants
					.forTenant(workspace)
					.getHistoryStore(workspace, sessionId)
				if (scope === null || scope.store.actor !== actor) {
					return null
				}
				return { workspace, actor, ids: scope.ids, skipped: scope.skipped, more: scope.more }
			}),
		searchHistory: (input) => Effect.sync(() => store().searchHistory(input)),
		readHistory: (input) => Effect.sync(() => store().readHistory(input)),
		getRun: (turn) => Effect.sync(() => store().getRun(turn)),
		getRunForEvent: (eventId) => Effect.sync(() => store().getRunForEvent(eventId)),
		findInput: (inputId) => Effect.sync(() => store().findInput(inputId)),
		getTurnActor: (turn) => Effect.sync(() => store().getTurnActor(turn)),
		getRunBudgetReport: (requestId, turn) =>
			Effect.sync(() => store().getRunBudgetReport(requestId, turn)),
		getTurnOpener: (turn) => Effect.sync(() => store().getTurnOpener(turn)),
		getFirstTurn: () => Effect.sync(() => store().getFirstTurn()),
		readTurnEvents: (turn, payloadTypes) =>
			Effect.promise(() => store().readTurnEvents(turn, payloadTypes)),
		getRunCommits: (turn) => Effect.sync(() => store().getRunCommits(turn)),
		listRuns: (opts) => Effect.sync(() => store().listRuns(opts)),
		subscribeEvents: (sessionId) =>
			Stream.unwrap(
				Effect.acquireRelease(Effect.result(localBus.open(sessionId)), (opened) =>
					Result.isSuccess(opened) ? opened.success.close : Effect.void,
				).pipe(
					Effect.map((opened) => {
						if (Result.isFailure(opened)) {
							return Stream.succeed<SessionEventStreamChunk>({
								_tag: "rejected",
								reason: "too_many_subscribers",
								limit: opened.failure.maxSubscribers,
							})
						}
						const sub = opened.success
						return Stream.concat(
							Stream.succeed<SessionEventStreamChunk>({
								_tag: "ready",
								latestSeq: store().getLatestSeq(),
							}),
							sub.stream.pipe(
								Stream.map((row): SessionEventStreamChunk => ({ _tag: "event", row })),
							),
						)
					}),
				),
			),
		recordStep: (input) => Effect.promise(() => store().recordStep(input)),
		exportForkSnapshot: (atSeq, exportOptions) =>
			Effect.promise(() => store().exportFork(atSeq, exportOptions)),
		importForkEvents: (events, headCommitId, importOptions) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(() => {
					if (pendingCreation()?.mode === "fork") {
						holdForInline(CREATION_JOB_ID, nowMs)
					}
					return store().importForkEvents(events, headCommitId, importOptions)
				}),
			),
		receiveTenantBudgetStop: () =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const result = currentStore.applyAction({ type: "tenant_budget_stop" }, nowMs)
					if (recoveryAlarmArmed) {
						await syncRecoveryAlarm(nowMs, result.state)
					}
					await scheduleOutboxFlush(nowMs)
					return result
				}),
			),
		getDetails: () => Effect.sync(() => store().getDetails()),
		patchDetails: (patch) => Effect.sync(() => store().patchDetails(patch)),
		patchSettings: (patch, context) => Effect.sync(() => store().patchSettings(patch, context)),
		selectRuntime: (next) => Effect.sync(() => store().selectRuntime(next)),
		changeMount: (change) => Effect.sync(() => store().changeMount(change)),
		putToolConfirmation: (input) =>
			Effect.promise(async () => {
				const stored = store().putToolConfirmation(input)
				if (stored.status === "pending" && stored.expires_at !== null) {
					await scheduleActionExpiry(stored.expires_at)
				}
				return stored
			}),
		getToolConfirmation: (id) => Effect.sync(() => store().getToolConfirmation(id)),
		commitToolAnswer: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const current = store()
					if (current.getState().status === "paused") {
						// If the isolate exits after committing, the alarm still drives the resumed segment.
						await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
					}
					const answer = await current.commitToolAnswer(input)
					if (answer !== null) {
						const { sessionId } = current.getMeta()
						for (const row of [answer.event, answer.status]) {
							if (row !== undefined) {
								await publishEventIfBus(sessionId, row)
							}
						}
						if (answer.fork !== null) {
							await scheduleOutboxFlush(nowMs)
						}
					}
					return answer
				}),
			),
		resolveToolConfirmation: (input) => Effect.sync(() => store().resolveToolConfirmation(input)),
		callToolUrl,
		answerToolCallback,
		listPendingToolConfirmations: (turn) =>
			Effect.sync(() => store().listPendingToolConfirmations(turn)),
		putSessionOutputs: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const { record, webhook } = currentStore.putSessionOutputs(input)
					// Nothing may be awaited between the commit and this alarm: together they are one write.
					await scheduleOutboxFlush(nowMs)
					// The runner waits for the save before it starts the next queued message, so the save does not wait here.
					const read = turnWebhooks?.turn === record.turn ? turnWebhooks.page : undefined
					sendStoredWebhook(
						Promise.resolve(read).then((page) => publishOutputsWebhook(webhook, page)),
						webhook.outboxSeq,
					)
					return record
				}),
			),
		getSessionOutputs: (turn) => Effect.sync(() => store().getSessionOutputs(turn)),
		listSessionOutputs: (opts) => Effect.sync(() => store().listSessionOutputs(opts)),
		admitModelRequest: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.sync(() => store().admitModelRequest(input, nowMs)),
			),
		admitSubagentRequest: (input) => Effect.sync(() => store().admitSubagentRequest(input)),
		recordSubagentSpend: (report) => Effect.sync(() => store().recordSubagentSpend(report)),
		spentLimit: (turn) => Effect.sync(() => store().spentLimit(turn)),
		settleModelRequest: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const result = currentStore.settleModelRequest(input)
					await scheduleOutboxFlush(nowMs)
					return result
				}),
			),
		getModelRequest: (requestId) => Effect.sync(() => store().getModelRequest(requestId)),
		listModelRequests: (opts) => Effect.sync(() => store().listModelRequests(opts)),
		getUsageSummary: () => Effect.sync(() => store().getUsageSummary()),
		forkAttempt: (identity) =>
			Effect.sync(() => {
				const status = store().forkAttempt(identity)
				return status === "pending" && pendingCreation()?.mode !== "fork" ? "conflict" : status
			}),
		claimIdempotency: (input) => Effect.sync(() => store().claimIdempotency(input)),
		flushTenantOutbox: () =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(() => flushAndSchedule(nowMs)),
			),
		expediteTurnEndSync: () =>
			Effect.sync(() => {
				expediteTurnEnd = true
			}),
		pendingOutboxCount: () => Effect.sync(() => store().countPendingOutbox()),
		requestDeletion: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const marker = currentStore.getDeletionMarker()
					if (marker !== null) {
						return marker.workspace_id === input.workspaceId
					}
					const snapshot = currentStore.getSnapshot()
					if (snapshot === null || snapshot.meta.tenantId !== input.workspaceId) {
						return false
					}
					holdForInline(DELETION_CLEANUP_JOB_ID, nowMs)
					await alarms().schedule({
						jobId: DELETION_CLEANUP_JOB_ID,
						kind: DELETION_CLEANUP_JOB_KIND,
						dueAt: nowMs,
						payload: { workspace_id: input.workspaceId },
						policy: "retry",
					})
					return true
				}),
			),
		beginDeletion: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(() => startDeletion({ ...input, retireId: true }, nowMs)),
			),
		settleArchiveWebhook: () =>
			Effect.promise(async () => {
				const job = alarms()
					.list()
					.find((candidate) => candidate.jobId === ARCHIVE_TEARDOWN_JOB_ID)
				if (job === undefined) {
					return
				}
				const payload = decodeArchiveTeardownPayload(job.payloadJson)
				if (payload.webhook_pending) {
					await alarms().schedule({
						jobId: ARCHIVE_TEARDOWN_JOB_ID,
						kind: ARCHIVE_TEARDOWN_JOB_KIND,
						dueAt: job.dueAt,
						payload: { ...payload, webhook_pending: false },
						policy: "retry",
					})
				}
			}),
		driveArchiveTeardown: () =>
			Effect.promise(() => executeArchiveTeardown()).pipe(
				Effect.timeoutOption(ARCHIVE_TEARDOWN_WAIT),
				Effect.map(Option.getOrElse(() => false)),
			),
		driveDeletionCleanup: () => Effect.promise(() => executeDeletionCleanup()),
		beginPublish: (fork) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					if (store().getSnapshot() === null || store().getDeletionMarker() !== null) {
						return false
					}
					if (fork !== undefined && !store().completeFork(fork)) {
						return false
					}
					await scheduleCreation({ mode: "publish" }, nowMs)
					return true
				}),
			),
		finishPublish: () =>
			Effect.promise(async () => {
				if (pendingCreation()?.mode === "publish") {
					inlineHolds.delete(CREATION_JOB_ID)
					await alarms().cancel(CREATION_JOB_ID)
				}
			}),
		abandonFork: () => abandonCreation("fork"),
		abandonOpen: (opener) => abandonCreation("open", opener),
		erase: () => Effect.promise(eraseObject),
		runnerOpenSession: (input) =>
			withInDoRunner((runner) =>
				Effect.gen(function* () {
					localSessionId = input.session_id
					const { existed } = yield* runner.openSession(input)
					const snap = store().getSnapshot()
					if (snap === null) {
						return yield* Effect.die(new Error(`Failed to read opened session ${input.session_id}`))
					}
					return { ...snap, existed }
				}).pipe(
					Effect.catchTag("WorkspaceModelUnset", ({ message }) =>
						Effect.succeed({ refused: message }),
					),
				),
			),
		runnerSendInitialMessages: (input) =>
			withInDoRunner((runner) => {
				localSessionId = input.session_id
				return runner.sendInitialMessages(input)
			}),
		runnerSendUserMessage: (input) =>
			withInDoRunner((runner) => {
				localSessionId = input.session_id
				return runner.sendUserMessage(input)
			}),
		runnerSteerQueuedMessage: (input) =>
			withInDoRunner((runner) => {
				localSessionId = input.session_id
				return runner.steerQueuedMessage(input)
			}),
		runnerSendSystemMessage: (input) =>
			withInDoRunner((runner) => {
				localSessionId = input.session_id
				return runner.sendSystemMessage(input)
			}),
		runnerChangeContext: (input) =>
			withInDoRunner((runner) => {
				localSessionId = input.session_id
				return runner.changeContext(input)
			}),
		runnerSendUserInterrupt: (input) =>
			withInDoRunner((runner) => {
				localSessionId = input.session_id
				return runner.sendUserInterrupt(input)
			}),
		runnerAnswerToolConfirmation: (input) =>
			withInDoRunner((runner) => {
				localSessionId = input.session_id
				return runner.answerToolConfirmation(input)
			}),
		runnerReturnCustomToolResult: (input) =>
			withInDoRunner((runner) => {
				localSessionId = input.session_id
				return runner.returnCustomToolResult(input)
			}),
		runnerArchiveSession: (sessionId, workspaceId) =>
			withInDoRunner((runner) =>
				Effect.gen(function* () {
					localSessionId = sessionId
					const archived = yield* runner.archiveSession(sessionId, workspaceId)
					return archived === null ? null : getSnapshot()
				}),
			),
		runnerDeleteSession: (sessionId, workspaceId) =>
			withInDoRunner((runner) => {
				localSessionId = sessionId
				return runner.deleteSession(sessionId, workspaceId)
			}),
		runnerWaitForTurnSettlement: (sessionId, turn, timeoutMs) =>
			withInDoRunner((runner) =>
				Effect.gen(function* () {
					localSessionId = sessionId
					const result = yield* runner.waitForTurnSettlement(
						sessionId,
						turn,
						Duration.millis(Math.max(0, timeoutMs)),
					)
					return {
						settled: result.settled,
						snapshot: result.snapshot === null ? null : store().getSnapshot(),
					}
				}),
			),
		runnerBeginModelUsage,
		runnerSettleModelUsage,
		beginModelUsage: (input) =>
			Effect.gen(function* () {
				yield* decodeUsagePricing(input.pricing_json)
				const outcome = yield* runnerBeginModelUsage({
					session_id: SessionId.make(input.session_id),
					request_id: input.request_id,
					turn: input.turn,
					provider: input.provider,
					model: input.model,
					pricing_json: input.pricing_json,
					...(input.max_cost_micro_usd === undefined
						? {}
						: { max_cost_micro_usd: input.max_cost_micro_usd }),
				})
				if (outcome.allowed) {
					return { ok: true as const, capped: outcome.capped === true }
				}
				if (outcome.reason === "turn_ended") {
					return { ok: false as const, turn_ended: true as const }
				}
				return outcome.reason === "not_found"
					? { ok: false as const }
					: { ok: false as const, stop_reason: outcome.reason }
			}).pipe(Effect.orElseSucceed(() => ({ ok: false as const }))),
		settleModelUsage: (input) => {
			const inputTokens =
				input.input_tokens + input.cache_creation_input_tokens + input.cache_read_input_tokens
			return runnerSettleModelUsage({
				session_id: SessionId.make(input.session_id),
				request_id: input.request_id,
				status: input.close_unadmitted === true ? "failed" : "settled",
				input_tokens: inputTokens,
				output_tokens: input.output_tokens,
				total_tokens: inputTokens + input.output_tokens,
				cost_micro_usd: input.cost.micro_usd ?? 0,
				priced: input.cost.type !== "unknown",
				...(input.cost.type === "provider_reported" ? { cost_reported: true } : {}),
				cached: {
					cache_read_tokens: input.cache_read_input_tokens,
					cache_write_5m_tokens: input.cache_creation_5m_input_tokens,
					cache_write_1h_tokens: input.cache_creation_1h_input_tokens,
				},
				record_workspace_budgets: input.usage_known,
			})
		},
	}

	return {
		...shape,
		resume: async (nowMs) => {
			const next = store().nextOutboxAttemptAt()
			// A session is opened inside its own object, so what opened this one ended with the last start.
			if (pendingCreation()?.mode === "open") {
				await eraseObject()
				return
			}
			if (next !== null) {
				const job = sqlOne(
					options.sql,
					"SELECT due_at FROM alarm_jobs WHERE job_id = ?",
					OUTBOX_FLUSH_JOB_ID,
				)
				const dueAt = Math.max(next, nowMs + OUTBOX_INITIAL_DELAY_MS)
				if (job === undefined || rowNumber(job, "due_at") > dueAt) {
					await alarms().schedule(outboxJob(dueAt))
					outboxDueAt = dueAt
					return
				}
				outboxDueAt = rowNumber(job, "due_at")
			}
			await alarms().resume(nowMs)
		},
		fireAlarm,
		get store() {
			return store()
		},
	}
}

// Fields it doesn't know are ignored: a newer release may have stored a snapshot with one more.
const decodeUsagePricing = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelPricingSnapshot))

// Alchemy gives an object its own namespace without the class's type.
const isSessionNamespace = (
	namespace: Cloudflare.DurableObject,
): namespace is Effect.Success<typeof SessionDO> => namespace.LogicalId === "SessionDO"

/** Live `SessionDO` Durable Object implementation backed by SQLite, R2 spillover, in-DO runner, and tenant outbox delivery. */
export const SessionDOLive = SessionDO.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
			const namespace = yield* Cloudflare.DurableObjectScope
			if (!isSessionNamespace(namespace)) {
				return yield* Effect.die(new Error(`SessionDO runs in ${namespace.LogicalId}`))
			}
			const sessionClient = yield* makeSessionClient(namespace, "SessionDO")
			const tenants = Option.getOrUndefined(yield* Effect.serviceOption(TenantClient))
			const repos = Option.getOrUndefined(yield* Effect.serviceOption(RepoClient))
			const fileStore = Option.getOrUndefined(yield* Effect.serviceOption(FileStore))
			const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
			const resourceEvents = yield* ResourceEvents
			const automations = Option.getOrUndefined(yield* Effect.serviceOption(AutomationClient))
			const turnExecutor = Option.getOrUndefined(yield* Effect.serviceOption(TurnExecutor))
			const traces = Option.getOrUndefined(yield* Effect.serviceOption(TraceTransport))
			const workspaces = Option.getOrUndefined(yield* Effect.serviceOption(SessionWorkspaces))
			const connections = Option.getOrUndefined(yield* Effect.serviceOption(ConnectionExecutor))
			const providerCredentialRegistry = yield* ProviderCredentialRegistry
			const writer = yield* MetricWriter
			const metrics = yield* Metrics
			const digest = Option.getOrUndefined(yield* Effect.serviceOption(Digest.Digest))
			const random = Option.getOrUndefined(yield* Effect.serviceOption(SecureRandom.SecureRandom))
			const eventBus = Option.getOrUndefined(yield* Effect.serviceOption(SessionEventBus))
			const evalSettlement = Option.getOrUndefined(yield* Effect.serviceOption(EvalSettlement))
			const recoveryTickMs = yield* SessionRecoveryTickMs
			return {
				state,
				bucket,
				sessionClient,
				tenants,
				repos,
				fileStore,
				webhookEvents,
				resourceEvents,
				automations,
				turnExecutor,
				workspaces,
				traces,
				connections,
				providerCredentialRegistry,
				metrics,
				writer,
				digest,
				random,
				eventBus,
				evalSettlement,
				recoveryTickMs,
			}
		}),
		({
			state,
			bucket,
			sessionClient,
			tenants,
			repos,
			fileStore,
			webhookEvents,
			resourceEvents,
			automations,
			turnExecutor,
			workspaces,
			traces,
			connections,
			providerCredentialRegistry,
			metrics,
			writer,
			digest,
			random,
			eventBus,
			evalSettlement,
			recoveryTickMs,
		}) =>
			Effect.gen(function* () {
				const runtime = yield* RuntimeContext
				const baseContext = Context.add(
					yield* Effect.context<never>(),
					TurnTelemetryCaller,
					"SessionDO",
				)
				const runWith = Effect.runPromiseWith(baseContext)
				const telemetry = yield* readTurnTelemetryReporter
				const { storage } = state.raw
				const sql = wrapDurableObjectSql(
					instrumentDurableObjectSql("SessionDO", storage, telemetry, (p) =>
						state.raw.waitUntil(p),
					),
				)

				const observe = observeDatabase("SessionDO", sql, writer)
				const controller = makeSessionObjectController({
					sql,
					sessionClient,
					alarmPlatform: yield* makeObjectAlarms("SessionDO"),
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
						delete: (key) =>
							runWith(bucket.delete(key).pipe(Effect.provideService(RuntimeContext, runtime))),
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
					...(fileStore === undefined ? {} : { fileStore }),
					...(webhookEvents === undefined ? {} : { webhookEvents }),
					resourceEvents,
					...(automations === undefined ? {} : { automations }),
					...(turnExecutor === undefined ? {} : { turnExecutor }),
					...(workspaces === undefined ? {} : { workspaces }),
					...(traces === undefined ? {} : { traces }),
					...(connections === undefined ? {} : { connections }),
					providerCredentialRegistry,
					metrics,
					...(digest === undefined ? {} : { digest }),
					...(random === undefined ? {} : { random }),
					...(eventBus === undefined ? {} : { eventBus }),
					...(evalSettlement === undefined ? {} : { evalSettlement }),
					recoveryTickMs,
					waitUntil: (p) => state.raw.waitUntil(p),
					runEffect: runWith,
				})

				yield* Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(() => controller.resume(nowMs)),
				)
				const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(() => controller.fireAlarm(nowMs)),
					).pipe(Effect.ensuring(observe))

				return {
					alarm,
					init: controller.init,
					getMeta: controller.getMeta,
					getState: controller.getState,
					getSnapshot: controller.getSnapshot,
					getUnreportedSpend: controller.getUnreportedSpend,
					slot: controller.slot,
					applyAction: controller.applyAction,
					failInterruptedTurn: controller.failInterruptedTurn,
					endTurnSegment: controller.endTurnSegment,
					archive: controller.archive,
					submitUserInput: controller.submitUserInput,
					listPendingInputs: controller.listPendingInputs,
					cancelPendingInput: controller.cancelPendingInput,
					moveAgentVersion: controller.moveAgentVersion,
					agentVersionAt: controller.agentVersionAt,
					steerPendingInput: controller.steerPendingInput,
					listScheduledInputs: controller.listScheduledInputs,
					scheduleUserMessage: controller.scheduleUserMessage,
					wakeForProcess: controller.wakeForProcess,
					resultTakenBy: controller.resultTakenBy,
					countPendingInputs: controller.countPendingInputs,
					recordSubagentSession: controller.recordSubagentSession,
					listSubagentSessions: controller.listSubagentSessions,
					importHistory: controller.importHistory,
					drainPendingInputs: controller.drainPendingInputs,
					heartbeatRun: controller.heartbeatRun,
					appendEvent: controller.appendEvent,
					listEvents: controller.listEvents,
					archiveTurns: controller.archiveTurns,
					getLatestSeq: controller.getLatestSeq,
					historyPassages: controller.historyPassages,
					historyScope: controller.historyScope,
					searchHistory: controller.searchHistory,
					readHistory: controller.readHistory,
					getRun: controller.getRun,
					getRunForEvent: controller.getRunForEvent,
					findInput: controller.findInput,
					getTurnActor: controller.getTurnActor,
					getRunBudgetReport: controller.getRunBudgetReport,
					getTurnOpener: controller.getTurnOpener,
					getFirstTurn: controller.getFirstTurn,
					readTurnEvents: controller.readTurnEvents,
					getRunCommits: controller.getRunCommits,
					listRuns: controller.listRuns,
					subscribeEvents: controller.subscribeEvents,
					recordStep: controller.recordStep,
					exportForkSnapshot: controller.exportForkSnapshot,
					importForkEvents: controller.importForkEvents,
					receiveTenantBudgetStop: controller.receiveTenantBudgetStop,
					getDetails: controller.getDetails,
					patchDetails: controller.patchDetails,
					patchSettings: controller.patchSettings,
					selectRuntime: controller.selectRuntime,
					changeMount: controller.changeMount,
					putToolConfirmation: controller.putToolConfirmation,
					getToolConfirmation: controller.getToolConfirmation,
					callToolUrl: controller.callToolUrl,
					answerToolCallback: controller.answerToolCallback,
					resolveToolConfirmation: controller.resolveToolConfirmation,
					commitToolAnswer: controller.commitToolAnswer,
					listPendingToolConfirmations: controller.listPendingToolConfirmations,
					putSessionOutputs: controller.putSessionOutputs,
					getSessionOutputs: controller.getSessionOutputs,
					listSessionOutputs: controller.listSessionOutputs,
					admitModelRequest: controller.admitModelRequest,
					admitSubagentRequest: controller.admitSubagentRequest,
					recordSubagentSpend: controller.recordSubagentSpend,
					spentLimit: controller.spentLimit,
					settleModelRequest: controller.settleModelRequest,
					getModelRequest: controller.getModelRequest,
					listModelRequests: controller.listModelRequests,
					getUsageSummary: controller.getUsageSummary,
					forkAttempt: controller.forkAttempt,
					claimIdempotency: controller.claimIdempotency,
					flushTenantOutbox: controller.flushTenantOutbox,
					expediteTurnEndSync: controller.expediteTurnEndSync,
					pendingOutboxCount: controller.pendingOutboxCount,
					requestDeletion: controller.requestDeletion,
					beginDeletion: controller.beginDeletion,
					driveDeletionCleanup: controller.driveDeletionCleanup,
					beginPublish: controller.beginPublish,
					finishPublish: controller.finishPublish,
					abandonFork: controller.abandonFork,
					abandonOpen: controller.abandonOpen,
					settleArchiveWebhook: controller.settleArchiveWebhook,
					driveArchiveTeardown: controller.driveArchiveTeardown,
					erase: controller.erase,
					runnerOpenSession: controller.runnerOpenSession,
					runnerSendInitialMessages: controller.runnerSendInitialMessages,
					runnerSendUserMessage: controller.runnerSendUserMessage,
					runnerSteerQueuedMessage: controller.runnerSteerQueuedMessage,
					runnerSendSystemMessage: controller.runnerSendSystemMessage,
					runnerChangeContext: controller.runnerChangeContext,
					runnerSendUserInterrupt: controller.runnerSendUserInterrupt,
					runnerAnswerToolConfirmation: controller.runnerAnswerToolConfirmation,
					runnerReturnCustomToolResult: controller.runnerReturnCustomToolResult,
					runnerArchiveSession: controller.runnerArchiveSession,
					runnerDeleteSession: controller.runnerDeleteSession,
					runnerWaitForTurnSettlement: controller.runnerWaitForTurnSettlement,
					awaitAdmission: controller.awaitAdmission,
					dropLateInputs: controller.dropLateInputs,
					runnerBeginModelUsage: controller.runnerBeginModelUsage,
					runnerSettleModelUsage: controller.runnerSettleModelUsage,
					beginModelUsage: controller.beginModelUsage,
					settleModelUsage: controller.settleModelUsage,
				} satisfies SessionObjectShape & Cloudflare.DurableObjectShape
			}).pipe(withObjectLogs(() => ({ session_id: state.raw.id.name }))),
	),
)
