import type { DeliverySample } from "../src/Sqlite/Outbox.ts"
import type { WebhookEndpointState } from "@checkfu/domain/Webhook"
import { SUSTAINED_FAILURE_DISABLE_WINDOW_MS } from "@checkfu/domain/Webhook"
import { WebhookDeliveryId, WebhookEventId, WebhookId } from "@checkfu/sdk/Schemas"
import type { WebhookDeliveryStatus } from "@checkfu/sdk/Schemas"
import { verifyWebhookSignature } from "@checkfu/sdk"
import { describe, expect, it } from "@effect/vitest"
import { DatabaseSync } from "node:sqlite"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import {
	WEBHOOK_MAX_ATTEMPTS,
	WEBHOOK_MAX_PENDING_DELIVERIES,
	WEBHOOK_MAX_STORED_DELIVERIES,
	WEBHOOK_MAX_STORED_FAILED_DELIVERIES,
	WEBHOOK_RETENTION_MS,
	WEBHOOK_RETRY_DELAYS_MS,
	makeWebhookDeliveryEngine,
} from "../src/Webhooks/WebhookDeliveryEngine.ts"
import type {
	WebhookDeliveryEngine,
	WebhookHttpRequest,
	WebhookHttpResult,
} from "../src/Webhooks/WebhookDeliveryEngine.ts"
import type {
	EnqueueWebhookDeliveryInput,
	ListWebhookDeliveriesQuery,
} from "../src/Webhooks/WebhookDeliveryStore.ts"
import { makeMemoryObjectStorage } from "../src/MemoryObjectStorage.ts"
import { readRetainedWebhookRows } from "../src/Webhooks/RetainedWebhookSql.ts"
import {
	STANDARD_WEBHOOK_HEADERS,
	deriveWebhookSigningSecret,
	makeWebhookMasterKey,
} from "../src/Webhooks/WebhookSigning.ts"

const syncEngine = (engine: WebhookDeliveryEngine) => ({
	enqueue: (input: EnqueueWebhookDeliveryInput, nowMillis: number) =>
		Effect.runSync(engine.enqueue(input, nowMillis)),
	getDelivery: (deliveryId: WebhookDeliveryId, nowMillis?: number) =>
		Effect.runSync(engine.getDelivery(deliveryId, nowMillis)),
	listDeliveries: (query: ListWebhookDeliveriesQuery, nowMillis?: number) =>
		Effect.runSync(engine.listDeliveries(query, nowMillis)),
	redeliver: (deliveryId: WebhookDeliveryId, newDeliveryId: WebhookDeliveryId, nowMillis: number) =>
		Effect.runSync(engine.redeliver(deliveryId, newDeliveryId, nowMillis)),
	purge: () => Effect.runSync(engine.purge),
	prune: (nowMillis: number) => Effect.runSync(engine.prune(nowMillis)),
	nextAlarmAt: () => Effect.runSync(engine.nextAlarmAt),
	pendingHealthOutcomesCount: () => Effect.runSync(engine.pendingHealthOutcomesCount),
	drainDue: engine.drainDue,
})

const engineOver = (webhookId: WebhookId) => {
	const storage = makeMemoryObjectStorage()
	return { storage, engine: syncEngine(makeWebhookDeliveryEngine(webhookId, storage)) }
}

const T0 = Date.parse("2026-01-01T00:00:00.000Z")

const activeEndpoint = (overrides: Partial<WebhookEndpointState> = {}): WebhookEndpointState => ({
	status: "active",
	workspace_id: "ws_default",
	url: "https://hooks.example.com/events",
	description: "Test sink",
	event_types: "*",
	definition_revision: 1,
	secret_revision: 1,
	secret_salt: "0123456789abcdef0123456789abcdef",
	previous_secret_revision: 0,
	previous_secret_salt: "",
	previous_secret_expires_at: 0,
	failure_window_started_at: 0,
	last_failure_at: 0,
	consecutive_failures: 0,
	created_at: T0,
	updated_at: T0,
	...overrides,
})

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))

const retainedQueue = () => {
	const db = new DatabaseSync(":memory:")
	db.exec(`
		CREATE TABLE webhook_deliveries (
			delivery_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, event_type TEXT NOT NULL,
			dedupe_key TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, status TEXT NOT NULL,
			attempt_count INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 6,
			next_attempt_at INTEGER, last_attempt_at INTEGER, last_http_status INTEGER,
			last_outcome TEXT, last_error TEXT, created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL, completed_at INTEGER
		);
		CREATE TABLE webhook_health_outcomes (
			outcome_id TEXT PRIMARY KEY, definition_revision INTEGER NOT NULL, outcome TEXT NOT NULL,
			observed_at INTEGER NOT NULL, created_at INTEGER NOT NULL
		);
	`)
	return {
		db,
		read: () =>
			readRetainedWebhookRows({
				exec: (query, ...bindings) => ({ toArray: () => db.prepare(query).all(...bindings) }),
			}),
		add: (deliveryId: string, dedupeKey: string, due: number | null) =>
			db
				.prepare(
					`INSERT INTO webhook_deliveries VALUES (
						?, 'evt_retained', 'session.status_idle', ?, '{"retained":true}', ?,
						2, 6, ?, ?, ?, ?, ?, ?, ?, ?
					)`,
				)
				.run(
					deliveryId,
					dedupeKey,
					due === null ? "succeeded" : "pending",
					due,
					T0 - 100,
					due === null ? 204 : 503,
					due === null ? "http_2xx" : "http_5xx",
					due === null ? null : "Service unavailable",
					T0 - 1000,
					T0 - 100,
					due === null ? T0 - 100 : null,
				),
	}
}

