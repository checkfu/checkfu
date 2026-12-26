import { makeDatabaseSampler } from "../../src/Sqlite/DatabasePressure.ts"
import { instrumentDurableObjectSql } from "../../src/Sqlite/TurnTelemetry.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID, WebhookId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectState } from "alchemy/Workers/ObjectHost"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { hostObjectState } from "@alchemy.run/cloudflare/Workers/ObjectHost"
import {
	computeAuditContentHash,
	computeAuditHeadHash,
	makeWorkspaceAuditVerifier,
} from "../../src/Audit/AuditStore.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { placedStub } from "../../src/Placement.ts"
import { makeAlarmJobs } from "../../src/Sqlite/AlarmJobs.ts"
import { wrapDurableObjectSql } from "../../src/Sqlite/SqlStorage.ts"
import { TenantClient, makeTenantClientFromStores } from "../../src/Tenant/TenantClient.ts"
import { TenantAuditStore, TenantUsageStore } from "../../src/Tenant/TenantDataStores.ts"
import {
	armTenantRetentionAlarm,
	makeTenantStore,
	runTenantAlarmJobs,
} from "../../src/Tenant/TenantStore.ts"
import type {
	TenantAuditChainHeadRecord,
	TenantStore,
	TenantUsageSeriesResult,
	TenantWebhookCreateResult,
	TenantWebhookEndpointRecord,
	TenantWebhookMutationResult,
} from "../../src/Tenant/TenantStore.ts"
import { UsageStore } from "../../src/Usage/UsageStore.ts"
import {
	WorkspaceDeletionDriver,
	firstWorkspaceDeletionStep,
} from "../../src/Workspaces/WorkspaceDeletion.ts"
import { WorkspaceStopDriver } from "../../src/Workspaces/WorkspaceStop.ts"
import { webhookFanoutObject } from "../../src/Webhooks/WebhookFanout.ts"
import {
	WebhookDeliveryStore,
	WebhookDeliveryStoreError,
} from "../../src/Webhooks/WebhookDeliveryStore.ts"
import type { WebhookDeliveryRecord } from "../../src/Webhooks/WebhookDeliveryStore.ts"
import {
	WEBHOOK_FANOUT_PAGE_SIZE,
	fanoutWebhookPage,
	readTenantWebhookPage,
} from "../../src/Webhooks/WebhookEventsLive.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

const eventId = "evt_fanout_retry_fixture"
const subscriberId = (index: number): WebhookId =>
	WebhookId.make(`whe_retry_fixture_${String(index).padStart(3, "0")}`)
const retrySubscriberId = subscriberId(WEBHOOK_FANOUT_PAGE_SIZE + 1)
const retrySubscriberCount = WEBHOOK_FANOUT_PAGE_SIZE * 2 + 1

interface DeliveryAttempt {
	readonly webhookId: WebhookId
	readonly deliveryId: string
	readonly eventType: string
	readonly payload: string
}

export interface FanoutStatus {
	readonly retrySubscriberId: WebhookId
	readonly subscriberCount: number
	readonly jobs: ReadonlyArray<{ readonly callback: string; readonly scheduled_at: number }>
	readonly attempts: ReadonlyArray<DeliveryAttempt>
	readonly deliveries: ReadonlyArray<DeliveryAttempt>
}

export interface DedupRow {
	readonly webhook_id: string
	readonly outcome_id: string
	readonly recorded_at: number
}

export interface DedupInspection {
	readonly schemaVersion: number
	readonly indexes: ReadonlyArray<string>
	readonly pruneQueryPlan: ReadonlyArray<string>
	readonly deleteQueryPlan: ReadonlyArray<string>
	readonly count: number
	readonly rows: ReadonlyArray<DedupRow>
}

export interface RetentionInspection {
	readonly storageProbe: {
		readonly raw: number
		readonly wrapped: number | undefined
		readonly reads: number
		readonly statements: number
		readonly level: string | undefined
	}

	readonly schemaVersion: number
	readonly indexes: ReadonlyArray<string>
	readonly queryPlans: {
		readonly auditByOccurredAt: ReadonlyArray<string>
		readonly idempotencyPrune: ReadonlyArray<string>
		readonly budgetDedupPrune: ReadonlyArray<string>
		readonly listingTombstonePrune: ReadonlyArray<string>
		readonly webhookHistoryPrune: ReadonlyArray<string>
	}
	readonly head: TenantAuditChainHeadRecord
	readonly counts: {
		readonly audit_records: number
		readonly idempotency_keys: number
		readonly budget_spend_dedup: number
		readonly listing_deleted: number
		readonly listing_live: number
		readonly session_listing_memory: number
		readonly webhook_subscription_history_live: number
		readonly webhook_subscription_history_deleted: number
	}
	readonly alarmJobs: ReadonlyArray<{
		readonly jobId: string
		readonly kind: string
		readonly dueAt: number
	}>
	readonly liveWebhookAtFuture: { readonly active: boolean; readonly event_types: string } | null
}

