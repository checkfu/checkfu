import { tenantCalls } from "./TenantCalls.ts"
import { previousReleaseCalls } from "./PreviousRelease.ts"
import * as Context from "effect/Context"
import { MetricWriter } from "../MetricWriter.ts"
import { observeDatabase } from "../Sqlite/DatabasePressure.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { makeObjectAlarms } from "../Sqlite/ObjectAlarms.ts"
import type { TenantRunIndexRecord } from "./TenantRunIndex.ts"
import type { FailureIssueStatus } from "./TenantFailureIssues.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import { instrumentDurableObjectSql, readTurnTelemetryReporter } from "../Sqlite/TurnTelemetry.ts"
import {
	TENANT_WEBHOOK_EXPIRE_SECRET_JOB_KIND,
	armTenantRetentionAlarm,
	armTenantStorageCount,
	makeTenantStore,
	runTenantAlarmJobs,
} from "./TenantStore.ts"
import type {
	ApiKeyRecord,
	ByteKind,
	TenantFileRecord,
	TenantMcpEventSubscriptionRecord,
	TenantConsolidationMark,
	TenantMemoryWriteInput,
	TenantMemoryWriteResult,
	TenantBudgetAlert,
	TenantStore,
	TenantTimeUsageRow,
	TenantUsageLedgerRow,
} from "./TenantStore.ts"
import { withObjectLogs } from "../ObjectLogs.ts"
import { TenantDO } from "./TenantWorkerDef.ts"

const webhookExpireSecretJobId = (webhookId: string): string =>
	`tenant:webhook-expire-secret:${webhookId}`

type StoreMethod = Exclude<keyof TenantStore, "migrationReport">
type Answer<K extends StoreMethod> = Effect.Effect<ReturnType<TenantStore[K]>>

/** Store methods that only the object itself runs. */
type StoreOnly =
	| "countStorage"
	| "expireFile"
	| "expirePreviousWebhookSecret"
	| "isErasing"
	| "ownedBytePurge"
	| "pruneExpiredRetentionData"
	| "queueOverdueFiles"
	| "recordStorageBudgets"
	| "verifyApiKeyHash"

/** Calls whose input leaves out `now_ms`: the object's clock gives it. */
type ClockedInput =
	| "createWorkspace"
	| "updateWorkspace"
	| "createNamedApiKey"
	| "createWorkspaceBudget"
	| "updateWorkspaceBudget"
	| "recordWebhookOutcome"
	| "listWebhookEndpoints"
	| "createVault"
	| "updateVault"
	| "archiveVault"
	| "deleteVault"
	| "createCredential"
	| "rotateCredential"
	| "updateCredential"
	| "archiveCredential"
	| "deleteCredential"
	| "confirmCredentialErased"
	| "configureMcpEventSubscription"
	| "claimMcpEventLease"
	| "settleMcpEventLease"
	| "expireMcpEventLease"
	| "claimMcpEventCleanup"
	| "settleMcpEventCleanup"
	| "expireMcpEventCleanup"
	| "authorizeMcpEventDelivery"
	| "reserveFile"
	| "createFile"
	| "listFiles"
	| "createEnvironmentV2"
	| "updateEnvironmentV2"
	| "setEnvironmentRunnerKey"
	| "archiveEnvironmentV2"
	| "createAgentV2"
	| "updateAgentV2"
	| "archiveAgentV2"
	| "reserveArtifactV2"
	| "createArtifactV2"
	| "addArtifactVersionV2"
	| "createMemoryStoreV2"
	| "updateMemoryStoreV2"
	| "archiveMemoryStoreV2"
	| "writeMemoryV2"
	| "deleteMemoryV2"

