import * as Cloudflare from "@alchemy.run/cloudflare"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID, WebhookId } from "@checkfu/sdk/Schemas"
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
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { placedStub } from "../../src/Placement.ts"
import { wrapDurableObjectSql } from "../../src/Sqlite/SqlStorage.ts"
import { TenantClient, makeTenantClientFromStores } from "../../src/Tenant/TenantClient.ts"
import { makeTenantStore } from "../../src/Tenant/TenantStore.ts"
import type {
	TenantStore,
	TenantWebhookCreateResult,
	TenantWebhookEndpointRecord,
	TenantWebhookMutationResult,
} from "../../src/Tenant/TenantStore.ts"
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
			const getStore = () =>
				(storeInstance ??= makeTenantStore(wrapDurableObjectSql(state.raw.storage)))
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
			const object = yield* webhookFanoutObject.pipe(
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
				init,
				state,
				getStore,
				tenants,
				digest,
				store,
				attempts,
				deliveries,
				release,
			}
		}),
		({ init, state, getStore, tenants, digest, store, attempts, deliveries, release }) =>
			Effect.map(init, (fanout) => {
				let event: WebhookEventPublication | undefined
				return {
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
				} satisfies FixtureShape
			}),
	),
)

export class FanoutTestWorker extends Cloudflare.Worker<FanoutTestWorker, Record<never, never>>()(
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