describe("Retained SQLite webhook deliveries", () => {
	it.effect("restores paged deliveries, pending attempts and health records once", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const { db, read, add } = retainedQueue()
			yield* Effect.addFinalizer(() => Effect.sync(() => db.close()))
			const storage = makeMemoryObjectStorage()
			const webhookId = WebhookId.make("whe_retained")
			const engine = makeWebhookDeliveryEngine(webhookId, storage)
			const pending = WebhookDeliveryId.make("wdel_pending")
			add(pending, "retained-key", T0)
			for (let index = 0; index < 34; index += 1) {
				add(`wdel_done_${index}`, `done-${index}`, null)
			}
			db.prepare(
				"INSERT INTO webhook_health_outcomes VALUES ('retained-outcome', 1, 'failed', ?, ?)",
			).run(T0 - 100, T0 - 70)

			const alarms: Array<number | null> = []
			yield* engine.restoreRetained(read, (at) => Effect.sync(() => void alarms.push(at)))
			expect(alarms).toEqual([T0 - 70])
			expect(yield* engine.pendingHealthOutcomesCount).toBe(1)
			expect((yield* engine.listDeliveries({ limit: 50 }, T0)).data).toHaveLength(35)
			expect(yield* engine.getDelivery(pending, T0)).toMatchObject({
				id: pending,
				event_id: "evt_retained",
				status: "pending",
				attempt_count: 2,
			})
			const duplicate = yield* engine.enqueue(
				{
					delivery_id: WebhookDeliveryId.make("wdel_duplicate"),
					event_id: WebhookEventId.make("evt_retained"),
					event_type: "session.status_idle",
					dedupe_key: "retained-key",
					payload_json: "{}",
				},
				T0,
			)
			expect(duplicate.record.id).toBe(pending)

			const notifications: Array<string> = []
			const posts: Array<string> = []
			const endpoint = activeEndpoint()
			const drained = yield* engine.drainDue({
				readEndpoint: Effect.succeed(endpoint),
				recordOutcome: ({ outcome_id }) =>
					Effect.sync(() => {
						notifications.push(outcome_id)
						return endpoint
					}),
				mac: yield* Mac.Mac,
				masterKey: makeWebhookMasterKey("retained-queue"),
				sender: {
					send: (request) =>
						Effect.sync(() => {
							posts.push(request.body)
							return { kind: "response", status: 204 } as const
						}),
				},
			})
			expect(drained.processed).toBe(1)
			expect(notifications).toEqual(["retained-outcome"])
			expect(posts).toEqual(['{"retained":true}'])
			expect(yield* engine.getDelivery(pending, T0)).toMatchObject({
				status: "succeeded",
				attempt_count: 3,
			})
			yield* engine.purge
			const reopened = makeWebhookDeliveryEngine(webhookId, storage)
			yield* reopened.restoreRetained(read, (at) => Effect.sync(() => void alarms.push(at)))
			expect(alarms).toEqual([T0 - 70])
			expect((yield* reopened.listDeliveries({ limit: 50 }, T0)).data).toEqual([])
			expect(yield* reopened.pendingHealthOutcomesCount).toBe(0)
		}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"keeps retained deliveries held across restart and refuses a changed endpoint definition",
		() =>
			Effect.gen(function* () {
				const { db, read, add } = retainedQueue()
				yield* Effect.addFinalizer(() => Effect.sync(() => db.close()))
				yield* TestClock.setTime(T0)
				const webhookId = WebhookId.make("whe_retained_hold")
				const retainedId = WebhookDeliveryId.make("wdel_retained_hold")
				const precedingId = WebhookDeliveryId.make("wdel_preceding_format")
				const storage = makeMemoryObjectStorage()
				add(retainedId, "guarded", T0)
				add(precedingId, "without-revision", T0)
				const rows = Array.from(read().deliveries, (row) =>
					typeof row === "object" &&
					row !== null &&
					"delivery_id" in row &&
					row.delivery_id === retainedId
						? { ...row, retained_definition_revision: 1 }
						: row,
				)
				const queue = makeWebhookDeliveryEngine(webhookId, storage)
				const alarms: Array<number | null> = []
				const arm = (at: number | null) => Effect.sync(() => void alarms.push(at))
				yield* storage.put("wd/retained/phase", "held")
				yield* queue.restoreRetained(() => ({ deliveries: rows, healthOutcomes: [] }), arm)
				expect(alarms).toEqual([null])
				const reopened = makeWebhookDeliveryEngine(webhookId, storage)
				const endpoint = activeEndpoint({
					definition_revision: 2,
					url: "https://new.example.com/events",
				})
				const requests: Array<WebhookHttpRequest> = []
				const deps = {
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: () => Effect.succeed(endpoint),
					mac: yield* Mac.Mac,
					masterKey: makeWebhookMasterKey("retained-hold-fixture"),
					sender: {
						send: (request: WebhookHttpRequest) =>
							Effect.sync(() => {
								requests.push(request)
								return { kind: "response", status: 204 } as const
							}),
					},
				}
				expect(yield* reopened.drainDue(deps)).toMatchObject({ processed: 0, nextAlarmAt: null })
				expect(requests).toEqual([])
				expect((yield* reopened.getDelivery(retainedId))?.next_attempt_at).toBe(T0)
				expect(yield* reopened.nextAlarmAt).toBeNull()
				yield* storage.put("wd/retained/phase", "active")
				expect(yield* reopened.nextAlarmAt).toBe(T0)
				yield* reopened.drainDue(deps)
				expect(requests).toHaveLength(1)
				expect(yield* reopened.getDelivery(retainedId)).toMatchObject({
					status: "skipped",
					attempt_count: 2,
					last_error: "Webhook endpoint definition changed since the delivery was retained.",
				})
				expect(yield* reopened.getDelivery(precedingId)).toMatchObject({
					status: "succeeded",
					attempt_count: 3,
				})
			}).pipe(Effect.provide(CryptoLive)),
	)

	it("rejects conflicting current history without committing any imported rows", () => {
		const { db, read, add } = retainedQueue()
		try {
			const engine = makeWebhookDeliveryEngine(
				WebhookId.make("whe_conflict"),
				makeMemoryObjectStorage(),
			)
			const current = WebhookDeliveryId.make("wdel_current")
			const earlier = WebhookDeliveryId.make("wdel_earlier")
			Effect.runSync(
				engine.enqueue(
					{
						delivery_id: current,
						event_id: WebhookEventId.make("evt_current"),
						event_type: "session.status_idle",
						dedupe_key: "overlap",
						payload_json: "{}",
					},
					T0,
				),
			)
			add(earlier, "earlier", T0)
			add("wdel_overlap", "overlap", T0)
			expect(() => Effect.runSync(engine.restoreRetained(read, () => Effect.void))).toThrow(
				"Retained webhook delivery conflicts with object storage",
			)
			expect(Effect.runSync(engine.getDelivery(current, T0))).toMatchObject({ id: current })
			expect(Effect.runSync(engine.getDelivery(earlier, T0))).toBeNull()
		} finally {
			db.close()
		}
	})

	it("rolls back the import and leaves it retryable when arming fails", () => {
		const { db, read, add } = retainedQueue()
		try {
			const engine = makeWebhookDeliveryEngine(
				WebhookId.make("whe_retry"),
				makeMemoryObjectStorage(),
			)
			const pending = WebhookDeliveryId.make("wdel_retry")
			add(pending, "retry-key", T0)
			expect(() =>
				Effect.runSync(engine.restoreRetained(read, () => Effect.die(new Error("arm failed")))),
			).toThrow("arm failed")
			expect(Effect.runSync(engine.getDelivery(pending, T0))).toBeNull()
			Effect.runSync(engine.restoreRetained(read, () => Effect.void))
			expect(Effect.runSync(engine.getDelivery(pending, T0))).toMatchObject({
				id: pending,
				attempt_count: 2,
			})
		} finally {
			db.close()
		}
	})
})

