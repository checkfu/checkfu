import * as Cloudflare from "@alchemy.run/cloudflare"
import { DELETED } from "@checkfu/domain/Listing"
import { Harness, OutputsSaver, SessionId, submittedSessionEventId } from "@checkfu/domain/Session"
import { WebhookEvents } from "@checkfu/domain/Webhook"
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
import { BackgroundWaitUntil } from "../CloudflareWaitUntil.ts"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import type { ProviderCredentialAdminCalls } from "../Connection/ProviderCredentialRegistry.ts"
import { FileStore } from "../Files/FileStore.ts"
import type { FileStoreService } from "../Files/FileStore.ts"
import { OutputsSaverLive } from "../Files/OutputsSaverLive.ts"
import { SessionHarnessLive } from "../Harness/SessionHarness.ts"
import { TurnExecutor } from "../Harness/TurnExecutor.ts"
import type { TurnExecutorService } from "../Harness/TurnExecutor.ts"
import { Metrics } from "../Metrics.ts"
import type { MetricsService } from "../Metrics.ts"
import { RepoClient } from "../Repo/RepoClient.ts"
import type { RepoClientService } from "../Repo/RepoClient.ts"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import type { AlarmPlatformPort } from "../Sqlite/AlarmJobs.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import {
	TurnTelemetryCaller,
	instrumentDurableObjectSql,
	readTurnTelemetryReporter,
} from "../Sqlite/TurnTelemetry.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import type { AutomationClientService } from "../Workflow/AutomationClient.ts"
import { SessionWorkspaces } from "../Workspace/SessionWorkspaces.ts"
import { SessionClient } from "./SessionClient.ts"
import type { SessionClientService } from "./SessionClient.ts"
import { SessionDO } from "./SessionDoDef.ts"
import type { SessionObjectShape } from "./SessionDoDef.ts"
import { SessionEventBus, makeSessionEventBus } from "./SessionEventBus.ts"
import type {
	SessionEventBusOptions,
	SessionEventBusService,
	SessionEventStreamChunk,
} from "./SessionEventBus.ts"
import { makeSessionRunner } from "./SessionRunner.ts"
import type { SessionRunnerService } from "./SessionRunner.ts"
import {
	EMPTY_MODEL_USAGE,
	EMPTY_PREVIEW_STATE,
	decodeSessionExtendedContext,
} from "./SessionSnapshotCodec.ts"
import {
	RECOVERY_TICK_INTERVAL_MS,
	SessionRecoveryTickMs,
	isAutoDrainableStopReason,
} from "./SessionState.ts"
import type { SessionCoreState } from "./SessionState.ts"
import {
	decodeSessionStatusSyncOutboxPayload,
	decodeSessionUsageSettlementOutboxPayload,
	makeSessionStore,
} from "./SessionStore.ts"
import type {
	OutboxFlushResult,
	SessionEventRow,
	SessionOutboxItem,
	SessionSnapshot,
	SessionSpilloverR2Port,
	SessionStore,
} from "./SessionStore.ts"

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

/** Service interface invoked by `SessionDO` alarms to resume stale runs or drain pending inputs. */
export interface SessionRecoveryDriverService {
	readonly recoverSession: (sessionId: string, workspaceId: string) => Effect.Effect<void>
}

/** Service interface invoked by `SessionDO` deletion cleanup alarms for idempotent workspace teardown. */
export interface SessionDeletionDriverService {
	readonly discardWorkspace: (sessionId: string) => Effect.Effect<void>
}