/** Calls that differ from the store in more than that; most leave out its last argument, the time. */
type OwnCalls = {
	readonly verifyApiKey: (rawKey: string) => Effect.Effect<ApiKeyRecord | null>
	readonly createApiKey: (input: {
		readonly id: string
		readonly prefix: string
		readonly rawKey: string
		readonly name: string
		readonly scopesJson?: string
		readonly expiresAt?: number | null
	}) => Effect.Effect<ApiKeyRecord>
	/** Writes the usage row, debits the budgets once per request, and returns the alerts it raised. */
	readonly recordUsageSettlement: (
		entry: TenantUsageLedgerRow,
	) => Effect.Effect<ReadonlyArray<TenantBudgetAlert>>
	readonly recordTimeUsage: (
		entry: TenantTimeUsageRow,
	) => Effect.Effect<ReadonlyArray<TenantBudgetAlert>>
	readonly recordRunIndex: (row: TenantRunIndexRecord) => Answer<"recordRunIndex">
	readonly claimRun: (input: Parameters<TenantStore["claimRun"]>[0]) => Answer<"claimRun">
	readonly updateFailureIssue: (
		workspaceId: string,
		id: string,
		change: { readonly status: FailureIssueStatus; readonly note?: string | null },
	) => Answer<"updateFailureIssue">
	readonly ensureDefaultWorkspace: () => Answer<"ensureDefaultWorkspace">
	readonly archiveWorkspace: (id: string) => Answer<"archiveWorkspace">
	readonly restoreWorkspace: (id: string) => Answer<"restoreWorkspace">
	readonly beginWorkspaceStop: (id: string) => Answer<"beginWorkspaceStop">
	readonly completeWorkspaceStop: (
		id: string,
		requestedAt: number,
	) => Answer<"completeWorkspaceStop">
	readonly beginWorkspaceErasure: (
		id: string,
		allowDefault?: boolean,
	) => Answer<"beginWorkspaceErasure">
	/** The deletion of v0.0.9 sends the id alone, after it erased less. */
	readonly completeWorkspaceErasure: (
		id: string,
		done?: { readonly recordsErased: boolean },
	) => Answer<"completeWorkspaceErasure">
	readonly listWorkspaces: (
		options?: Omit<NonNullable<Parameters<TenantStore["listWorkspaces"]>[0]>, "now_ms">,
	) => Answer<"listWorkspaces">
	readonly recordNamedApiKeyUse: (id: string) => Answer<"recordNamedApiKeyUse">
	readonly archiveNamedApiKey: (id: string) => Answer<"archiveNamedApiKey">
	readonly pauseWorkspaceBudget: (id: string, workspaceId: string) => Answer<"pauseWorkspaceBudget">
	readonly resumeWorkspaceBudget: (
		id: string,
		workspaceId: string,
	) => Answer<"resumeWorkspaceBudget">
	readonly archiveWorkspaceBudget: (
		id: string,
		workspaceId: string,
	) => Answer<"archiveWorkspaceBudget">
	readonly getWebhookEndpoint: (id: string) => Answer<"getWebhookEndpoint">
	readonly deleteWebhookEndpoint: (
		id: string,
		workspaceId?: string,
	) => Answer<"deleteWebhookEndpoint">
	readonly confirmVaultSealed: (id: string) => Answer<"confirmVaultSealed">
	readonly revokeMcpEventSubscription: (id: string) => Effect.Effect<{
		readonly revoked: boolean
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	}>
	readonly expireFileReservation: (
		id: string,
		reservation: number,
	) => Answer<"expireFileReservation">
	readonly pendingSessionCleanup: (workspace: string) => Effect.Effect<ReadonlyArray<string>>
	readonly eraseWorkspaceBytePage: (workspaceId: string) => Answer<"eraseWorkspaceBytePage">
	readonly deleteFile: (id: string) => Answer<"deleteFile">
	readonly deleteSessionImages: (sessionId: string) => Answer<"deleteSessionImages">
	readonly deleteEnvironmentV2: (id: string) => Answer<"deleteEnvironmentV2">
	readonly expireArtifactReservationV2: (
		id: string,
		reservation: number,
	) => Answer<"expireArtifactReservationV2">
	readonly deleteArtifactV2: (id: string) => Answer<"deleteArtifactV2">
	readonly deleteUnusedArtifact: (workspaceId: string, id: string) => Answer<"deleteUnusedArtifact">
	readonly deleteMemoryStoreV2: (id: string) => Answer<"deleteMemoryStoreV2">
	readonly deleteMemoryStorePage: (
		workspaceId: string,
		after: { readonly id: string; readonly created_at: number } | null,
		limit: number,
	) => Answer<"deleteMemoryStorePage">
	readonly commitConsolidation: (input: {
		readonly memory_store_id: string
		readonly path: string
		readonly write: Omit<TenantMemoryWriteInput, "now_ms"> | null
		readonly marks: ReadonlyArray<TenantConsolidationMark>
	}) => Effect.Effect<TenantMemoryWriteResult | { readonly status: "marked" }>
}