describe("WebhookDeliveryEngine (object storage)", () => {
	it.effect("preserves an existing signing secret alongside a native rotation", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const webhookId = WebhookId.make("whe_existing")
			const { engine } = engineOver(webhookId)
			const endpoint = activeEndpoint({
				secret_revision: 2,
				previous_secret_revision: 1,
				previous_secret_salt: "existing-reference",
				previous_secret_expires_at: T0 + 1000,
			})
			const legacySecret = `whsec_${btoa("fixture-recipient-key-0123456789")}`
			const mac = yield* Mac.Mac
			const masterKey = yield* makeWebhookMasterKey("native-test-key")
			const nativeSecret = yield* deriveWebhookSigningSecret(mac, masterKey, {
				webhookId,
				secretRevision: 2,
				secretSalt: endpoint.secret_salt,
			})
			const sent: Array<WebhookHttpRequest> = []
			const queried: Array<{ workspace: string; id: string; revision: number; reference: string }> =
				[]
			const drain = engine.drainDue({
				readEndpoint: Effect.succeed(endpoint),
				recordOutcome: () => Effect.succeed(endpoint),
				mac,
				masterKey: Effect.succeed(masterKey),
				resolveSecret: (input) =>
					Effect.sync(() => {
						queried.push({
							workspace: input.workspaceId,
							id: input.webhookId,
							revision: input.secretRevision,
							reference: input.secretSalt,
						})
						return input.secretSalt === "existing-reference" ? legacySecret : undefined
					}),
				sender: {
					send: (request) =>
						Effect.sync(() => {
							sent.push(request)
							return { kind: "response", status: 204 }
						}),
				},
			})
			const enqueue = (id: string, time: number) =>
				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make(`wdel_${id}`),
						event_id: WebhookEventId.make(`evt_${id}`),
						event_type: "session.status_idle",
						dedupe_key: `evt_${id}`,
						payload_json: JSON.stringify({
							id: `evt_${id}`,
							type: "session.status_idle",
							data: {},
						}),
					},
					time,
				)
			enqueue("during", T0)
			yield* drain
			yield* TestClock.setTime(T0 + 1000)
			enqueue("after", T0 + 1000)
			yield* drain

			expect(sent).toHaveLength(2)
			const verify = (request: WebhookHttpRequest, secret: string, time: number) =>
				Effect.promise(() =>
					verifyWebhookSignature(request.body, request.headers, {
						secret,
						nowSeconds: time / 1000,
					}),
				)
			const [during, after] = sent
			if (during === undefined || after === undefined) {
				return yield* Effect.die("Expected two signed deliveries.")
			}
			expect(yield* verify(during, legacySecret, T0)).toBe(true)
			expect(yield* verify(during, nativeSecret, T0)).toBe(true)
			expect(yield* verify(after, legacySecret, T0 + 1000)).toBe(false)
			expect(yield* verify(after, nativeSecret, T0 + 1000)).toBe(true)
			expect(queried).toEqual([
				{
					workspace: endpoint.workspace_id,
					id: webhookId,
					revision: 2,
					reference: endpoint.secret_salt,
				},
				{
					workspace: endpoint.workspace_id,
					id: webhookId,
					revision: 1,
					reference: endpoint.previous_secret_salt,
				},
				{
					workspace: endpoint.workspace_id,
					id: webhookId,
					revision: 2,
					reference: endpoint.secret_salt,
				},
			])
		}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect("does not restore a purged delivery when its receiver returns", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const webhookId = WebhookId.make("whe_purge_race")
			const { engine, storage } = engineOver(webhookId)
			const deliveryId = WebhookDeliveryId.make("wdel_pending")
			const input = {
				delivery_id: deliveryId,
				event_id: WebhookEventId.make("evt_pending"),
				event_type: "session.status_idle" as const,
				dedupe_key: "pending",
				payload_json: "{}",
			}
			engine.enqueue(input, T0)
			expect(() => engine.enqueue({ ...input, dedupe_key: "another" }, T0)).toThrow(
				"A webhook delivery already uses this ID.",
			)
			const masterKey = makeWebhookMasterKey("purge-race")
			const mac = yield* Mac.Mac
			const settled = yield* engine.drainDue({
				readEndpoint: Effect.succeed(activeEndpoint()),
				recordOutcome: () => Effect.die(new Error("Purged delivery reported a health outcome.")),
				mac,
				masterKey,
				sender: {
					send: () =>
						Effect.sync(() => {
							engine.purge()
							return { kind: "response", status: 503 } as const
						}),
				},
			})
			expect(settled).toEqual({ processed: 1, purged: false, nextAlarmAt: null })
			expect(engine.getDelivery(deliveryId)).toBeNull()
			expect(engine.listDeliveries({})).toEqual({ data: [], next_page: null })
			expect(yield* storage.list({ prefix: "wd/" })).toEqual(new Map())
		}).pipe(Effect.provide(CryptoLive)),
	)

	it.each(["status", "attempt_count"] as const)("rejects a malformed stored %s", (column) => {
		const { storage, engine } = engineOver(WebhookId.make("whe_invalid"))
		engine.enqueue(
			{
				delivery_id: WebhookDeliveryId.make("wdel_1"),
				event_id: WebhookEventId.make("evt_1"),
				event_type: "session.status_idle",
				dedupe_key: "evt_1",
				payload_json: "{}",
			},
			T0,
		)
		const key = "wd/d/wdel_1"
		Effect.runSync(storage.put(key, { ...storage.peek<object>(key), [column]: "invalid" }))
		expect(() => engine.listDeliveries({})).toThrow(column)
	})

	it.effect("sends an event once when copies arrive while it is being sent and after it", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const { engine } = engineOver(WebhookId.make("whe_copies"))
			const mac = yield* Mac.Mac
			const masterKey = yield* makeWebhookMasterKey("copies-master")
			const endpoint = activeEndpoint()
			const enqueue = () =>
				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_copies"),
						event_id: WebhookEventId.make("evt_copies"),
						event_type: "session.status_idled",
						dedupe_key: "evt_copies",
						payload_json: "{}",
					},
					T0,
				)
			let sent = 0
			const drain = engine.drainDue({
				readEndpoint: Effect.succeed(endpoint),
				recordOutcome: () => Effect.succeed(endpoint),
				mac,
				masterKey: Effect.succeed(masterKey),
				sender: {
					send: () =>
						Effect.sync(() => {
							sent += 1
							enqueue()
							return { kind: "response", status: 200 }
						}),
				},
			})
			enqueue()
			yield* drain
			yield* drain
			enqueue()
			yield* drain
			expect(sent).toBe(1)
			expect(engine.listDeliveries({}, T0).data).toHaveLength(1)
		}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"deduplicates enqueues, delivers signed payloads with zero health writes when healthy, supports dual-secret rotation, and schedules idle 14d retention cleanup",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const webhookId = WebhookId.make("whe_sqlite_1")
				const { engine } = engineOver(webhookId)
				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("sqlite-master")
				const endpoint = activeEndpoint({
					secret_revision: 2,
					secret_salt: "22222222222222222222222222222222",
					previous_secret_revision: 1,
					previous_secret_salt: "11111111111111111111111111111111",
					previous_secret_expires_at: T0 + 86_400_000,
				})
				const recordedOutcomes: Array<string> = []
				const sent: Array<WebhookHttpRequest> = []

				const first = engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_1"),
						event_id: WebhookEventId.make("evt_1"),
						event_type: "session.status_idle",
						dedupe_key: "evt_1",
						payload_json: JSON.stringify({ id: "evt_1", type: "session.status_idle", data: {} }),
					},
					T0,
				)
				const duplicate = engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_dup"),
						event_id: WebhookEventId.make("evt_1"),
						event_type: "session.status_idle",
						dedupe_key: "evt_1",
						payload_json: JSON.stringify({ id: "evt_1", type: "session.status_idle", data: {} }),
					},
					T0 + 10,
				)
				expect(duplicate.record.id).toBe(first.record.id)
				expect(first.nextAlarmAt).toBe(T0)

				const drain = yield* engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: (input) =>
						Effect.sync(() => {
							recordedOutcomes.push(input.outcome)
							return endpoint
						}),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: (req) =>
							Effect.sync(() => {
								sent.push(req)
								return { kind: "response", status: 200 }
							}),
					},
				})

				expect(drain).toEqual({
					processed: 1,
					purged: false,
					nextAlarmAt: T0 + WEBHOOK_RETENTION_MS,
				})
				expect(recordedOutcomes).toEqual([])
				expect(sent).toHaveLength(1)

				const currentSecret = yield* deriveWebhookSigningSecret(mac, masterKey, {
					webhookId,
					secretRevision: 2,
					secretSalt: endpoint.secret_salt,
				})
				const prevSecret = yield* deriveWebhookSigningSecret(mac, masterKey, {
					webhookId,
					secretRevision: 1,
					secretSalt: endpoint.previous_secret_salt,
				})
				const req = sent[0]!
				expect(req.headers[STANDARD_WEBHOOK_HEADERS.id]).toBe("evt_1")
				expect(
					yield* Effect.promise(() =>
						verifyWebhookSignature(req.body, req.headers, {
							secret: currentSecret,
							nowSeconds: T0 / 1000,
						}),
					),
				).toBe(true)
				expect(
					yield* Effect.promise(() =>
						verifyWebhookSignature(req.body, req.headers, {
							secret: prevSecret,
							nowSeconds: T0 / 1000,
						}),
					),
				).toBe(true)

				yield* TestClock.setTime(T0 + 86_400_000 + 1000)
				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_2"),
						event_id: WebhookEventId.make("evt_2"),
						event_type: "session.status_idle",
						dedupe_key: "evt_2",
						payload_json: JSON.stringify({ id: "evt_2", type: "session.status_idle", data: {} }),
					},
					T0 + 86_400_000 + 1000,
				)
				yield* engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: () => Effect.succeed(endpoint),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: (request) =>
							Effect.sync(() => {
								sent.push(request)
								return { kind: "response", status: 204 }
							}),
					},
				})
				const postGrace = sent[1]!
				expect(postGrace.headers[STANDARD_WEBHOOK_HEADERS.id]).toBe("evt_2")
				expect(
					yield* Effect.promise(() =>
						verifyWebhookSignature(postGrace.body, postGrace.headers, {
							secret: currentSecret,
							nowSeconds: (T0 + 86_400_000 + 1000) / 1000,
						}),
					),
				).toBe(true)
				expect(
					yield* Effect.promise(() =>
						verifyWebhookSignature(postGrace.body, postGrace.headers, {
							secret: prevSecret,
							nowSeconds: (T0 + 86_400_000 + 1000) / 1000,
						}),
					),
				).toBe(false)

				const afterAllExpired = T0 + 86_400_000 + 1000 + WEBHOOK_RETENTION_MS
				yield* TestClock.setTime(afterAllExpired)
				expect(engine.getDelivery(WebhookDeliveryId.make("wdel_1"), afterAllExpired)).toBeNull()
				expect(
					engine.redeliver(
						WebhookDeliveryId.make("wdel_2"),
						WebhookDeliveryId.make("wdel_late"),
						afterAllExpired,
					),
				).toBeNull()
				expect(engine.listDeliveries({ limit: 50 }, afterAllExpired).data).toEqual([])
				expect(engine.nextAlarmAt()).toBeNull()
			}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"enforces idle retention alarm when no reads arrive after the last completed delivery",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const webhookId = WebhookId.make("whe_idle_ret")
				const { engine } = engineOver(webhookId)
				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("idle-master")
				const endpoint = activeEndpoint()

				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_idle"),
						event_id: WebhookEventId.make("evt_idle"),
						event_type: "agent.created",
						dedupe_key: "evt_idle",
						payload_json: "{}",
					},
					T0,
				)
				const first = yield* engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: () => Effect.succeed(endpoint),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: { send: () => Effect.succeed({ kind: "response", status: 200 }) },
				})
				expect(first.nextAlarmAt).toBe(T0 + WEBHOOK_RETENTION_MS)

				yield* TestClock.setTime(T0 + WEBHOOK_RETENTION_MS)
				const cleanup = yield* engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: () => Effect.succeed(endpoint),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: { send: () => Effect.succeed({ kind: "response", status: 200 }) },
				})
				expect(cleanup).toEqual({ processed: 0, purged: false, nextAlarmAt: null })
				expect(engine.listDeliveries({ limit: 50 }).data).toEqual([])
			}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"refreshes endpoint config and signing window before every row in a batch (pause, URL update, secret expiry, delete)",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const webhookId = WebhookId.make("whe_refresh")
				const { engine } = engineOver(webhookId)
				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("refresh-master")
				const prevExpiry = T0 + 10_000
				let endpoint = activeEndpoint({
					url: "https://hooks.example.com/v1",
					definition_revision: 1,
					secret_revision: 2,
					secret_salt: "22222222222222222222222222222222",
					previous_secret_revision: 1,
					previous_secret_salt: "11111111111111111111111111111111",
					previous_secret_expires_at: prevExpiry,
				})
				const sent: Array<WebhookHttpRequest> = []
				const recordedRevisions: Array<number> = []

				for (const i of [1, 2, 3]) {
					engine.enqueue(
						{
							delivery_id: WebhookDeliveryId.make(`wdel_r${i}`),
							event_id: WebhookEventId.make(`evt_r${i}`),
							event_type: "agent.created",
							dedupe_key: `evt_r${i}`,
							payload_json: `{"i":${i}}`,
						},
						T0 + i,
					)
				}
				yield* TestClock.setTime(T0 + 5)

				const drain = yield* engine.drainDue({
					readEndpoint: Effect.sync(() => endpoint),
					recordOutcome: (input) =>
						Effect.sync(() => {
							recordedRevisions.push(input.definition_revision)
							return endpoint
						}),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: (req) =>
							Effect.gen(function* () {
								sent.push(req)
								if (sent.length === 1) {
									endpoint = {
										...endpoint,
										url: "https://hooks.example.com/v2",
										definition_revision: 2,
									}
									yield* TestClock.setTime(prevExpiry + 1000)
									return { kind: "response" as const, status: 200 }
								}
								endpoint = { ...endpoint, status: "paused" }
								return { kind: "response" as const, status: 500 }
							}),
					},
				})

				expect(drain.processed).toBe(2)
				expect(sent).toHaveLength(2)
				expect(sent[0]!.url).toBe("https://hooks.example.com/v1")
				expect(sent[1]!.url).toBe("https://hooks.example.com/v2")

				expect(sent[0]!.headers[STANDARD_WEBHOOK_HEADERS.signature]!.split(" ")).toHaveLength(2)
				expect(sent[1]!.headers[STANDARD_WEBHOOK_HEADERS.signature]!.split(" ")).toHaveLength(1)

				expect(recordedRevisions).toEqual([2])
				expect(engine.getDelivery(WebhookDeliveryId.make("wdel_r3"))?.status).toBe("skipped")
			}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"persists health outcomes durably and retries them with deterministic outcome_id before sending subsequent rows",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const webhookId = WebhookId.make("whe_outbox")
				const { engine } = engineOver(webhookId)
				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("outbox-master")
				let endpoint = activeEndpoint()
				let failRecordOutcome = true
				const seenOutcomeIds: Array<string> = []
				const sentUrls: Array<string> = []

				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_o1"),
						event_id: WebhookEventId.make("evt_o1"),
						event_type: "agent.created",
						dedupe_key: "evt_o1",
						payload_json: "{}",
					},
					T0,
				)
				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_o2"),
						event_id: WebhookEventId.make("evt_o2"),
						event_type: "agent.created",
						dedupe_key: "evt_o2",
						payload_json: "{}",
					},
					T0 + 1,
				)
				yield* TestClock.setTime(T0 + 5)

				const runDrain = () =>
					engine.drainDue({
						readEndpoint: Effect.sync(() => endpoint),
						recordOutcome: (input) =>
							Effect.suspend(() => {
								seenOutcomeIds.push(input.outcome_id)
								if (failRecordOutcome) {
									return Effect.die(new Error("transient aggregate RPC error"))
								}
								if (input.outcome === "redirect") {
									endpoint = { ...endpoint, status: "disabled_redirect" }
								}
								return Effect.succeed(endpoint)
							}),
						mac,
						masterKey: Effect.succeed(masterKey),
						sender: {
							send: (req) =>
								Effect.sync(() => {
									sentUrls.push(req.url)
									return { kind: "response", status: 302 }
								}),
						},
					})

				const failedExit = yield* Effect.exit(runDrain())
				expect(failedExit._tag).toBe("Failure")
				expect(engine.getDelivery(WebhookDeliveryId.make("wdel_o1"))?.status).toBe("failed")
				expect(engine.getDelivery(WebhookDeliveryId.make("wdel_o1"))?.last_outcome).toBe(
					"http_redirect",
				)
				expect(engine.pendingHealthOutcomesCount()).toBe(1)
				expect(engine.nextAlarmAt()).toBeLessThanOrEqual(T0 + 5)
				expect(sentUrls).toHaveLength(1)

				failRecordOutcome = false
				const recovered = yield* runDrain()
				expect(recovered.processed).toBe(0)
				expect(engine.pendingHealthOutcomesCount()).toBe(0)
				expect(endpoint.status).toBe("disabled_redirect")
				expect(sentUrls).toHaveLength(1)
				expect(seenOutcomeIds).toEqual(["wdel_o1:1", "wdel_o1:1"])
				expect(engine.getDelivery(WebhookDeliveryId.make("wdel_o2"))?.status).toBe("skipped")

				endpoint = activeEndpoint({ definition_revision: 2 })
				failRecordOutcome = true
				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_o3"),
						event_id: WebhookEventId.make("evt_o3"),
						event_type: "agent.created",
						dedupe_key: "evt_o3",
						payload_json: "{}",
					},
					T0 + 100,
				)
				yield* TestClock.setTime(T0 + 100)
				expect((yield* Effect.exit(runDrain()))._tag).toBe("Failure")
				expect(engine.pendingHealthOutcomesCount()).toBe(1)
				expect(engine.nextAlarmAt()).toBe(T0 + 100)
			}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"retries with exponential backoff up to max_attempts, records recovery on 2xx, and supports redeliver",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const webhookId = WebhookId.make("whe_retry")
				const { engine } = engineOver(webhookId)
				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("retry-master")
				let endpoint = activeEndpoint()
				const outcomes: Array<string> = []
				let nextResult: WebhookHttpResult = { kind: "response", status: 500 }

				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_fail"),
						event_id: WebhookEventId.make("evt_fail"),
						event_type: "agent.created",
						dedupe_key: "evt_fail",
						payload_json: JSON.stringify({ id: "evt_fail", type: "agent.created", data: {} }),
					},
					T0,
				)

				const samples: Array<DeliverySample> = []
				const runDrain = () =>
					engine.drainDue({
						observe: (sample) =>
							Effect.sync(() => {
								samples.push(sample)
							}),
						readEndpoint: Effect.sync(() => endpoint),
						recordOutcome: (input) =>
							Effect.sync(() => {
								outcomes.push(input.outcome)
								if (input.outcome === "failed") {
									endpoint = {
										...endpoint,
										failure_window_started_at:
											endpoint.failure_window_started_at === 0
												? input.observed_at
												: endpoint.failure_window_started_at,
										last_failure_at: input.observed_at,
										consecutive_failures: endpoint.consecutive_failures + 1,
									}
								} else if (input.outcome === "delivered") {
									endpoint = {
										...endpoint,
										failure_window_started_at: 0,
										last_failure_at: 0,
										consecutive_failures: 0,
									}
								}
								return endpoint
							}),
						mac,
						masterKey: Effect.succeed(masterKey),
						sender: { send: () => Effect.succeed(nextResult) },
					})

				let now = T0
				for (let attempt = 1; attempt <= WEBHOOK_MAX_ATTEMPTS; attempt++) {
					const res = yield* runDrain()
					expect(res.processed).toBe(1)
					const expectedDelay = WEBHOOK_RETRY_DELAYS_MS[attempt - 1] ?? null
					if (expectedDelay !== null) {
						expect(res.nextAlarmAt).toBe(now + expectedDelay)
						now += expectedDelay
						yield* TestClock.setTime(now)
					} else {
						expect(res.nextAlarmAt).toBe(T0 + WEBHOOK_RETENTION_MS)
					}
				}

				expect(samples.at(-1)).toMatchObject({
					state: "terminal",
					failure: "recipient",
					overdueMs: 0,
					ageMs: now - T0,
				})
				expect(samples.some((s) => s.state === "delayed")).toBe(true)
				const exhausted = engine.getDelivery(WebhookDeliveryId.make("wdel_fail"), now)
				expect(exhausted?.status).toBe("failed")
				expect(exhausted?.attempt_count).toBe(WEBHOOK_MAX_ATTEMPTS)
				expect(exhausted?.last_outcome).toBe("http_5xx")
				expect(outcomes).toHaveLength(WEBHOOK_MAX_ATTEMPTS)

				nextResult = { kind: "response", status: 200 }
				const redelivered = engine.redeliver(
					WebhookDeliveryId.make("wdel_fail"),
					WebhookDeliveryId.make("wdel_retry_ok"),
					now + 1000,
				)
				expect(redelivered?.record.id).toBe("wdel_retry_ok")
				yield* TestClock.setTime(now + 1000)
				const okDrain = yield* runDrain()
				expect(okDrain).toEqual({
					processed: 1,
					purged: false,
					nextAlarmAt: T0 + WEBHOOK_RETENTION_MS,
				})
				expect(outcomes.at(-1)).toBe("delivered")
				expect(endpoint.failure_window_started_at).toBe(0)
				expect(engine.getDelivery(WebhookDeliveryId.make("wdel_fail"), now + 1000)?.status).toBe(
					"failed",
				)
				expect(
					engine.getDelivery(WebhookDeliveryId.make("wdel_retry_ok"), now + 1000)?.status,
				).toBe("succeeded")
			}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect("waits as long as a throttled receiver's Retry-After asks, within the schedule", () =>
		Effect.gen(function* () {
			const mac = yield* Mac.Mac
			const masterKey = yield* makeWebhookMasterKey("retry-after-master")
			const endpoint = activeEndpoint()
			for (const [index, [status, retryAfter, wait]] of (
				[
					[429, "300", 300_000],
					[503, "Thu, 01 Jan 2026 00:15:00 GMT", 900_000],
					[429, "5", 30_000],
					[429, "86400", 14_400_000],
					[500, "300", 30_000],
					[429, "soon", 30_000],
				] as const
			).entries()) {
				yield* TestClock.setTime(T0)
				const { engine } = engineOver(WebhookId.make(`whe_retry_after_${index}`))
				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make(`wdel_retry_after_${index}`),
						event_id: WebhookEventId.make(`evt_retry_after_${index}`),
						event_type: "agent.created",
						dedupe_key: `retry-after-${index}`,
						payload_json: "{}",
					},
					T0,
				)
				const result = yield* engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: () => Effect.succeed(endpoint),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: { send: () => Effect.succeed({ kind: "response", status, retryAfter }) },
				})
				expect(result.nextAlarmAt, `${status} ${retryAfter}`).toBe(T0 + wait)
			}
		}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect("retries a throttled receiver on the delivery clock until it recovers", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const { engine } = engineOver(WebhookId.make("whe_throttled"))
			const delivery = WebhookDeliveryId.make("wdel_throttled")
			const mac = yield* Mac.Mac
			const masterKey = yield* makeWebhookMasterKey("throttle-master")
			const endpoint = activeEndpoint()
			const attempts: Array<number> = []
			let startedAt = T0
			engine.enqueue(
				{
					delivery_id: delivery,
					event_id: WebhookEventId.make("evt_throttled"),
					event_type: "agent.created",
					dedupe_key: "throttled",
					payload_json: "{}",
				},
				T0,
			)
			const drain = () =>
				engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: () => Effect.succeed(endpoint),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: () =>
							Effect.gen(function* () {
								attempts.push(startedAt)
								yield* TestClock.setTime(startedAt + 2500)
								return { kind: "response" as const, status: startedAt >= T0 + 120_000 ? 200 : 429 }
							}),
					},
				})
			for (const [start, next] of [
				[T0, T0 + 32_500],
				[T0 + 32_500, T0 + 155_000],
			] as const) {
				startedAt = start
				yield* TestClock.setTime(start)
				const result = yield* drain()
				expect(result.nextAlarmAt).toBe(next)
			}
			startedAt = T0 + 155_000
			yield* TestClock.setTime(startedAt)
			yield* drain()
			expect(attempts).toEqual([T0, T0 + 32_500, T0 + 155_000])
			expect(engine.getDelivery(delivery, T0 + 157_500)).toMatchObject({
				status: "succeeded",
				attempt_count: 3,
				last_http_status: 200,
			})
		}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"never evicts pending rows during 500-row terminal history pruning, bounds pending queue with backpressure, and self-purges on delete",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const webhookId = WebhookId.make("whe_ops")
				const { engine } = engineOver(webhookId)
				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("ops-master")
				let endpoint = activeEndpoint()

				for (let i = 0; i < WEBHOOK_MAX_STORED_DELIVERIES + 20; i++) {
					const ts = T0 + i
					engine.enqueue(
						{
							delivery_id: WebhookDeliveryId.make(`wdel_pend_${String(i).padStart(4, "0")}`),
							event_id: WebhookEventId.make(`evt_pend_${i}`),
							event_type: "agent.created",
							dedupe_key: `evt_pend_${i}`,
							payload_json: "{}",
						},
						ts,
					)
				}
				expect(engine.getDelivery(WebhookDeliveryId.make("wdel_pend_0000"))?.status).toBe("pending")

				yield* TestClock.setTime(T0 + 10_000)
				for (;;) {
					const res = yield* engine.drainDue({
						readEndpoint: Effect.sync(() => endpoint),
						recordOutcome: () => Effect.succeed(endpoint),
						mac,
						masterKey: Effect.succeed(masterKey),
						sender: { send: () => Effect.succeed({ kind: "response", status: 200 }) },
						batchSize: 100,
					})
					if (res.processed === 0) {
						break
					}
				}
				const firstPage = engine.listDeliveries({ limit: 100 }, T0 + 10_000)
				expect(firstPage.data).toHaveLength(100)
				expect(firstPage.next_page).not.toBeNull()
				let totalListed = firstPage.data.length
				let cursor = firstPage.next_page
				while (cursor !== null) {
					const next = engine.listDeliveries({ page: cursor, limit: 100 }, T0 + 10_000)
					totalListed += next.data.length
					cursor = next.next_page
				}
				expect(totalListed).toBe(WEBHOOK_MAX_STORED_DELIVERIES)

				for (let i = 0; i < WEBHOOK_MAX_PENDING_DELIVERIES; i++) {
					engine.enqueue(
						{
							delivery_id: WebhookDeliveryId.make(`wdel_q_${String(i).padStart(4, "0")}`),
							event_id: WebhookEventId.make(`evt_q_${i}`),
							event_type: "agent.created",
							dedupe_key: `evt_q_${i}`,
							payload_json: "{}",
						},
						T0 + 20_000 + i,
					)
				}
				expect(
					engine.enqueue(
						{
							delivery_id: WebhookDeliveryId.make("wdel_q_dup"),
							event_id: WebhookEventId.make("evt_q_0"),
							event_type: "agent.created",
							dedupe_key: "evt_q_0",
							payload_json: "{}",
						},
						T0 + 30_000,
					).record.id,
				).toBe("wdel_q_0000")
				expect(() =>
					engine.enqueue(
						{
							delivery_id: WebhookDeliveryId.make("wdel_q_overflow"),
							event_id: WebhookEventId.make("evt_q_overflow"),
							event_type: "agent.created",
							dedupe_key: "evt_q_overflow",
							payload_json: "{}",
						},
						T0 + 30_001,
					),
				).toThrow(/pending delivery queue is full/)

				yield* TestClock.setTime(T0 + WEBHOOK_RETENTION_MS + SUSTAINED_FAILURE_DISABLE_WINDOW_MS)
				endpoint = { ...endpoint, status: "deleted", secret_salt: "" }
				const purged = yield* engine.drainDue({
					readEndpoint: Effect.sync(() => endpoint),
					recordOutcome: () => Effect.succeed(endpoint),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: { send: () => Effect.succeed({ kind: "response", status: 200 }) },
				})
				expect(purged).toEqual({ processed: 0, purged: true, nextAlarmAt: null })
				expect(engine.listDeliveries({ limit: 50 }).data).toEqual([])
			}).pipe(Effect.provide(CryptoLive)),
		30_000,
	)

	it.effect("preserves a concurrent enqueue when another transaction rolls back", () =>
		Effect.gen(function* () {
			const webhookId = WebhookId.make("whe_concurrent_test")
			const storage = makeMemoryObjectStorage()
			const engine = makeWebhookDeliveryEngine(webhookId, storage)
			const enqueue = (suffix: string) => ({
				delivery_id: WebhookDeliveryId.make(`wdel_${suffix}`),
				event_id: WebhookEventId.make(`evt_${suffix}`),
				event_type: "agent.created",
				dedupe_key: `evt_${suffix}`,
				payload_json: "{}",
			})
			const first = enqueue("first")
			const second = enqueue("second")
			const firstStaged = yield* Deferred.make<void>()
			const releaseFirst = yield* Deferred.make<void>()
			const secondEntered = yield* Deferred.make<void>()
			const firstWriter = yield* Effect.forkChild(
				storage.transaction(
					Effect.gen(function* () {
						yield* storage.transaction(engine.enqueue(first, T0))
						yield* Deferred.succeed(firstStaged, undefined)
						yield* Deferred.await(releaseFirst)
						return yield* Effect.fail("fixture rollback")
					}),
				),
			)
			yield* Deferred.await(firstStaged)
			expect(yield* storage.list()).toEqual(new Map())
			const secondWriter = yield* Effect.forkChild(
				Deferred.succeed(secondEntered, undefined).pipe(
					Effect.andThen(storage.transaction(engine.enqueue(second, T0 + 1))),
				),
			)
			yield* Deferred.await(secondEntered)
			yield* Effect.yieldNow
			yield* Deferred.succeed(releaseFirst, undefined)
			expect((yield* Fiber.await(firstWriter))._tag).toBe("Failure")
			expect((yield* Fiber.join(secondWriter)).record.id).toBe(second.delivery_id)
			expect((yield* engine.listDeliveries({ limit: 50 })).data.map(({ id }) => id)).toEqual([
				second.delivery_id,
			])
			expect(yield* engine.getDelivery(first.delivery_id)).toBeNull()
			expect((yield* engine.enqueue(first, T0 + 2)).record.id).toBe(first.delivery_id)
			expect(
				(yield* engine.listDeliveries({ limit: 50 })).data.map(({ id }) => id).toSorted(),
			).toEqual([first.delivery_id, second.delivery_id].toSorted())

			const interruptStaged = yield* Deferred.make<void>()
			const interrupted = yield* Effect.forkChild(
				storage.transaction(
					Effect.gen(function* () {
						yield* storage.put("interrupted", true)
						yield* Deferred.succeed(interruptStaged, undefined)
						return yield* Effect.never
					}),
				),
			)
			yield* Deferred.await(interruptStaged)
			yield* Fiber.interrupt(interrupted)
			expect(yield* storage.get("interrupted")).toBeUndefined()
			yield* storage.transaction(storage.put("committed", true))
			expect(yield* storage.get("committed")).toBe(true)
		}),
	)

	it.effect("keeps savepoints with their owning fiber and closes escaped contexts", () =>
		Effect.gen(function* () {
			const storage = makeMemoryObjectStorage()
			const releaseEscaped = yield* Deferred.make<void>()
			const escaped = yield* storage.transaction(
				Effect.gen(function* () {
					yield* storage.transaction(storage.put("first", 1))
					const child = yield* Effect.forkChild(storage.transaction(storage.put("foreign", true)))
					expect((yield* Fiber.await(child))._tag).toBe("Failure")
					const direct = yield* Effect.forkChild(storage.put("foreign", true))
					expect((yield* Fiber.await(direct))._tag).toBe("Failure")
					yield* storage.transaction(storage.put("second", 2))
					return yield* Effect.forkDetach(
						Effect.andThen(Deferred.await(releaseEscaped), storage.put("escaped", true)),
					)
				}),
			)
			expect(yield* storage.list()).toEqual(
				new Map([
					["first", 1],
					["second", 2],
				]),
			)
			yield* storage.transaction(
				Effect.gen(function* () {
					yield* storage.put("third", 3)
					yield* Deferred.succeed(releaseEscaped, undefined)
					expect((yield* Fiber.await(escaped))._tag).toBe("Failure")
					expect(storage.peek("escaped")).toBeUndefined()
				}),
			)
			expect(yield* storage.list()).toEqual(
				new Map([
					["first", 1],
					["second", 2],
					["third", 3],
				]),
			)
		}),
	)

	it.effect(
		"preserves signed webhook-id across manual redeliveries, isolates egress proxy outages from endpoint health, and leaves nothing behind after a rolled-back enqueue",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const webhookId = WebhookId.make("whe_sqlite_regressions")
				const storage = makeMemoryObjectStorage()

				const engine = syncEngine(makeWebhookDeliveryEngine(webhookId, storage))
				const rolledBack = yield* Effect.exit(
					storage.transaction(
						Effect.andThen(
							makeWebhookDeliveryEngine(webhookId, storage).enqueue(
								{
									delivery_id: WebhookDeliveryId.make("wdel_rollback_1"),
									event_id: WebhookEventId.make("evt_stable_msg_1"),
									event_type: "agent.created",
									dedupe_key: "evt_stable_msg_1",
									payload_json: JSON.stringify({ custom: "payload" }),
								},
								T0,
							),
							Effect.fail("simulated alarm schedule failure"),
						),
					),
				)
				expect(rolledBack._tag).toBe("Failure")
				expect(engine.getDelivery(WebhookDeliveryId.make("wdel_rollback_1"))).toBeNull()

				const original = engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_orig_1"),
						event_id: WebhookEventId.make("evt_stable_msg_1"),
						event_type: "agent.created",
						dedupe_key: "evt_stable_msg_1",
						payload_json: JSON.stringify({ custom: "payload" }),
					},
					T0,
				)
				expect(original.record.id).toBe("wdel_orig_1")

				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("regression-master")
				const endpoint = activeEndpoint()
				const secret = yield* deriveWebhookSigningSecret(mac, masterKey, {
					webhookId,
					secretRevision: endpoint.secret_revision,
					secretSalt: endpoint.secret_salt,
				})
				const healthOutcomes: Array<string> = []
				const sent: Array<WebhookHttpRequest> = []

				yield* engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: (input) =>
						Effect.sync(() => {
							healthOutcomes.push(input.outcome)
							return endpoint
						}),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: (req) =>
							Effect.sync(() => {
								sent.push(req)
								return { kind: "egress_error", message: "Webhook egress proxy returned HTTP 503." }
							}),
					},
				})
				expect(healthOutcomes).toEqual([])
				expect(engine.pendingHealthOutcomesCount()).toBe(0)
				const afterProxyOutage = engine.getDelivery(WebhookDeliveryId.make("wdel_orig_1"), T0)
				expect(afterProxyOutage?.status).toBe("pending")
				expect(afterProxyOutage?.attempt_count).toBe(1)

				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_unconfigured_1"),
						event_id: WebhookEventId.make("evt_unconfigured_1"),
						event_type: "agent.created",
						dedupe_key: "evt_unconfigured_1",
						payload_json: JSON.stringify({ custom: "payload" }),
					},
					T0,
				)
				yield* engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: (input) =>
						Effect.sync(() => {
							healthOutcomes.push(input.outcome)
							return endpoint
						}),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: () =>
							Effect.succeed({
								kind: "egress_unconfigured",
								message: "Direct webhook delivery is disabled in local workerd.",
							}),
					},
				})
				expect(healthOutcomes).toEqual([])
				expect(engine.pendingHealthOutcomesCount()).toBe(0)
				const afterUnconfigured = engine.getDelivery(
					WebhookDeliveryId.make("wdel_unconfigured_1"),
					T0,
				)
				expect(afterUnconfigured?.status).toBe("failed")
				expect(afterUnconfigured?.last_outcome).toBe("network_error")

				yield* TestClock.setTime(afterProxyOutage!.next_attempt_at!)
				yield* engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: (input) =>
						Effect.sync(() => {
							healthOutcomes.push(input.outcome)
							return endpoint
						}),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: (req) =>
							Effect.sync(() => {
								sent.push(req)
								return { kind: "response", status: 200 }
							}),
					},
				})
				expect(healthOutcomes).toEqual([])

				const redelivered = engine.redeliver(
					WebhookDeliveryId.make("wdel_orig_1"),
					WebhookDeliveryId.make("wdel_replay_2"),
					afterProxyOutage!.next_attempt_at! + 1000,
				)
				expect(redelivered?.record.id).toBe("wdel_replay_2")
				expect(redelivered?.record.event_id).toBe("evt_stable_msg_1")

				yield* TestClock.setTime(afterProxyOutage!.next_attempt_at! + 1000)
				yield* engine.drainDue({
					readEndpoint: Effect.succeed(endpoint),
					recordOutcome: () => Effect.succeed(endpoint),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: (req) =>
							Effect.sync(() => {
								sent.push(req)
								return { kind: "response", status: 200 }
							}),
					},
				})
				const firstSend = sent[1]!
				const replaySend = sent[2]!
				expect(firstSend.headers[STANDARD_WEBHOOK_HEADERS.id]).toBe("evt_stable_msg_1")
				expect(replaySend.headers[STANDARD_WEBHOOK_HEADERS.id]).toBe("evt_stable_msg_1")
				expect(
					yield* Effect.promise(() =>
						verifyWebhookSignature(replaySend.body, replaySend.headers, {
							secret,
							nowSeconds: Number(replaySend.headers[STANDARD_WEBHOOK_HEADERS.timestamp]),
						}),
					),
				).toBe(true)
			}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect("does not send after a subscription changes during signing", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const webhookId = WebhookId.make("whe_signing_change")
			const deliveryId = WebhookDeliveryId.make("wdel_before_change")
			const { engine } = engineOver(webhookId)
			const mac = yield* Mac.Mac
			const key = yield* makeWebhookMasterKey("signing-change-master")
			let endpoint = activeEndpoint()
			const sent: Array<WebhookHttpRequest> = []
			engine.enqueue(
				{
					delivery_id: deliveryId,
					event_id: WebhookEventId.make("evt_before_change"),
					event_type: "session.status_idle",
					dedupe_key: "evt_before_change",
					payload_json: "{}",
				},
				T0,
			)

			const deps = {
				readEndpoint: Effect.sync(() => endpoint),
				recordOutcome: () => Effect.sync(() => endpoint),
				mac,
				masterKey: Effect.sync(() => {
					endpoint = activeEndpoint({ definition_revision: 2, event_types: "agent.created" })
					return key
				}),
				sender: {
					send: (request: WebhookHttpRequest) =>
						Effect.sync(() => {
							sent.push(request)
							return { kind: "response" as const, status: 200 }
						}),
				},
			}
			const attempt = yield* engine.drainDue(deps)
			expect(sent).toEqual([])
			expect(attempt.nextAlarmAt).toBe(T0)
			expect(engine.getDelivery(deliveryId, T0)).toMatchObject({
				status: "pending",
				attempt_count: 0,
			})

			yield* engine.drainDue(deps)
			expect(sent).toEqual([])
			expect(engine.getDelivery(deliveryId, T0)).toMatchObject({
				status: "skipped",
				attempt_count: 0,
			})
		}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"skips queued retries whose event_type was unsubscribed during backoff without skipping remaining subscribed deliveries",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const webhookId = WebhookId.make("whe_sub_edit")
				const { engine } = engineOver(webhookId)
				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("sub-edit-master")
				let endpoint = activeEndpoint({
					event_types: "session.status_idled,agent.created",
					definition_revision: 1,
				})
				const sent: Array<WebhookHttpRequest> = []
				const outcomes: Array<string> = []

				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_unsub"),
						event_id: WebhookEventId.make("evt_unsub"),
						event_type: "session.status_idled",
						dedupe_key: "evt_unsub",
						payload_json: JSON.stringify({ id: "evt_unsub", type: "session.status_idled" }),
					},
					T0,
				)
				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make("wdel_kept"),
						event_id: WebhookEventId.make("evt_kept"),
						event_type: "agent.created",
						dedupe_key: "evt_kept",
						payload_json: JSON.stringify({ id: "evt_kept", type: "agent.created" }),
					},
					T0,
				)

				yield* engine.drainDue({
					readEndpoint: Effect.sync(() => endpoint),
					recordOutcome: (input) =>
						Effect.sync(() => {
							outcomes.push(input.outcome)
							return endpoint
						}),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: (req) =>
							Effect.sync(() => {
								sent.push(req)
								return { kind: "response", status: 503 }
							}),
					},
				})
				expect(sent).toHaveLength(2)

				endpoint = activeEndpoint({
					event_types: "agent.created",
					definition_revision: 2,
				})
				const retryAt = engine.nextAlarmAt()!
				yield* TestClock.setTime(retryAt + 10)
				const outcomesBeforeRetry = outcomes.length

				yield* engine.drainDue({
					readEndpoint: Effect.sync(() => endpoint),
					recordOutcome: (input) =>
						Effect.sync(() => {
							outcomes.push(input.outcome)
							return endpoint
						}),
					mac,
					masterKey: Effect.succeed(masterKey),
					sender: {
						send: (req) =>
							Effect.sync(() => {
								sent.push(req)
								return { kind: "response", status: 200 }
							}),
					},
				})

				expect(sent).toHaveLength(3)
				expect(sent[2]?.headers[STANDARD_WEBHOOK_HEADERS.id]).toBe("evt_kept")
				expect(outcomes).toHaveLength(outcomesBeforeRetry)
				const skipped = engine.getDelivery(WebhookDeliveryId.make("wdel_unsub"), retryAt + 10)
				const delivered = engine.getDelivery(WebhookDeliveryId.make("wdel_kept"), retryAt + 10)
				expect(skipped?.status).toBe("skipped")
				expect(skipped?.next_attempt_at).toBeNull()
				expect(skipped?.last_error).toContain("session.status_idled")
				expect(delivered?.status).toBe("succeeded")
			}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect("skips pending deliveries without HTTP dispatch when canDispatch returns false", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const webhookId = WebhookId.make("whe_guard")
			const { engine } = engineOver(webhookId)
			const mac = yield* Mac.Mac
			const masterKey = yield* makeWebhookMasterKey("guard-master")
			const endpoint = activeEndpoint()
			const sent: Array<WebhookHttpRequest> = []
			let allowDispatch = true

			for (const i of [1, 2]) {
				engine.enqueue(
					{
						delivery_id: WebhookDeliveryId.make(`wdel_guard_${i}`),
						event_id: WebhookEventId.make(`evt_guard_${i}`),
						event_type: "agent.created",
						dedupe_key: `evt_guard_${i}`,
						payload_json: JSON.stringify({ id: `evt_guard_${i}`, type: "agent.created" }),
					},
					T0 + i,
				)
			}
			yield* TestClock.setTime(T0 + 5)

			const drain = yield* engine.drainDue({
				readEndpoint: Effect.succeed(endpoint),
				recordOutcome: () => Effect.succeed(endpoint),
				mac,
				masterKey: Effect.succeed(masterKey),
				canDispatch: () => Effect.sync(() => allowDispatch),
				sender: {
					send: (req) =>
						Effect.sync(() => {
							sent.push(req)
							allowDispatch = false
							return { kind: "response", status: 200 }
						}),
				},
			})

			expect(drain.processed).toBe(1)
			expect(sent).toHaveLength(1)
			expect(engine.getDelivery(WebhookDeliveryId.make("wdel_guard_1"))?.status).toBe("succeeded")
			expect(engine.getDelivery(WebhookDeliveryId.make("wdel_guard_2"))?.status).toBe("skipped")

			engine.enqueue(
				{
					delivery_id: WebhookDeliveryId.make("wdel_guard_3"),
					event_id: WebhookEventId.make("evt_guard_3"),
					event_type: "agent.created",
					dedupe_key: "evt_guard_3",
					payload_json: JSON.stringify({ id: "evt_guard_3", type: "agent.created" }),
				},
				T0 + 10,
			)
			yield* TestClock.setTime(T0 + 15)

			const blocked = yield* engine.drainDue({
				readEndpoint: Effect.succeed(endpoint),
				recordOutcome: () => Effect.succeed(endpoint),
				mac,
				masterKey: Effect.succeed(masterKey),
				canDispatch: () => Effect.succeed(false),
				sender: {
					send: (req) =>
						Effect.sync(() => {
							sent.push(req)
							return { kind: "response", status: 200 }
						}),
				},
			})

			expect(blocked.processed).toBe(0)
			expect(sent).toHaveLength(1)
			expect(engine.getDelivery(WebhookDeliveryId.make("wdel_guard_3"))?.status).toBe("skipped")
		}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"isolates failed and skipped deliveries from the eviction of succeeded ones, migrates legacy wd/x/ rows, bounds dead letters, and cleans up on TTL and purge",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const { engine, storage } = engineOver(WebhookId.make("whe_dead_letter"))
				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("dead-letter-master")
				const endpoint = activeEndpoint()
				const maxOk = WEBHOOK_MAX_STORED_DELIVERIES
				const maxFail = WEBHOOK_MAX_STORED_FAILED_DELIVERIES
				const id = WebhookDeliveryId.make
				const ok: WebhookHttpResult = { kind: "response", status: 200 }
				const permFail: WebhookHttpResult = { kind: "egress_unconfigured", message: "blocked" }
				let now = T0
				const counts = () => [storage.peek("wd/n/failed"), storage.peek("wd/n/terminal")]
				const st = (...ks: ReadonlyArray<string>) =>
					ks.map((k) => engine.getDelivery(id(k), now)?.status)
				const drain = (r: WebhookHttpResult, allow = true) =>
					engine.drainDue({
						readEndpoint: Effect.succeed(endpoint),
						recordOutcome: () => Effect.succeed(endpoint),
						mac,
						masterKey: Effect.succeed(masterKey),
						sender: { send: () => Effect.succeed(r) },
						canDispatch: () => Effect.succeed(allow),
						batchSize: 100,
					})
				const put = (k: string, at: number) =>
					engine.enqueue(
						{
							delivery_id: id(k),
							event_id: WebhookEventId.make(`evt_${k}`),
							event_type: "agent.created",
							dedupe_key: k,
							payload_json: "{}",
						},
						at,
					)
				const listAll = (at: number) => {
					const ids: Array<string> = []
					for (let page: string | null | undefined; page !== null;) {
						const res = engine.listDeliveries({ ...(page ? { page } : {}), limit: 100 }, at)
						ids.push(...res.data.map((r) => r.id))
						page = res.next_page
					}
					return ids
				}
				const flood = (p: string, n: number, r: WebhookHttpResult, allow = true) =>
					Effect.gen(function* () {
						for (let i = 0; i < n; i++) {
							put(`${p}${String(i).padStart(4, "0")}`, now + 1 + i)
						}
						yield* TestClock.setTime((now += n + 10))
						for (let processed = 1; processed > 0;) {
							processed = (yield* drain(r, allow)).processed
						}
					})

				// Pre-upgrade DO storage had failed rows in wd/x/ without wd/n/failed.
				const [legacyId, failedId, pendingId] = ["wdel_dl_legacy", "wdel_dl_exhausted", "wdel_pend"]
				put(legacyId, T0)
				yield* drain(permFail)
				const padT0 = String(T0).padStart(16, "0")
				yield* storage.delete([`wd/f/${padT0}/${legacyId}`, "wd/n/failed"])
				yield* storage.put({ [`wd/x/${padT0}/${legacyId}`]: legacyId, "wd/n/terminal": 1 })
				expect(engine.nextAlarmAt()).toBe(T0 + WEBHOOK_RETENTION_MS)
				engine.prune(T0 + 1)
				expect(counts()).toEqual([1, 0])
				expect((yield* storage.list({ prefix: "wd/f/" })).size).toBe(1)

				yield* TestClock.setTime((now = T0 + 10))
				put(failedId, now)
				for (const delay of [...WEBHOOK_RETRY_DELAYS_MS, undefined]) {
					yield* drain({ kind: "response", status: 500 })
					if (delay !== undefined) {
						yield* TestClock.setTime((now += delay))
					}
				}
				expect(st(failedId)).toEqual(["failed"])

				yield* flood("wdel_ok_", maxOk + 10, ok)
				const skipped = 10
				yield* flood("wdel_skip_", skipped, ok, false)
				put(pendingId, now + 100_000)
				expect(st(legacyId, failedId, pendingId)).toEqual(["failed", "failed", "pending"])
				expect(st("wdel_ok_0000")).toEqual([undefined])
				const listed = listAll(now)
				expect(new Set(listed).size).toBe(maxOk + 3 + skipped)
				expect(listed).toEqual(expect.arrayContaining([legacyId, failedId, pendingId]))

				const replayId = "wdel_dl_replay"
				expect(engine.redeliver(id(failedId), id(replayId), ++now)?.record.id).toBe(replayId)
				yield* TestClock.setTime(now)
				yield* drain(ok)
				expect(st(failedId, replayId)).toEqual(["failed", "succeeded"])
				expect(new Set(listAll(now)).size).toBe(maxOk + 3 + skipped)
				expect(counts()).toEqual([2, maxOk])

				yield* flood("wdel_fail_", maxFail - 100, permFail)
				yield* flood("wdel_later_fail_", 105, permFail)
				expect(st(legacyId, failedId, "wdel_fail_0004")).toEqual([undefined, undefined, undefined])
				expect(st("wdel_fail_0005", pendingId)).toEqual(["failed", "pending"])
				expect(counts()).toEqual([maxFail, maxOk])
				expect((yield* storage.list({ prefix: "wd/f/" })).size).toBe(maxFail)

				engine.prune(now + WEBHOOK_RETENTION_MS + 1)
				expect(counts()).toEqual([0, 0])
				expect(engine.getDelivery(id(pendingId))?.status).toBe("pending")

				yield* flood("wdel_purge_", 1, permFail)
				engine.purge()
				expect(yield* storage.list({ prefix: "wd/" })).toEqual(new Map())
			}).pipe(Effect.provide(CryptoLive)),
		30_000,
	)

	it.effect(
		"keeps every delivery an outage skipped or failed while later ones succeed, and lists them by status",
		() =>
			Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				const { engine, storage } = engineOver(WebhookId.make("whe_catch_up"))
				const mac = yield* Mac.Mac
				const masterKey = yield* makeWebhookMasterKey("catch-up-master")
				const endpoint = activeEndpoint()
				let now = T0
				const flood = (name: string, count: number, status: number, allow = true) =>
					Effect.gen(function* () {
						for (let index = 0; index < count; index += 1) {
							const id = `wdel_${name}_${String(index).padStart(4, "0")}`
							engine.enqueue(
								{
									delivery_id: WebhookDeliveryId.make(id),
									event_id: WebhookEventId.make(`evt_${id}`),
									event_type: "agent.created",
									dedupe_key: id,
									payload_json: "{}",
								},
								now + index,
							)
						}
						yield* TestClock.setTime((now += count))
						for (let processed = 1; processed > 0;) {
							processed = (yield* engine.drainDue({
								readEndpoint: Effect.succeed(endpoint),
								recordOutcome: () => Effect.succeed(endpoint),
								mac,
								masterKey: Effect.succeed(masterKey),
								sender: {
									send: () =>
										Effect.succeed(
											status === 200
												? { kind: "response", status }
												: { kind: "egress_unconfigured", message: "blocked" },
										),
								},
								canDispatch: () => Effect.succeed(allow),
								batchSize: 100,
							})).processed
						}
					})
				const listed = (status?: WebhookDeliveryStatus) => {
					const ids: Array<string> = []
					for (let page: string | null | undefined; page !== null;) {
						const found = engine.listDeliveries(
							{ ...(page ? { page } : {}), ...(status ? { status } : {}), limit: 100 },
							now,
						)
						expect(found.data.length).toBeLessThanOrEqual(100)
						ids.push(...found.data.map(({ id }) => id))
						page = found.next_page
					}
					expect(new Set(ids).size).toBe(ids.length)
					return ids
				}

				yield* flood("before", 40, 200, false)
				// A release before this one kept skipped deliveries among the delivered ones.
				const moved = [...(yield* storage.list<string>({ prefix: "wd/s/" })).values()]
				for (const [index, id] of moved.entries()) {
					const at = String(T0 + index).padStart(16, "0")
					yield* storage.delete([`wd/s/${at}/${id}`])
					yield* storage.put(`wd/x/${at}/${id}`, id)
				}
				if (moved.length > 0) {
					yield* storage.delete(["wd/n/skipped"])
					yield* storage.put("wd/n/terminal", moved.length)
				}

				yield* flood("skip", WEBHOOK_MAX_PENDING_DELIVERIES - 40, 200, false)
				yield* flood("fail", WEBHOOK_MAX_PENDING_DELIVERIES, 500)
				yield* flood("ok", WEBHOOK_MAX_STORED_DELIVERIES + 100, 200)

				const skipped = listed("skipped")
				expect(skipped).toHaveLength(WEBHOOK_MAX_PENDING_DELIVERIES)
				expect(skipped.at(0)).toBe("wdel_skip_0959")
				expect(skipped.at(-1)).toBe("wdel_before_0000")
				expect(listed("failed")).toHaveLength(WEBHOOK_MAX_PENDING_DELIVERIES)
				expect(listed("succeeded")).toHaveLength(WEBHOOK_MAX_STORED_DELIVERIES)
				expect(listed("pending")).toEqual([])
				expect(listed()).toHaveLength(
					2 * WEBHOOK_MAX_PENDING_DELIVERIES + WEBHOOK_MAX_STORED_DELIVERIES,
				)

				yield* flood("more", 5, 200, false)
				expect(listed("skipped")).toHaveLength(WEBHOOK_MAX_PENDING_DELIVERIES)
				expect(listed("skipped").at(-1)).toBe("wdel_before_0005")

				// After a rollback, the earlier release stores a skipped delivery among the delivered ones again.
				const [key, id] = [...(yield* storage.list<string>({ prefix: "wd/s/" }))][0]!
				yield* storage.delete([key])
				yield* storage.put({
					[key.replace("wd/s/", "wd/x/")]: id,
					"wd/n/skipped": WEBHOOK_MAX_PENDING_DELIVERIES - 1,
					"wd/n/terminal": WEBHOOK_MAX_STORED_DELIVERIES + 1,
				})
				const kept = listed()
				expect(kept).not.toContain(id)
				expect(kept).toHaveLength(
					2 * WEBHOOK_MAX_PENDING_DELIVERIES + WEBHOOK_MAX_STORED_DELIVERIES - 1,
				)
				expect(engine.nextAlarmAt()).toBeGreaterThan(now)
				engine.prune(now + WEBHOOK_RETENTION_MS + 1)
				expect(listed()).toEqual([])
				expect(engine.nextAlarmAt()).toBeNull()
			}).pipe(Effect.provide(CryptoLive)),
		60_000,
	)
})