/** Configuration accepted by `makeSessionObjectController` for live `SessionDO` instances and tests. */
export interface SessionObjectControllerOptions {
	readonly sql: DoSql
	readonly alarmPlatform: AlarmPlatformPort
	readonly now?: () => number
	readonly spillover?: SessionSpilloverR2Port
	readonly tenants?: TenantClientService
	readonly repos?: RepoClientService
	readonly sessionClient?: SessionClientService
	readonly fileStore?: FileStoreService
	readonly webhookEvents?: WebhookEvents["Service"]
	readonly automations?: AutomationClientService
	readonly turnExecutor?: TurnExecutorService
	readonly workspaces?: SessionWorkspaces["Service"]
	readonly providerCredentialRegistry?: ProviderCredentialAdminCalls | null
	readonly metrics?: MetricsService
	readonly digest?: Digest.Digest["Service"]
	readonly random?: SecureRandom.SecureRandom["Service"]
	readonly harness?: Harness["Service"]
	readonly outputsSaver?: OutputsSaver["Service"]
	readonly recoveryDriver?: SessionRecoveryDriverService
	readonly deletionDriver?: SessionDeletionDriverService
	readonly eventBus?: SessionEventBusService
	readonly eventBusOptions?: SessionEventBusOptions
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
				options.tenants
					.forTenant(marker.workspace_id)
					.recordListingRows(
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
					)
					.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO")),
			)
			await runEffect(
				options.tenants.directory
					.deleteSessionDirectory(marker.session_id)
					.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO")),
			)
		}
		if (options.repos !== undefined && marker.lineage_id.length > 0) {
			const refs = Array.from(
				new Set([marker.ref_name, marker.harness_home_ref].filter((ref) => ref.length > 0)),
			)
			if (refs.length > 0) {
				await runEffect(
					options.repos
						.forLineage(marker.lineage_id)
						.deleteRefsAndGc(refs)
						.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO")),
				)
			}
		}
		if (options.deletionDriver !== undefined) {
			await runEffect(
				options.deletionDriver
					.discardWorkspace(marker.session_id)
					.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO")),
			)
		} else if (options.workspaces !== undefined) {
			await runEffect(
				Effect.orDie(options.workspaces.discardWorkspace(marker.session_id)).pipe(
					Effect.provideService(TurnTelemetryCaller, "SessionDO"),
				),
			)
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
			return options.sessionClient !== undefined
				? options.sessionClient.forSession(sessionId)
				: shape
		},
	}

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
		if (options.outputsSaver !== undefined) {
			return Effect.succeed(options.outputsSaver)
		}
		if (options.workspaces === undefined || options.fileStore === undefined) {
			return Effect.undefined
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
				digestLayer,
				...(options.webhookEvents === undefined
					? []
					: [Layer.succeed(WebhookEvents, options.webhookEvents)]),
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
					const harness = yield* buildInDoHarness(tenants)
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
				tenantClient
					.forTenant(payload.workspaceId)
					.recordUsageLedgerRow({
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
					})
					.pipe(Effect.provideService(TurnTelemetryCaller, "SessionDO:outbox")),
			)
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
		const currentStore = store()
		if (currentStore.getDeletionMarker() === null) {
			currentStore.pruneIdempotency(nowMs)
		}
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

	const runnerBeginModelUsage: SessionObjectShape["runnerBeginModelUsage"] = (input) =>
		withInDoRunner((runner) =>
			Effect.gen(function* () {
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
				if (snapshot.state.status !== "running" || snapshot.state.turn !== input.turn) {
					return { allowed: false as const, reason: "turn_ended" as const }
				}
				const workspaceId = input.workspace_id ?? WorkspaceId.make(snapshot.meta.tenantId)
				return yield* runner.beginModelUsage({
					session_id: input.session_id,
					workspace_id: workspaceId,
					agent_id: snapshot.meta.agentId,
					request_id: input.request_id,
					turn: input.turn,
					provider: input.provider,
					model: input.model,
					...(input.pricing_json === undefined ? {} : { pricing_json: input.pricing_json }),
				})
			}),
		)
	const runnerSettleModelUsage: SessionObjectShape["runnerSettleModelUsage"] = (input) =>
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
				const prev = input.model === undefined ? store().getModelRequest(input.request_id) : null
				const model = input.model ?? (prev === null || prev.model === "" ? "unknown" : prev.model)
				const nowMs = yield* readNow(Clock.currentTimeMillis)
				const settled = yield* runner.settleModelUsage({
					session_id: input.session_id,
					workspace_id: workspaceId,
					agent_id: agentId,
					request_id: input.request_id,
					model,
					status: input.status,
					input_tokens: input.input_tokens,
					output_tokens: input.output_tokens,
					total_tokens: input.total_tokens,
					cost_micro_usd: input.cost_micro_usd,
					priced: input.priced,
					...(input.cost_reported === true ? { cost_reported: true } : {}),
					record_workspace_budgets: input.record_workspace_budgets === true,
					now_ms: nowMs,
				})
				return settled
			}),
		)

	const shape: SessionObjectShape = {
		init: (input) =>
			Effect.sync(() => {
				localSessionId = input.sessionId
				return store().initSession(input)
			}),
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
			Effect.gen(function* () {
				const nowMs = yield* readNow(Clock.currentTimeMillis)
				const currentStore = store()
				const result = yield* Effect.promise(async () => {
					const submitted = await currentStore.submitUserInput(input, nowMs)
					if (submitted.status === "started") {
						await scheduleRecoveryAlarm(nowMs + recoveryTickMs)
						if (!outboxAlarmArmed && currentStore.countPendingOutbox() > 0) {
							await scheduleOutboxFlush(nowMs)
						}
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
						yield* publishCommittedEventEffect(sessionId, result.event)
					}
				}
				return result
			}),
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
		listEvents: (opts) => Effect.sync(() => store().listEvents(opts)),
		getLatestSeq: () => Effect.sync(() => store().getLatestSeq()),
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
		rebuildSeedForContainer: (maxRecentSteps) =>
			Effect.sync(() => store().rebuildSeedForContainer(maxRecentSteps)),
		exportForkSnapshot: (atSeq, exportOptions) =>
			Effect.sync(() => store().exportForkSnapshot(atSeq, exportOptions)),
		importForkEvents: (events, headCommitId, importOptions) =>
			Effect.promise(() => store().importForkEvents(events, headCommitId, importOptions)),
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
		admitModelRequest: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.sync(() => store().admitModelRequest(input, nowMs)),
			),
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
		runnerOpenSession: (input) =>
			withInDoRunner((runner) =>
				Effect.gen(function* () {
					localSessionId = input.session_id
					yield* runner.openSession(input)
					const snap = store().getSnapshot()
					if (snap === null) {
						return yield* Effect.die(new Error(`Failed to read opened session ${input.session_id}`))
					}
					return snap
				}),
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
		runnerSendSystemMessage: (input) =>
			withInDoRunner((runner) => {
				localSessionId = input.session_id
				return runner.sendSystemMessage(input)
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
					return archived === null ? null : store().getSnapshot()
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
				})
				if (outcome.allowed) {
					return { ok: true as const }
				}
				return outcome.reason === "not_found" || outcome.reason === "turn_ended"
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
				record_workspace_budgets: input.usage_known,
			}).pipe(Effect.map(({ ok }) => ({ ok })))
		},
	}

	return {
		...shape,
		fireAlarm,
		get store() {
			return store()
		},
	}
}