/** What a tenant's object answers: its store's methods, each as an Effect. */
export type TenantObjectShape = OwnCalls & {
	readonly [K in ClockedInput]: (input: Omit<Parameters<TenantStore[K]>[0], "now_ms">) => Answer<K>
} & {
	readonly [K in Exclude<StoreMethod, StoreOnly | ClockedInput | keyof OwnCalls>]: (
		...args: Parameters<TenantStore[K]>
	) => Answer<K>
}

/** Lets Tenant alarms ask the byte owner to purge a tombstoned resource and confirm completion. */
export const TenantBytePurge = Context.Reference<(kind: ByteKind, id: string) => Promise<void>>(
	"@checkfu/api/TenantBytePurge",
	{ defaultValue: () => () => Promise.reject(new Error("No byte owner binding")) },
)

/** Lets Tenant alarms publish that a file reached the end of its lifetime, from the Worker that has the publishers. */
export const TenantFileExpired = Context.Reference<(file: TenantFileRecord) => Promise<void>>(
	"@checkfu/api/TenantFileExpired",
	{ defaultValue: () => () => Promise.reject(new Error("No publisher binding")) },
)

/** Live `TenantDO` Durable Object implementation backed by SQLite storage and scheduled alarms. */
export const TenantDOLive = TenantDO.make(
	Effect.map(
		Effect.all({
			state: Cloudflare.DurableObjectState,
			telemetry: readTurnTelemetryReporter,
			writer: MetricWriter,
			purge: TenantBytePurge,
			announceExpired: TenantFileExpired,
			alarmPlatform: makeObjectAlarms("TenantDO"),
		}),
		({ state, telemetry, writer, purge, announceExpired, alarmPlatform }) => {
			const { storage } = state.raw
			const sql = wrapDurableObjectSql(
				instrumentDurableObjectSql("TenantDO", storage, telemetry, (p) => state.raw.waitUntil(p)),
			)
			let storeInstance: TenantStore | undefined
			let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined
			let retentionAlarmArmed = false

			const alarms = () => (alarmsInstance ??= makeAlarmJobs(sql, alarmPlatform))
			const store = () => {
				if (storeInstance === undefined) {
					storeInstance = makeTenantStore(sql)
					// A migration plans jobs without setting the alarm that runs them.
					state.raw.waitUntil(
						Effect.runPromise(
							Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
								Effect.promise(() => alarms().resume(nowMs)),
							),
						),
					)
				}
				return storeInstance
			}

			const ensureRetentionAlarmArmed = async (nowMs: number): Promise<void> => {
				if (retentionAlarmArmed) {
					return
				}
				store()
				await armTenantRetentionAlarm(sql, alarms(), nowMs)
				retentionAlarmArmed = true
			}

			const withRetentionAlarm = <A>(
				run: (nowMs: number) => A,
				shouldArm: (result: A) => boolean,
			): Effect.Effect<A> =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const result = run(nowMs)
						if (shouldArm(result)) {
							await ensureRetentionAlarmArmed(nowMs)
						}
						return result
					}),
				)

			const withStorageCount = <A>(run: (nowMs: number) => A): Effect.Effect<A> =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const result = run(nowMs)
						await armTenantStorageCount(sql, alarms(), nowMs)
						return result
					}),
				)

			const withPurgeAlarm = <A>(remove: (now: number) => A): Effect.Effect<A> =>
				Effect.flatMap(Clock.currentTimeMillis, (now) =>
					Effect.promise(async () => {
						const removed = remove(now)
						await alarms().syncPlatformAlarm()
						return removed
					}),
				)

			const observe = observeDatabase("TenantDO", sql, writer)
			const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const currentStore = store()
						const currentAlarms = alarms()
						await runTenantAlarmJobs(currentStore, currentAlarms, nowMs, {
							purge,
							announceExpired,
							observePurge: (kind, overdue, age, success) =>
								state.raw.waitUntil(
									Effect.runPromise(
										writer({
											indexes: ["delivery_observed"],
											blobs: [
												"delivery_observed",
												`${kind}_purge`,
												success ? "delivered" : "delayed",
												success ? "none" : "recipient",
											],
											doubles: [overdue, age],
										}),
									),
								),
							onRetentionArmedChange: (armed) => {
								retentionAlarmArmed = armed
							},
						})
					}),
				).pipe(Effect.ensuring(observe))

			return Effect.succeed<TenantObjectShape & Cloudflare.DurableObjectShape>({
				alarm,
				...tenantCalls(store),
				recordListingRows: (rows, links, allMemoryStores) =>
					withRetentionAlarm(
						() => store().recordListingRows(rows, links, allMemoryStores),
						() => rows.some((row) => row.status === 2),
					),
				insertAuditChainRow: (row) =>
					withRetentionAlarm(
						() => store().insertAuditChainRow(row),
						() => true,
					),
				recordUsageSettlement: (entry) =>
					Effect.promise(async () => {
						const settled = store().recordUsageSettlement(entry)
						await ensureRetentionAlarmArmed(entry.occurred_at_ms)
						return settled.alerts
					}),
				recordTimeUsage: (entry) =>
					Effect.promise(async () => {
						const settled = store().recordTimeUsage(entry)
						await ensureRetentionAlarmArmed(entry.occurred_at_ms)
						return settled.alerts
					}),
				recordRunIndex: (row) =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(async () => {
							store().recordRunIndex(row, nowMs)
							await ensureRetentionAlarmArmed(row.finished_at)
						}),
					),
				claimRun: (input) =>
					withRetentionAlarm(
						(nowMs) => store().claimRun(input, nowMs),
						() => true,
					),
				createWorkspace: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createWorkspace({ ...input, now_ms: nowMs }),
						(result) => result.ok && result.created && input.idempotency_key_hash !== undefined,
					),
				appendAuditChainRecord: (input) =>
					withRetentionAlarm(
						() => store().appendAuditChainRecord(input),
						(result) => result.ok,
					),
				createWorkspaceBudget: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createWorkspaceBudget({ ...input, now_ms: nowMs }),
						(result) => result.ok && result.created && input.idempotency_key_hash !== undefined,
					),
				settleWorkspaceBudgets: (input) =>
					Effect.promise(async () => {
						const result = store().settleWorkspaceBudgets(input)
						if (result.recorded_budget_ids.length > 0) {
							await ensureRetentionAlarmArmed(input.now_ms)
						}
						return result
					}),
				createEvalRun: (input, key) =>
					withRetentionAlarm(
						() => store().createEvalRun(input, key),
						(result) => result.ok && key !== undefined,
					),
				createWebhookEndpoint: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs }),
						(result) => result.ok && result.created && input.idempotency_key_hash !== undefined,
					),
				updateWebhookEndpoint: (input) =>
					withRetentionAlarm(
						(nowMs) => store().updateWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs }),
						(result) => result.ok,
					),
				pauseWebhookEndpoint: (id, workspaceId, nowMs) =>
					withRetentionAlarm(
						(clockNow) => store().pauseWebhookEndpoint(id, workspaceId, nowMs ?? clockNow),
						(result) => result.ok,
					),
				resumeWebhookEndpoint: (id, workspaceId, nowMs) =>
					withRetentionAlarm(
						(clockNow) => store().resumeWebhookEndpoint(id, workspaceId, nowMs ?? clockNow),
						(result) => result.ok,
					),
				rotateWebhookSecret: (input) =>
					Effect.promise(async () => {
						const result = store().rotateWebhookSecret(input)
						if (result.ok) {
							await alarms().schedule({
								jobId: webhookExpireSecretJobId(input.id),
								kind: TENANT_WEBHOOK_EXPIRE_SECRET_JOB_KIND,
								dueAt: result.rotated_previous_expires_at,
								policy: "retry",
								payload: {
									webhookId: input.id,
									forRevision: result.rotated_revision,
								},
							})
							if (input.idempotency_key_hash !== undefined) {
								await ensureRetentionAlarmArmed(input.rotated_at)
							}
						}
						return result
					}),
				recordWebhookOutcome: (input) =>
					withRetentionAlarm(
						(nowMs) => store().recordWebhookOutcome({ ...input, now_ms: nowMs }),
						(result) => result !== null,
					),
				deleteWebhookEndpoint: (id, workspaceId) =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(async () => {
							const result = store().deleteWebhookEndpoint(id, workspaceId, nowMs)
							if (result.ok) {
								await alarms().cancel(webhookExpireSecretJobId(id))
								await ensureRetentionAlarmArmed(nowMs)
							}
							return result
						}),
					),
				createVault: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createVault({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				createCredential: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createCredential({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				createFile: (input) =>
					Effect.tap(
						withStorageCount((nowMs) => store().createFile({ ...input, now_ms: nowMs })),
						(result) =>
							result.status === "created" && result.file.expires_at !== null
								? Effect.promise(() => alarms().syncPlatformAlarm())
								: Effect.void,
					),
				eraseWorkspaceBytePage: (workspaceId) =>
					withPurgeAlarm((now) => store().eraseWorkspaceBytePage(workspaceId, now)),
				deleteFile: (id) => withPurgeAlarm((nowMs) => store().deleteFile(id, nowMs)),
				deleteSessionImages: (sessionId) =>
					withPurgeAlarm((nowMs) => store().deleteSessionImages(sessionId, nowMs)),
				createEnvironmentV2: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createEnvironmentV2({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				createAgentV2: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createAgentV2({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				createArtifactV2: (input) =>
					withStorageCount((nowMs) => store().createArtifactV2({ ...input, now_ms: nowMs })),
				addArtifactVersionV2: (input) =>
					withStorageCount((nowMs) => store().addArtifactVersionV2({ ...input, now_ms: nowMs })),
				deleteArtifactV2: (id) => withPurgeAlarm((nowMs) => store().deleteArtifactV2(id, nowMs)),
				deleteUnusedArtifact: (workspaceId, id) =>
					withPurgeAlarm((nowMs) => store().deleteUnusedArtifact(workspaceId, id, nowMs)),
				createMemoryStoreV2: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createMemoryStoreV2({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				writeMemoryV2: (input) =>
					withStorageCount((nowMs) => store().writeMemoryV2({ ...input, now_ms: nowMs })),
				commitConsolidation: (input) =>
					withStorageCount((nowMs) =>
						store().commitConsolidation({
							...input,
							write: input.write === null ? null : { ...input.write, now_ms: nowMs },
						}),
					),
				...previousReleaseCalls(() => {
					store()
					return sql
				}),
			}).pipe(withObjectLogs(() => ({ workspace_id: state.raw.id.name })))
		},
	),
)