export interface RetentionAuditVerifyResult {
	readonly valid: boolean
	readonly checked_records: number
	readonly head_sequence: number
	readonly head_hash: string
	readonly first_invalid_sequence: number | null
	readonly reason: string | null
	readonly pageCalls: number
	readonly maxPageSize: number
}

const SeedRetentionPayload = Schema.Struct({
	workspace_id: Schema.String,
	t0: Schema.Finite,
	expired_audit_count: Schema.Finite,
	retained_audit_count: Schema.Finite,
	usage_count: Schema.Finite,
})
type SeedRetentionInput = typeof SeedRetentionPayload.Type

const RunRetentionAlarmPayload = Schema.Struct({
	now_ms: Schema.Finite,
	batch_limit: Schema.optionalKey(Schema.Finite),
})
type RunRetentionAlarmInput = typeof RunRetentionAlarmPayload.Type

const TamperAuditPayload = Schema.Struct({
	workspace_id: Schema.String,
	sequence: Schema.Finite,
	action: Schema.String,
})
type TamperAuditInput = typeof TamperAuditPayload.Type

const QueryUsageSeriesPayload = Schema.Struct({
	workspace_id: Schema.String,
	granularity: Schema.Literals(["hour", "day"]),
	agent_id: Schema.optionalKey(Schema.String),
	from_ms: Schema.optionalKey(Schema.Finite),
	to_ms: Schema.optionalKey(Schema.Finite),
})
type QueryUsageSeriesInput = typeof QueryUsageSeriesPayload.Type

const decodeSeedRetention = Schema.decodeUnknownSync(SeedRetentionPayload)
const decodeRunRetentionAlarm = Schema.decodeUnknownSync(RunRetentionAlarmPayload)
const decodeTamperAudit = Schema.decodeUnknownSync(TamperAuditPayload)
const decodeQueryUsageSeries = Schema.decodeUnknownSync(QueryUsageSeriesPayload)

const CreateWebhookPayload = Schema.Struct({
	id: Schema.String,
	workspace_id: Schema.String,
	url: Schema.String,
	description: Schema.String,
	event_types: Schema.String,
	secret_salt: Schema.String,
	now_ms: Schema.Finite,
})
type CreateWebhookInput = typeof CreateWebhookPayload.Type

const RecordOutcomePayload = Schema.Struct({
	id: Schema.String,
	outcome_id: Schema.String,
	definition_revision: Schema.Finite,
	outcome: Schema.Literals(["delivered", "redirect", "failed"]),
	observed_at: Schema.Finite,
	now_ms: Schema.Finite,
})
type RecordOutcomeInput = typeof RecordOutcomePayload.Type

const WebhookLifecyclePayload = Schema.Struct({
	id: Schema.String,
	workspace_id: Schema.String,
	now_ms: Schema.Finite,
})
type WebhookLifecycleInput = typeof WebhookLifecyclePayload.Type

const SeedDedupPayload = Schema.Struct({
	rows: Schema.Array(
		Schema.Struct({
			webhook_id: Schema.String,
			outcome_id: Schema.String,
			recorded_at: Schema.Finite,
		}),
	),
})
type SeedDedupInput = typeof SeedDedupPayload.Type

const decodeCreateWebhook = Schema.decodeUnknownSync(CreateWebhookPayload)
const decodeRecordOutcome = Schema.decodeUnknownSync(RecordOutcomePayload)
const decodeWebhookLifecycle = Schema.decodeUnknownSync(WebhookLifecyclePayload)
const decodeSeedDedup = Schema.decodeUnknownSync(SeedDedupPayload)

interface FixtureShape {
	readonly scheduleDeletion: () => Effect.Effect<
		{ callback: string; id: string; payload: string; progress: number },
		never,
		RuntimeContext
	>
	readonly deleteTwice: (repaired: boolean) => Effect.Effect<void, never, RuntimeContext>
	readonly deletionAttempts: () => Effect.Effect<Array<string>>

	readonly publish: () => Effect.Effect<void, never, RuntimeContext>
	readonly snapshot: () => Effect.Effect<FanoutStatus, never, RuntimeContext>
	readonly releaseRetry: () => Effect.Effect<void>
	readonly createWebhook: (input: CreateWebhookInput) => Effect.Effect<TenantWebhookCreateResult>
	readonly recordOutcome: (
		input: RecordOutcomeInput,
	) => Effect.Effect<TenantWebhookEndpointRecord | null>
	readonly pauseWebhook: (
		input: WebhookLifecycleInput,
	) => Effect.Effect<TenantWebhookMutationResult>
	readonly resumeWebhook: (
		input: WebhookLifecycleInput,
	) => Effect.Effect<TenantWebhookMutationResult>
	readonly deleteWebhook: (
		input: WebhookLifecycleInput,
	) => Effect.Effect<TenantWebhookMutationResult>
	readonly seedDedupRows: (input: SeedDedupInput) => Effect.Effect<{ readonly inserted: number }>
	readonly inspectDedup: () => Effect.Effect<DedupInspection>
	readonly seedRetentionScenario: (
		input: SeedRetentionInput,
	) => Effect.Effect<{ readonly seeded: true }>
	readonly runRetentionAlarm: (
		input: RunRetentionAlarmInput,
	) => Effect.Effect<{ readonly executed: number; readonly nextDueAt: number | null }>
	readonly verifyRetentionAudit: (workspaceId: string) => Effect.Effect<RetentionAuditVerifyResult>
	readonly tamperRetentionAudit: (input: TamperAuditInput) => Effect.Effect<{ readonly ok: true }>
	readonly queryRetentionUsageSeries: (
		input: QueryUsageSeriesInput,
	) => Effect.Effect<TenantUsageSeriesResult>
	readonly inspectRetention: (workspaceId: string) => Effect.Effect<RetentionInspection>
}