const decodeUsagePricing = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelPricingSnapshot), {
	onExcessProperty: "error",
})

/** Live `SessionDO` Durable Object implementation backed by SQLite, R2 spillover, in-DO runner, and tenant outbox delivery. */
export const SessionDOLive = SessionDO.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
			const tenants = Option.getOrUndefined(yield* Effect.serviceOption(TenantClient))
			const repos = Option.getOrUndefined(yield* Effect.serviceOption(RepoClient))
			const fileStore = Option.getOrUndefined(yield* Effect.serviceOption(FileStore))
			const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
			const automations = Option.getOrUndefined(yield* Effect.serviceOption(AutomationClient))
			const turnExecutor = Option.getOrUndefined(yield* Effect.serviceOption(TurnExecutor))
			const workspaces = Option.getOrUndefined(yield* Effect.serviceOption(SessionWorkspaces))
			const providerCredentialRegistry = yield* ProviderCredentialRegistry
			const metrics = yield* Metrics
			const digest = Option.getOrUndefined(yield* Effect.serviceOption(Digest.Digest))
			const random = Option.getOrUndefined(yield* Effect.serviceOption(SecureRandom.SecureRandom))
			const eventBus = Option.getOrUndefined(yield* Effect.serviceOption(SessionEventBus))
			const recoveryTickMs = yield* SessionRecoveryTickMs
			return {
				state,
				bucket,
				tenants,
				repos,
				fileStore,
				webhookEvents,
				automations,
				turnExecutor,
				workspaces,
				providerCredentialRegistry,
				metrics,
				digest,
				random,
				eventBus,
				recoveryTickMs,
			}
		}),
		({
			state,
			bucket,
			tenants,
			repos,
			fileStore,
			webhookEvents,
			automations,
			turnExecutor,
			workspaces,
			providerCredentialRegistry,
			metrics,
			digest,
			random,
			eventBus,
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
					...(automations === undefined ? {} : { automations }),
					...(turnExecutor === undefined ? {} : { turnExecutor }),
					...(workspaces === undefined ? {} : { workspaces }),
					providerCredentialRegistry,
					metrics,
					...(digest === undefined ? {} : { digest }),
					...(random === undefined ? {} : { random }),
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
					subscribeEvents: controller.subscribeEvents,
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
					admitModelRequest: controller.admitModelRequest,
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
					runnerOpenSession: controller.runnerOpenSession,
					runnerSendInitialMessages: controller.runnerSendInitialMessages,
					runnerSendUserMessage: controller.runnerSendUserMessage,
					runnerSendSystemMessage: controller.runnerSendSystemMessage,
					runnerSendUserInterrupt: controller.runnerSendUserInterrupt,
					runnerAnswerToolConfirmation: controller.runnerAnswerToolConfirmation,
					runnerReturnCustomToolResult: controller.runnerReturnCustomToolResult,
					runnerArchiveSession: controller.runnerArchiveSession,
					runnerDeleteSession: controller.runnerDeleteSession,
					runnerWaitForTurnSettlement: controller.runnerWaitForTurnSettlement,
					runnerBeginModelUsage: controller.runnerBeginModelUsage,
					runnerSettleModelUsage: controller.runnerSettleModelUsage,
					beginModelUsage: controller.beginModelUsage,
					settleModelUsage: controller.settleModelUsage,
				} satisfies SessionObjectShape & Cloudflare.DurableObjectShape
			}),
	),
)