class FanoutFixture extends Cloudflare.DurableObject<FanoutFixture, FixtureShape>()(
	"FanoutFixture",
) {}

const FixtureLive = FanoutFixture.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const digest = yield* Digest.Digest
			const release = yield* Deferred.make<void>()
			const attempts: Array<DeliveryAttempt> = []
			const deliveries = new Map<string, DeliveryAttempt>()
			let failedOnce = false
			let storeInstance: TenantStore | undefined
			let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined
			let currentClockMs = yield* Clock.currentTimeMillis
			const sql = wrapDurableObjectSql(state.raw.storage)
			const getStore = () => (storeInstance ??= makeTenantStore(sql, () => currentClockMs))
			const getAlarms = () =>
				(alarmsInstance ??= makeAlarmJobs(sql, {
					setAlarm: (at) => state.raw.storage.setAlarm(at),
					deleteAlarm: () => state.raw.storage.deleteAlarm(),
				}))
			const tenants = makeTenantClientFromStores(() => getStore())

			const store: WebhookDeliveryStore["Service"] = {
				enqueue: (webhookId, input) =>
					Effect.gen(function* () {
						const attempt = {
							webhookId,
							deliveryId: input.delivery_id,
							eventType: input.event_type,
							payload: input.payload_json,
						}
						attempts.push(attempt)
						if (webhookId === retrySubscriberId) {
							if (!failedOnce) {
								failedOnce = true
								return yield* new WebhookDeliveryStoreError({ cause: "Fixture enqueue failure" })
							}
							yield* Deferred.await(release)
						}
						deliveries.set(input.delivery_id, attempt)
						const now = yield* Clock.currentTimeMillis
						return {
							id: input.delivery_id,
							webhook_id: webhookId,
							event_id: input.event_id,
							event_type: input.event_type,
							status: "pending",
							attempt_count: 0,
							max_attempts: 6,
							next_attempt_at: now,
							last_attempt_at: null,
							last_http_status: null,
							last_outcome: null,
							last_error: null,
							created_at: now,
							updated_at: now,
							completed_at: null,
						} satisfies WebhookDeliveryRecord
					}),
				listDeliveries: () => Effect.die(new Error("Unexpected delivery list in fan-out fixture")),
				getDelivery: () => Effect.die(new Error("Unexpected delivery read in fan-out fixture")),
				redeliver: () => Effect.die(new Error("Unexpected redelivery in fan-out fixture")),
				purge: () => Effect.die(new Error("Unexpected delivery purge in fan-out fixture")),
			}
			let deletionRepaired = false
			const object = yield* webhookFanoutObject.pipe(
				Effect.provide([
					Layer.succeed(WorkspaceDeletionDriver, {
						step: (step) =>
							Effect.sync(() => {
								const attempt = state.raw.storage.sql
									.exec<{ attempt: number }>(
										"INSERT INTO deletion_attempts(payload) VALUES (?) RETURNING attempt",
										JSON.stringify(step),
									)
									.one()
								if (step.workspace_id === "ws_waiting") {
									if (step.phase === "runs") {
										return { ...step, phase: "sessions" as const, step: step.step + 1 }
									}
									if (!deletionRepaired) {
										throw new Error("The page keeps failing")
									}
									return null
								}
								if (attempt.attempt === 1) {
									throw new Error("Lost the reply before scheduling the next page")
								}
								if (step.phase === "records") {
									return null
								}
								return { ...step, phase: "records" as const, after: null, step: step.step + 1 }
							}),
					}),
					Layer.mock(WorkspaceStopDriver, {}),
				]),
				Effect.provideService(TenantClient, tenants),
				Effect.provideService(WebhookDeliveryStore, store),
			)
			const init = Effect.gen(function* () {
				const instance = yield* Cloudflare.DurableObjectState
				const runtime = yield* RuntimeContext
				return yield* object.pipe(
					Effect.provideService(ObjectState, hostObjectState(instance, runtime)),
					Effect.provide(Cloudflare.DurableObjectCallbacks),
				)
			})
			return {
				repairDeletion: () => {
					deletionRepaired = true
				},
				init,
				state,
				sql,
				getStore,
				getAlarms,
				setClock: (ms: number) => {
					currentClockMs = ms
				},
				tenants,
				digest,
				store,
				attempts,
				deliveries,
				release,
			}
		}),
		({
			repairDeletion,
			init,
			state,
			sql,
			getStore,
			getAlarms,
			setClock,
			tenants,
			digest,
			store,
			attempts,
			deliveries,
			release,
		}) =>
			Effect.map(init, (fanout) => {
				let event: WebhookEventPublication | undefined
				return {
					scheduleDeletion: () =>
						Effect.gen(function* () {
							sql.exec("CREATE TABLE deletion_attempts(attempt INTEGER PRIMARY KEY, payload TEXT)")
							yield* fanout
								.startWorkspaceDeletion({
									workspace_id: WorkspaceId.make("ws_legacy"),
									phase: "runs",
									after: { id: "arun_cursor", created_at: 100 },
									step: 7,
								})
								.pipe(Effect.orDie)
							return state.raw.storage.sql
								.exec<{ callback: string; id: string; payload: string; progress: number }>(
									"SELECT callback,id,payload,progress FROM alchemy_alarm_callbacks",
								)
								.one()
						}),
					deleteTwice: (repaired: boolean) =>
						Effect.gen(function* () {
							sql.exec(
								"CREATE TABLE IF NOT EXISTS deletion_attempts(attempt INTEGER PRIMARY KEY, payload TEXT)",
							)
							if (repaired) {
								repairDeletion()
							}
							const start = fanout
								.startWorkspaceDeletion(firstWorkspaceDeletionStep(WorkspaceId.make("ws_waiting")))
								.pipe(Effect.orDie)
							yield* Effect.all([start, start], { concurrency: 2, discard: true })
						}),
					deletionAttempts: () =>
						Effect.sync(() =>
							state.raw.storage.sql
								.exec<{ payload: string }>("SELECT payload FROM deletion_attempts ORDER BY attempt")
								.toArray()
								.map((row) => row.payload),
						),
					publish: () =>
						Effect.gen(function* () {
							if (event === undefined) {
								const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
								for (let index = 0; index < retrySubscriberCount; index++) {
									const webhook_id = subscriberId(index)
									yield* tenant.createWebhookEndpoint({
										id: webhook_id,
										workspace_id: DEFAULT_WORKSPACE_ID,
										url: "https://receiver.example.test/callback",
										description: "Fan-out fixture subscriber",
										event_types:
											webhook_id === retrySubscriberId ? "automation_run.succeeded" : "*",
										secret_salt: "0123456789abcdef0123456789abcdef",
									})
									yield* tenants.directory.registerWebhookDirectory(
										webhook_id,
										DEFAULT_WORKSPACE_ID,
									)
								}
								event = {
									event_id: eventId,
									event_type: "automation_run.succeeded",
									resource_type: "automation_run",
									resource_id: "arun_auto_fanout_retry_fixture_1",
									automation_id: "auto_fanout_retry_fixture",
									occurred_at: yield* Clock.currentTimeMillis,
								}
							}
							const page = yield* readTenantWebhookPage(tenants, DEFAULT_WORKSPACE_ID, {
								take: WEBHOOK_FANOUT_PAGE_SIZE,
								after: undefined,
							})
							if (page.entries.length !== WEBHOOK_FANOUT_PAGE_SIZE || page.cursor === null) {
								return yield* Effect.die(new Error("Fixture subscribers did not fill a page"))
							}
							const result = yield* fanoutWebhookPage(event, page.entries, {
								tenants,
								deliveries: store,
								digest,
							})
							yield* fanout
								.enqueue(event, {
									afterCursor: page.cursor,
									retryWebhookIds: result.failedWebhookIds,
								})
								.pipe(Effect.orDie)
						}),
					snapshot: () =>
						Effect.sync(() => {
							const jobs = state.raw.storage.sql
								.exec<{ callback: string; scheduled_at: number }>(
									"SELECT callback, scheduled_at FROM alchemy_alarm_callbacks ORDER BY callback",
								)
								.toArray()
							return {
								retrySubscriberId,
								subscriberCount: retrySubscriberCount,
								jobs,
								attempts: [...attempts],
								deliveries: [...deliveries.values()],
							}
						}),
					releaseRetry: () => Deferred.succeed(release, undefined).pipe(Effect.asVoid),
					createWebhook: (input) => Effect.sync(() => getStore().createWebhookEndpoint(input)),
					recordOutcome: (input) => Effect.sync(() => getStore().recordWebhookOutcome(input)),
					pauseWebhook: (input) =>
						Effect.sync(() =>
							getStore().pauseWebhookEndpoint(input.id, input.workspace_id, input.now_ms),
						),
					resumeWebhook: (input) =>
						Effect.sync(() =>
							getStore().resumeWebhookEndpoint(input.id, input.workspace_id, input.now_ms),
						),
					deleteWebhook: (input) =>
						Effect.sync(() =>
							getStore().deleteWebhookEndpoint(input.id, input.workspace_id, input.now_ms),
						),
					seedDedupRows: (input) =>
						Effect.sync(() => {
							getStore()
							state.raw.storage.transactionSync(() => {
								for (const row of input.rows) {
									state.raw.storage.sql.exec(
										"INSERT INTO webhook_outcome_dedup (webhook_id, outcome_id, recorded_at) VALUES (?, ?, ?)",
										row.webhook_id,
										row.outcome_id,
										row.recorded_at,
									)
								}
							})
							return { inserted: input.rows.length }
						}),
					inspectDedup: () =>
						Effect.sync(() => {
							const tenantStore = getStore()
							const indexes = state.raw.storage.sql
								.exec<{ readonly name: string }>(
									"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'webhook_outcome_dedup' ORDER BY name ASC",
								)
								.toArray()
								.map((row) => String(row.name))
							const pruneQueryPlan = state.raw.storage.sql
								.exec<{ readonly detail: string }>(
									`EXPLAIN QUERY PLAN
									 DELETE FROM webhook_outcome_dedup
									 WHERE rowid IN (
										SELECT rowid FROM webhook_outcome_dedup
										WHERE recorded_at < ?
										ORDER BY recorded_at ASC
										LIMIT ?
									 )`,
									100,
									500,
								)
								.toArray()
								.map((row) => String(row.detail))
							const deleteQueryPlan = state.raw.storage.sql
								.exec<{ readonly detail: string }>(
									"EXPLAIN QUERY PLAN DELETE FROM webhook_outcome_dedup WHERE webhook_id = ?",
									"wh_plan",
								)
								.toArray()
								.map((row) => String(row.detail))
							const rows = state.raw.storage.sql
								.exec<{
									readonly webhook_id: string
									readonly outcome_id: string
									readonly recorded_at: number
								}>(
									"SELECT webhook_id, outcome_id, recorded_at FROM webhook_outcome_dedup ORDER BY recorded_at ASC, webhook_id ASC, outcome_id ASC",
								)
								.toArray()
								.map((row) => ({
									webhook_id: String(row.webhook_id),
									outcome_id: String(row.outcome_id),
									recorded_at: Number(row.recorded_at),
								}))
							return {
								schemaVersion: tenantStore.migrationReport.currentVersion,
								indexes,
								pruneQueryPlan,
								deleteQueryPlan,
								count: rows.length,
								rows,
							}
						}),
					seedRetentionScenario: (input) =>
						Effect.gen(function* () {
							const dayMs = 24 * 60 * 60 * 1000
							const hourMs = 3_600_000
							setClock(input.t0)
							const tenantStore = getStore()
							let prevHead = ""
							const totalAudit = input.expired_audit_count + input.retained_audit_count
							for (let seq = 1; seq <= totalAudit; seq += 1) {
								const isExpired = seq <= input.expired_audit_count
								const occurredAtMs = isExpired
									? input.t0 + seq * 1000
									: input.t0 + 31 * dayMs + (seq - input.expired_audit_count) * 1000
								const action = isExpired ? "agent.created" : "agent.updated"
								const detailJson = JSON.stringify({ seq })
								const contentHash = yield* computeAuditContentHash(digest, {
									workspace_id: input.workspace_id,
									sequence: seq,
									action,
									actor_id: "key_workerd",
									resource_id: `res_${seq}`,
									detail_json: detailJson,
									occurred_at_ms: occurredAtMs,
								})
								const headHash = yield* computeAuditHeadHash(digest, prevHead, contentHash)
								const appended = tenantStore.appendAuditChainRecord({
									id: `aud_wd_${seq}`,
									workspace_id: input.workspace_id,
									// Every tenth caller read the head before the entry that came first.
									expected_sequence: seq % 10 === 0 ? seq - 2 : seq - 1,
									action,
									actor_id: "key_workerd",
									resource_id: `res_${seq}`,
									detail_json: detailJson,
									previous_head_hash: prevHead,
									content_hash: contentHash,
									head_hash: headHash,
									redaction_target_record_id: "",
									redaction_original_hash: "",
									redaction_replacement_hash: "",
									occurred_at_ms: occurredAtMs,
								})
								if (!appended.ok) {
									return yield* Effect.die(new Error(`Failed to append audit record ${seq}`))
								}
								prevHead = appended.head_hash
							}

							// Seed usage rows across 3 days for SQLite GROUP BY /usage/series verification.
							state.raw.storage.transactionSync(() => {
								for (let i = 0; i < input.usage_count; i += 1) {
									const dayOffset = i % 3
									const hourOffset = i % 4
									const occurredAtMs =
										input.t0 + dayOffset * dayMs + hourOffset * hourMs + (i % 60) * 1000
									const inputTokens = 10 + (i % 5)
									const outputTokens = 5 + (i % 3)
									tenantStore.recordUsageSettlement({
										id: `ureq_wd_${i}`,
										workspace_id: input.workspace_id,
										session_id: `sess_${i % 4}`,
										agent_id: i % 2 === 0 ? "agnt_a" : "agnt_b",
										model: "anthropic/claude-sonnet-4-5",
										input_tokens: inputTokens,
										output_tokens: outputTokens,
										total_tokens: inputTokens + outputTokens,
										cost_micro_usd: 100 + (i % 7) * 10,
										occurred_at_ms: occurredAtMs,
									})
								}
								// Seed expired + fresh idempotency_keys and budget_spend_dedup rows.
								for (let i = 0; i < 4; i += 1) {
									state.raw.storage.sql.exec(
										"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES ('agent:create', ?, 'fp', ?, '{}', ?)",
										`wd_old_idem_${i}`,
										`agnt_old_${i}`,
										input.t0 + i * 1000,
									)
								}
								state.raw.storage.sql.exec(
									"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES ('agent:create', 'wd_fresh_idem', 'fp', 'agnt_fresh', '{}', ?)",
									input.t0 + 40 * dayMs - 60_000,
								)
								for (let i = 0; i < 3; i += 1) {
									state.raw.storage.sql.exec(
										"INSERT INTO budget_spend_dedup (budget_id, request_id, recorded_at) VALUES ('bdg_wd', ?, ?)",
										`wd_old_dedup_${i}`,
										input.t0 + i * 1000,
									)
								}
								state.raw.storage.sql.exec(
									"INSERT INTO budget_spend_dedup (budget_id, request_id, recorded_at) VALUES ('bdg_wd', 'wd_fresh_dedup', ?)",
									input.t0 + 10 * dayMs,
								)
							})

							// Seed live, aged-deleted, and recent-deleted listing rows + session_listing_memory mounts.
							const makeRow = (id: string, status: number, createdAt: number) => ({
								kind: "session",
								id,
								workspace_id: input.workspace_id,
								created_at: createdAt,
								agent_id: "agnt_a",
								status,
								resource_created_at: createdAt,
								resource_name_search: null,
								resource_name_version: null,
								session_agent_version: 1,
								session_title_search: null,
								file_name_search: null,
								file_session_id: null,
								deployment_id: null,
								run_trigger: null,
								run_has_error: null,
								run_status: null,
								session_status: "idle",
								session_status_seq: 1,
								session_requires_action: 0,
							})
							setClock(input.t0)
							tenantStore.recordListingRows(
								[
									makeRow("sess_wd_live", 0, input.t0),
									makeRow("sess_wd_old_del", 0, input.t0),
									makeRow("sess_wd_recent_del", 0, input.t0),
								],
								[
									{ session_id: "sess_wd_live", memory_store_id: "ms_wd" },
									{ session_id: "sess_wd_old_del", memory_store_id: "ms_wd" },
									{ session_id: "sess_wd_orphan", memory_store_id: "ms_wd" },
								],
							)
							setClock(input.t0 + 1000)
							tenantStore.recordListingRows([makeRow("sess_wd_old_del", 2, input.t0)], [])
							setClock(input.t0 + 35 * dayMs)
							tenantStore.recordListingRows([makeRow("sess_wd_recent_del", 2, input.t0)], [])

							// Seed live + deleted webhook subscription history.
							tenantStore.createWebhookEndpoint({
								id: "wh_wd_live",
								workspace_id: input.workspace_id,
								url: "https://receiver.example.test/live",
								description: "live",
								event_types: "agent.created",
								secret_salt: "salt_live",
								now_ms: input.t0,
							})
							tenantStore.updateWebhookEndpoint({
								id: "wh_wd_live",
								workspace_id: input.workspace_id,
								url: null,
								description: null,
								event_types: "agent.updated",
								reactivate: false,
								now_ms: input.t0 + dayMs,
							})
							tenantStore.createWebhookEndpoint({
								id: "wh_wd_deleted",
								workspace_id: input.workspace_id,
								url: "https://receiver.example.test/deleted",
								description: "deleted",
								event_types: "agent.created",
								secret_salt: "salt_deleted",
								now_ms: input.t0,
							})
							tenantStore.deleteWebhookEndpoint(
								"wh_wd_deleted",
								input.workspace_id,
								input.t0 + dayMs,
							)

							// Arm the retention alarm so runRetentionAlarm executes via alarm_jobs.
							yield* Effect.promise(() => armTenantRetentionAlarm(sql, getAlarms(), input.t0))
							return { seeded: true as const }
						}),
					runRetentionAlarm: (input) =>
						Effect.promise(async () => {
							const report = await runTenantAlarmJobs(
								getStore(),
								getAlarms(),
								input.now_ms,
								input.batch_limit === undefined
									? undefined
									: { retentionBatchLimit: input.batch_limit },
							)
							return { executed: report.executed, nextDueAt: report.nextDueAt }
						}),
					verifyRetentionAudit: (workspaceId) =>
						Effect.gen(function* () {
							let pageCalls = 0
							let maxPageSize = 0
							const spiedTenants = {
								...tenants,
								forTenant: (tenantId: string) => {
									const inner = tenants.forTenant(tenantId)
									return {
										...inner,
										listAuditChainRowsChronological: (
											wsId: string,
											options?: {
												readonly action?: string
												readonly after_sequence?: number
												readonly limit?: number
											},
										) =>
											inner.listAuditChainRowsChronological(wsId, options).pipe(
												Effect.tap((page) =>
													Effect.sync(() => {
														pageCalls += 1
														maxPageSize = Math.max(maxPageSize, page.records.length)
													}),
												),
											),
									}
								},
							}
							const tenantLayer = Layer.succeed(TenantClient, spiedTenants)
							const auditLayer = TenantAuditStore.pipe(Layer.provide(tenantLayer))
							const digestLayer = Layer.succeed(Digest.Digest, digest)
							const verify = yield* makeWorkspaceAuditVerifier.pipe(
								Effect.provide([tenantLayer, auditLayer, digestLayer]),
							)
							const res = yield* verify(WorkspaceId.make(workspaceId))
							return {
								valid: res.valid,
								checked_records: res.checked_records,
								head_sequence: res.head_sequence,
								head_hash: res.head_hash,
								first_invalid_sequence: res.first_invalid_sequence,
								reason: res.reason,
								pageCalls,
								maxPageSize,
							}
						}),
					tamperRetentionAudit: (input) =>
						Effect.sync(() => {
							getStore()
							state.raw.storage.sql.exec(
								"UPDATE audit_records SET action = ? WHERE workspace_id = ? AND sequence = ?",
								input.action,
								input.workspace_id,
								input.sequence,
							)
							return { ok: true as const }
						}),
					queryRetentionUsageSeries: (input) =>
						Effect.gen(function* () {
							const tenantLayer = Layer.succeed(TenantClient, tenants)
							const usageLayer = TenantUsageStore.pipe(Layer.provide(tenantLayer))
							const usage = yield* UsageStore.pipe(Effect.provide(usageLayer))
							return yield* usage.series(
								{
									workspace_id: WorkspaceId.make(input.workspace_id),
									...(input.agent_id === undefined ? {} : { agent_id: input.agent_id as never }),
									...(input.from_ms === undefined ? {} : { from_ms: input.from_ms }),
									...(input.to_ms === undefined ? {} : { to_ms: input.to_ms }),
								},
								input.granularity,
							)
						}),
					inspectRetention: (workspaceId) =>
						Effect.sync(() => {
							const tenantStore = getStore()
							const explain = (query: string, ...bindings: ReadonlyArray<unknown>) =>
								state.raw.storage.sql
									.exec<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings)
									.toArray()
									.map((row) => String(row.detail))
							const countWhere = (table: string, where = "") => {
								const row = state.raw.storage.sql
									.exec<{ readonly n: number }>(
										`SELECT COUNT(*) AS n FROM ${table}${where === "" ? "" : ` WHERE ${where}`}`,
									)
									.toArray()[0]
								return Number(row?.n ?? 0)
							}
							const indexes = state.raw.storage.sql
								.exec<{ readonly name: string }>(
									"SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name ASC",
								)
								.toArray()
								.map((row) => String(row.name))
							const liveSub = tenantStore.getWebhookSubscriptionAt(
								"wh_wd_live",
								Number.MAX_SAFE_INTEGER,
							)
							let reads = 0
							let statements = 0
							const wrapped = wrapDurableObjectSql(
								instrumentDurableObjectSql("TenantDO", state.raw.storage, {
									recordSql: (_, read, _written, count) => {
										reads += read
										statements += count
									},
									recordRpc: () => {},
									recordKv: () => {},
								}),
							)
							const raw = state.raw.storage.sql.databaseSize
							const level = makeDatabaseSampler("TenantDO", wrapped, raw)(0)?.blobs?.[2]
							return {
								storageProbe: { raw, wrapped: wrapped.databaseSize, reads, statements, level },
								schemaVersion: tenantStore.migrationReport.currentVersion,
								indexes,
								queryPlans: {
									auditByOccurredAt: explain(
										"SELECT workspace_id FROM audit_records WHERE occurred_at_ms < ? ORDER BY occurred_at_ms ASC LIMIT 1",
										100,
									),
									idempotencyPrune: explain(
										"DELETE FROM idempotency_keys WHERE rowid IN (SELECT rowid FROM idempotency_keys WHERE created_at < ? ORDER BY created_at ASC LIMIT ?)",
										100,
										500,
									),
									budgetDedupPrune: explain(
										"DELETE FROM budget_spend_dedup WHERE rowid IN (SELECT rowid FROM budget_spend_dedup WHERE recorded_at < ? ORDER BY recorded_at ASC LIMIT ?)",
										100,
										500,
									),
									listingTombstonePrune: explain(
										"SELECT kind, id FROM listing WHERE status = 2 AND updated_at < ? ORDER BY updated_at ASC LIMIT ?",
										100,
										500,
									),
									webhookHistoryPrune: explain(
										"SELECT h.seq FROM webhook_subscription_history h WHERE h.occurred_at < ? ORDER BY h.occurred_at ASC, h.seq ASC LIMIT ?",
										100,
										500,
									),
								},
								head: tenantStore.getAuditChainHead(workspaceId),
								counts: {
									audit_records: countWhere("audit_records"),
									idempotency_keys: countWhere("idempotency_keys"),
									budget_spend_dedup: countWhere("budget_spend_dedup"),
									listing_deleted: countWhere("listing", "status = 2"),
									listing_live: countWhere("listing", "status = 0"),
									session_listing_memory: countWhere("session_listing_memory"),
									webhook_subscription_history_live: countWhere(
										"webhook_subscription_history",
										"webhook_id = 'wh_wd_live'",
									),
									webhook_subscription_history_deleted: countWhere(
										"webhook_subscription_history",
										"webhook_id = 'wh_wd_deleted'",
									),
								},
								alarmJobs: getAlarms()
									.list()
									.map((job) => ({ jobId: job.jobId, kind: job.kind, dueAt: job.dueAt })),
								liveWebhookAtFuture:
									liveSub === null
										? null
										: { active: liveSub.active, event_types: liveSub.event_types },
							}
						}),
				} satisfies FixtureShape
			}),
	),
)

export class FanoutTestWorker extends Cloudflare.Worker<FanoutTestWorker, WorkerFixture>()(
	"FanoutTestWorker",
) {}

export default FanoutTestWorker.make(
	{ main: import.meta.url, compatibility: { date: COMPATIBILITY_DATE }, dev: { port: 1389 } },
	Effect.gen(function* () {
		const stub = placedStub(yield* FanoutFixture, {})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				if (path === "/delete/schedule") {
					return HttpServerResponse.jsonUnsafe(
						yield* stub("workspace:ws_legacy").scheduleDeletion(),
					)
				}
				if (path === "/delete/twice" || path === "/delete/twice-repaired") {
					yield* stub("workspace:ws_waiting").deleteTwice(path === "/delete/twice-repaired")
					return HttpServerResponse.jsonUnsafe({ ok: true })
				}
				if (path === "/delete/waiting-attempts") {
					return HttpServerResponse.jsonUnsafe(
						yield* stub("workspace:ws_waiting").deletionAttempts(),
					)
				}
				if (path === "/delete/attempts") {
					return HttpServerResponse.jsonUnsafe(
						yield* stub("workspace:ws_legacy").deletionAttempts(),
					)
				}
				if (path.startsWith("/retention/")) {
					const retention = stub("retention")
					const url = new URL(request.url, "http://fixture.test")
					if (request.method === "GET" && path === "/retention/inspect") {
						const wsId = url.searchParams.get("workspace_id") ?? DEFAULT_WORKSPACE_ID
						return HttpServerResponse.jsonUnsafe(yield* retention.inspectRetention(wsId))
					}
					if (request.method === "GET" && path === "/retention/verify") {
						const wsId = url.searchParams.get("workspace_id") ?? DEFAULT_WORKSPACE_ID
						return HttpServerResponse.jsonUnsafe(yield* retention.verifyRetentionAudit(wsId))
					}
					if (request.method === "POST") {
						const body = yield* request.json.pipe(Effect.orDie)
						if (path === "/retention/seed") {
							return HttpServerResponse.jsonUnsafe(
								yield* retention.seedRetentionScenario(decodeSeedRetention(body)),
							)
						}
						if (path === "/retention/alarm") {
							return HttpServerResponse.jsonUnsafe(
								yield* retention.runRetentionAlarm(decodeRunRetentionAlarm(body)),
							)
						}
						if (path === "/retention/tamper") {
							return HttpServerResponse.jsonUnsafe(
								yield* retention.tamperRetentionAudit(decodeTamperAudit(body)),
							)
						}
						if (path === "/retention/usage-series") {
							return HttpServerResponse.jsonUnsafe(
								yield* retention.queryRetentionUsageSeries(decodeQueryUsageSeries(body)),
							)
						}
					}
					return HttpServerResponse.empty({ status: 404 })
				}
				if (path.startsWith("/dedup/")) {
					const dedup = stub("dedup")
					if (request.method === "GET" && path === "/dedup/inspect") {
						return HttpServerResponse.jsonUnsafe(yield* dedup.inspectDedup())
					}
					if (request.method === "POST") {
						const body = yield* request.json.pipe(Effect.orDie)
						if (path === "/dedup/create") {
							return HttpServerResponse.jsonUnsafe(
								yield* dedup.createWebhook(decodeCreateWebhook(body)),
							)
						}
						if (path === "/dedup/outcome") {
							return HttpServerResponse.jsonUnsafe(
								yield* dedup.recordOutcome(decodeRecordOutcome(body)),
							)
						}
						if (path === "/dedup/pause") {
							return HttpServerResponse.jsonUnsafe(
								yield* dedup.pauseWebhook(decodeWebhookLifecycle(body)),
							)
						}
						if (path === "/dedup/resume") {
							return HttpServerResponse.jsonUnsafe(
								yield* dedup.resumeWebhook(decodeWebhookLifecycle(body)),
							)
						}
						if (path === "/dedup/delete") {
							return HttpServerResponse.jsonUnsafe(
								yield* dedup.deleteWebhook(decodeWebhookLifecycle(body)),
							)
						}
						if (path === "/dedup/seed") {
							return HttpServerResponse.jsonUnsafe(
								yield* dedup.seedDedupRows(decodeSeedDedup(body)),
							)
						}
					}
					return HttpServerResponse.empty({ status: 404 })
				}
				const fixture = stub("fanout")
				if (request.method === "POST" && path === "/publish") {
					yield* fixture.publish()
				}
				if (request.method === "POST" && path === "/release") {
					yield* fixture.releaseRetry()
				}
				return path === "/status"
					? HttpServerResponse.jsonUnsafe(yield* fixture.snapshot())
					: HttpServerResponse.empty({ status: 200 })
			}),
		}
	}).pipe(
		Effect.provide(
			FixtureLive.pipe(
				Layer.provide(Digest.layerWebCrypto),
				Layer.provide(SecureRandom.layerWebCrypto),
			),
		),
	),
)
