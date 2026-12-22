import { deliveryTiming } from "../Sqlite/Outbox.ts"
import type { DeliverySample } from "../Sqlite/Outbox.ts"
import {
	WEBHOOK_MAX_ATTEMPTS,
	queueDelivery,
	recordDeliveryAttempt,
	skipDelivery,
	WebhookOutcomeKind,
	matchesWebhookSubscription,
	parsePublicHttpsWebhookUrl,
} from "@checkfu/domain/Webhook"
import type {
	AttemptResult,
	DeliveryLifecycle,
	WebhookEndpointState,
} from "@checkfu/domain/Webhook"
import {
	WebhookDeliveryId,
	WebhookDeliveryOutcome,
	WebhookDeliveryStatus,
	WebhookEventId,
} from "@checkfu/sdk/Schemas"
import type { WebhookId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import type * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as Option from "effect/Option"
import type { ObjectStorage } from "alchemy/Workers/ObjectHost"
import type { RetainedWebhookRows } from "./RetainedWebhookSql.ts"
import * as Schema from "effect/Schema"
import type {
	EnqueueWebhookDeliveryInput,
	ListWebhookDeliveriesPage,
	ListWebhookDeliveriesQuery,
	RetainedWebhookImportReceipt,
	WebhookDeliveryRecord,
} from "./WebhookDeliveryStore.ts"
import {
	WEBHOOK_TEST_EVENT_TYPE,
	WebhookDeliveryStoreError,
	signingIdForDelivery,
} from "./WebhookDeliveryStore.ts"
import type { WebhookSigningSecretResolver } from "./WebhookSigning.ts"
import {
	STANDARD_WEBHOOK_HEADERS,
	deriveWebhookSigningSecret,
	signStandardWebhook,
} from "./WebhookSigning.ts"

const sameJson = (left: unknown, right: unknown): boolean => {
	if (Object.is(left, right)) {
		return true
	}
	if (typeof left !== typeof right || left === null || right === null) {
		return false
	}
	if (Array.isArray(left) || Array.isArray(right)) {
		return (
			Array.isArray(left) &&
			Array.isArray(right) &&
			left.length === right.length &&
			left.every((item, index) => sameJson(item, right[index]))
		)
	}
	if (typeof left === "object" && typeof right === "object") {
		const aEntries = Object.entries(left)
		const bMap = new Map<string, unknown>(Object.entries(right))
		return (
			aEntries.length === bMap.size &&
			aEntries.every(([key, value]) => bMap.has(key) && sameJson(value, bMap.get(key)))
		)
	}
	return false
}

export { WEBHOOK_MAX_ATTEMPTS }
export const WEBHOOK_RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 3_600_000, 14_400_000] as const
/** The longest wait a throttled receiver can ask for: the longest gap of the retry schedule. */
export const WEBHOOK_MAX_RETRY_AFTER_MS = 14_400_000
export const WEBHOOK_DELIVERY_TIMEOUT_MS = 10_000
export const WEBHOOK_MAX_STORED_DELIVERIES = 500
/** Maximum number of failed (dead-letter) webhook deliveries retained separately from succeeded/skipped FIFO eviction. */
export const WEBHOOK_MAX_STORED_FAILED_DELIVERIES = 500
export const WEBHOOK_MAX_PENDING_DELIVERIES = 1000
export const WEBHOOK_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const WEBHOOK_MAX_ERROR_LENGTH = 512
export const WEBHOOK_BATCH_PER_ALARM = 25
export const WEBHOOK_USER_AGENT = "Checkfu-Webhooks/1.0"

export interface WebhookHttpRequest {
	readonly url: string
	readonly headers: Readonly<Record<string, string>>
	readonly body: string
	readonly timeoutMs: number
}

export type WebhookHttpResult =
	| { readonly kind: "response"; readonly status: number; readonly retryAfter?: string }
	| { readonly kind: "timeout" }
	| { readonly kind: "invalid_destination"; readonly message: string }
	| { readonly kind: "network_error"; readonly message: string }
	| { readonly kind: "egress_error"; readonly message: string }
	| { readonly kind: "egress_unconfigured"; readonly message: string }

export interface WebhookHttpSender {
	readonly send: (request: WebhookHttpRequest) => Effect.Effect<WebhookHttpResult>
}

export type WebhookAttemptSender = (
	attempt: { readonly workspaceId: string; readonly deliveryId: string; readonly ordinal: number },
	send: Effect.Effect<WebhookHttpResult>,
) => Effect.Effect<WebhookHttpResult | { readonly kind: "deferred"; readonly until: number }>

export const truncateError = (message: string): string =>
	message.length <= WEBHOOK_MAX_ERROR_LENGTH
		? message
		: `${message.slice(0, WEBHOOK_MAX_ERROR_LENGTH - 1)}…`

export const retryDelayMsForAttempt = (
	completedAttempts: number,
	jitterFraction = 0,
): number | null => {
	const base = WEBHOOK_RETRY_DELAYS_MS[completedAttempts - 1]
	if (base === undefined) {
		return null
	}
	const clampedJitter = Math.max(-0.1, Math.min(0.1, jitterFraction))
	return Math.max(1000, Math.round(base * (1 + clampedJitter)))
}

/** The wait a `429` or `503` response asks for in `Retry-After`: delay seconds or an HTTP date. */
const throttleDelayMs = (result: WebhookHttpResult, now: number): number => {
	if (
		result.kind !== "response" ||
		(result.status !== 429 && result.status !== 503) ||
		result.retryAfter === undefined ||
		result.retryAfter.trim() === ""
	) {
		return 0
	}
	const seconds = Number(result.retryAfter)
	const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(result.retryAfter) - now
	return Number.isNaN(ms) ? 0 : Math.min(WEBHOOK_MAX_RETRY_AFTER_MS, Math.max(0, Math.round(ms)))
}

export const StoredDelivery = Schema.Struct({
	delivery_id: Schema.String,
	event_id: Schema.String,
	event_type: Schema.String,
	dedupe_key: Schema.String,
	payload_json: Schema.String,
	status: WebhookDeliveryStatus,
	attempt_count: Schema.Int,
	max_attempts: Schema.Int,
	retained_definition_revision: Schema.optionalKey(
		Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
	),
	retry_delays_ms: Schema.optionalKey(
		Schema.Array(
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000), Schema.isLessThanOrEqualTo(86_400_000)),
		).check(Schema.isMaxLength(WEBHOOK_MAX_ATTEMPTS - 1)),
	),
	next_attempt_at: Schema.NullOr(Schema.Int),
	last_attempt_at: Schema.NullOr(Schema.Int),
	last_http_status: Schema.NullOr(Schema.Int),
	last_outcome: Schema.NullOr(WebhookDeliveryOutcome),
	last_error: Schema.NullOr(Schema.String),
	created_at: Schema.Int,
	updated_at: Schema.Int,
	completed_at: Schema.NullOr(Schema.Int),
})
type StoredRow = typeof StoredDelivery.Type

const lifecycleOf = (row: StoredRow): DeliveryLifecycle => ({
	status: row.status,
	attempts: row.attempt_count,
	max_attempts: row.max_attempts,
	next_attempt_at: row.next_attempt_at,
	completed_at: row.completed_at,
})

export const StoredHealthOutcome = Schema.Struct({
	outcome_id: Schema.String,
	definition_revision: Schema.Int,
	outcome: WebhookOutcomeKind,
	observed_at: Schema.Int,
	created_at: Schema.Int,
})
type StoredHealthOutcome = typeof StoredHealthOutcome.Type

const decodeRow = Schema.decodeUnknownEffect(StoredDelivery)
const decodeHealthOutcome = Schema.decodeUnknownEffect(StoredHealthOutcome)

const toRecord = (webhookId: WebhookId, row: StoredRow): WebhookDeliveryRecord => ({
	id: WebhookDeliveryId.make(row.delivery_id),
	webhook_id: webhookId,
	event_id: WebhookEventId.make(row.event_id),
	event_type: row.event_type,
	status: row.status,
	attempt_count: row.attempt_count,
	max_attempts: row.max_attempts,
	next_attempt_at: row.next_attempt_at,
	last_attempt_at: row.last_attempt_at,
	last_http_status: row.last_http_status,
	last_outcome: row.last_outcome,
	last_error: row.last_error,
	created_at: row.created_at,
	updated_at: row.updated_at,
	completed_at: row.completed_at,
})

const DeliveryCursor = Schema.TemplateLiteralParser([
	Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	":",
	Schema.NonEmptyString,
])
const encodeCursor = Schema.encodeSync(DeliveryCursor)
const decodeCursor = Schema.decodeUnknownOption(DeliveryCursor)

const formatCursor = (row: Pick<StoredRow, "created_at" | "delivery_id">): string =>
	encodeCursor([row.created_at, ":", row.delivery_id])

const parseCursor = (cursor: string) =>
	Option.getOrNull(
		Option.map(decodeCursor(cursor), ([created_at, , delivery_id]) => ({
			created_at,
			delivery_id,
		})),
	)

export interface RecordWebhookHealthOutcomeInput {
	readonly outcome_id: string
	readonly definition_revision: number
	readonly outcome: WebhookOutcomeKind
	readonly observed_at: number
}

export interface DrainWebhookDeliveriesDeps {
	readonly observe?: (sample: DeliverySample) => Effect.Effect<void>
	readonly readEndpoint: Effect.Effect<WebhookEndpointState>
	readonly recordOutcome: (
		input: RecordWebhookHealthOutcomeInput,
	) => Effect.Effect<WebhookEndpointState>
	readonly mac: Mac.Mac["Service"]
	readonly masterKey: Effect.Effect<Mac.Key>
	readonly resolveSecret?: WebhookSigningSecretResolver | undefined
	readonly sender: WebhookHttpSender
	readonly sendAttempt?: WebhookAttemptSender | undefined
	readonly canDispatch?: (endpoint: WebhookEndpointState) => Effect.Effect<boolean>
	readonly jitterFraction?: Effect.Effect<number>
	readonly batchSize?: number
}

export interface DrainWebhookDeliveriesResult {
	readonly processed: number
	readonly purged: boolean
	readonly nextAlarmAt: number | null
}

export interface EnqueueWebhookResult {
	readonly record: WebhookDeliveryRecord
	readonly nextAlarmAt: number | null
}

interface ClassifiedHttpResult {
	readonly deliveryOutcome: WebhookDeliveryOutcome
	readonly healthOutcome: WebhookOutcomeKind | null
	readonly httpStatus: number | null
	readonly errorMessage: string | null
	readonly retryable: boolean
}

const classifyHttpResult = (result: WebhookHttpResult): ClassifiedHttpResult => {
	if (result.kind === "timeout") {
		return {
			deliveryOutcome: "timeout",
			healthOutcome: "failed",
			httpStatus: null,
			errorMessage: `Webhook request timed out after ${WEBHOOK_DELIVERY_TIMEOUT_MS}ms.`,
			retryable: true,
		}
	}
	if (result.kind === "invalid_destination") {
		return {
			deliveryOutcome: "invalid_destination",
			healthOutcome: "failed",
			httpStatus: null,
			errorMessage: truncateError(result.message),
			retryable: false,
		}
	}
	if (result.kind === "egress_unconfigured") {
		return {
			deliveryOutcome: "network_error",
			healthOutcome: null,
			httpStatus: null,
			errorMessage: truncateError(result.message),
			retryable: false,
		}
	}
	if (result.kind === "egress_error") {
		return {
			deliveryOutcome: "network_error",
			healthOutcome: null,
			httpStatus: null,
			errorMessage: truncateError(result.message),
			retryable: true,
		}
	}
	if (result.kind === "network_error") {
		return {
			deliveryOutcome: "network_error",
			healthOutcome: "failed",
			httpStatus: null,
			errorMessage: truncateError(result.message),
			retryable: true,
		}
	}
	const status = result.status
	if (status >= 200 && status < 300) {
		return {
			deliveryOutcome: "http_2xx",
			healthOutcome: "delivered",
			httpStatus: status,
			errorMessage: null,
			retryable: false,
		}
	}
	if (status >= 300 && status < 400) {
		return {
			deliveryOutcome: "http_redirect",
			healthOutcome: "redirect",
			httpStatus: status,
			errorMessage: `Webhook endpoint returned HTTP ${status} redirect; redirects are not followed.`,
			retryable: false,
		}
	}
	if (status >= 400 && status < 500) {
		return {
			deliveryOutcome: "http_4xx",
			healthOutcome: "failed",
			httpStatus: status,
			errorMessage: `Webhook endpoint returned HTTP ${status}.`,
			retryable: true,
		}
	}
	return {
		deliveryOutcome: "http_5xx",
		healthOutcome: "failed",
		httpStatus: status,
		errorMessage: `Webhook endpoint returned HTTP ${status}.`,
		retryable: true,
	}
}

const minTimestamp = (...values: ReadonlyArray<number | null>): number | null => {
	let min: number | null = null
	for (const value of values) {
		if (value !== null && (min === null || value < min)) {
			min = value
		}
	}
	return min
}

export const WEBHOOK_DELIVERY_KEY_PREFIX = "wd/"
// Keep the completion marker when purging a deleted endpoint's delivery keys.
const RETAINED_QUEUE_RESTORED = "webhook/retained-sql-restored"
export const RetainedWebhookQueueRestored = Schema.Literal(true)
export const RetainedWebhookQueuePhase = Schema.Literals(["held", "active"])
const decodeRetainedPhase = Schema.decodeUnknownEffect(RetainedWebhookQueuePhase)
export const RetainedWebhookDeliveryReceipt = Schema.String.check(
	Schema.isPattern(/^[a-f0-9]{64}$/u),
)
const isRetainedQueueRestored = Schema.is(RetainedWebhookQueueRestored)

const DELETE_CHUNK = 128

const pad = (value: number) => String(value).padStart(16, "0")

const keys = {
	retainedQueuePhase: `${WEBHOOK_DELIVERY_KEY_PREFIX}retained/phase`,
	row: (id: string) => `${WEBHOOK_DELIVERY_KEY_PREFIX}d/${id}`,
	retainedReceipt: (id: string) => `webhook/retained-delivery/${id}`,
	dedupe: (key: string) => `${WEBHOOK_DELIVERY_KEY_PREFIX}k/${key}`,
	pendingPrefix: `${WEBHOOK_DELIVERY_KEY_PREFIX}p/`,
	pending: (row: StoredRow) =>
		`${WEBHOOK_DELIVERY_KEY_PREFIX}p/${pad(row.next_attempt_at ?? 0)}/${pad(row.created_at)}/${row.delivery_id}`,
	pendingUntil: (at: number) => `${WEBHOOK_DELIVERY_KEY_PREFIX}p/${pad(at + 1)}`,
	createdPrefix: `${WEBHOOK_DELIVERY_KEY_PREFIX}c/`,
	created: (row: Pick<StoredRow, "created_at" | "delivery_id">) =>
		`${WEBHOOK_DELIVERY_KEY_PREFIX}c/${pad(row.created_at)}/${row.delivery_id}`,
	terminalPrefix: `${WEBHOOK_DELIVERY_KEY_PREFIX}x/`,
	terminal: (row: StoredRow) =>
		`${WEBHOOK_DELIVERY_KEY_PREFIX}x/${pad(row.created_at)}/${row.delivery_id}`,
	terminalUntil: (at: number) => `${WEBHOOK_DELIVERY_KEY_PREFIX}x/${pad(at + 1)}`,
	failedPrefix: `${WEBHOOK_DELIVERY_KEY_PREFIX}f/`,
	failed: (row: StoredRow) =>
		`${WEBHOOK_DELIVERY_KEY_PREFIX}f/${pad(row.created_at)}/${row.delivery_id}`,
	failedUntil: (at: number) => `${WEBHOOK_DELIVERY_KEY_PREFIX}f/${pad(at + 1)}`,
	healthPrefix: `${WEBHOOK_DELIVERY_KEY_PREFIX}h/`,
	health: (outcome: StoredHealthOutcome) =>
		`${WEBHOOK_DELIVERY_KEY_PREFIX}h/${pad(outcome.created_at)}/${outcome.outcome_id}`,
	healthIndex: (outcomeId: string) => `${WEBHOOK_DELIVERY_KEY_PREFIX}hi/${outcomeId}`,
	pendingCount: `${WEBHOOK_DELIVERY_KEY_PREFIX}n/pending`,
	terminalCount: `${WEBHOOK_DELIVERY_KEY_PREFIX}n/terminal`,
	failedCount: `${WEBHOOK_DELIVERY_KEY_PREFIX}n/failed`,
}

type DeliveryBucket = "pending" | "failed" | "terminal"

const isPending = (row: StoredRow) => row.status === "pending"

const bucketOf = (row: StoredRow): DeliveryBucket =>
	row.status === "pending" ? "pending" : row.status === "failed" ? "failed" : "terminal"

const indexKeyOf = (row: StoredRow): string => {
	const bucket = bucketOf(row)
	return bucket === "pending"
		? keys.pending(row)
		: bucket === "failed"
			? keys.failed(row)
			: keys.terminal(row)
}

const countKeyOf = (bucket: DeliveryBucket): string =>
	bucket === "pending"
		? keys.pendingCount
		: bucket === "failed"
			? keys.failedCount
			: keys.terminalCount

const malformed = (cause: unknown) => new WebhookDeliveryStoreError({ cause: String(cause) })

const timeOf = (key: string | undefined, prefix: string) =>
	key === undefined ? null : Number(key.slice(prefix.length, prefix.length + 16))

const gone = (endpoint: WebhookEndpointState) =>
	endpoint.status === "" || endpoint.status === "deleted"

export interface WebhookDeliveryEngine {
	readonly restoreRetained: <R>(
		read: () => RetainedWebhookRows,
		arm: (nextAlarmAt: number | null) => Effect.Effect<void, never, R>,
	) => Effect.Effect<void, WebhookDeliveryStoreError, R>
	readonly importRetained: <R>(
		rows: ReadonlyArray<unknown>,
		arm: (nextAlarmAt: number | null) => Effect.Effect<void, never, R>,
		hold?: boolean,
	) => Effect.Effect<number, WebhookDeliveryStoreError, R>
	readonly activateRetained: <R>(
		arm: (nextAlarmAt: number | null) => Effect.Effect<void, never, R>,
	) => Effect.Effect<void, WebhookDeliveryStoreError, R>
	readonly verifyRetainedImport: (
		rows: ReadonlyArray<unknown>,
	) => Effect.Effect<ReadonlyArray<RetainedWebhookImportReceipt>, WebhookDeliveryStoreError>
	readonly nextAlarmAt: Effect.Effect<number | null, WebhookDeliveryStoreError>
	readonly enqueue: (
		input: EnqueueWebhookDeliveryInput,
		nowMillis: number,
	) => Effect.Effect<EnqueueWebhookResult, WebhookDeliveryStoreError>
	readonly getDelivery: (
		deliveryId: WebhookDeliveryId,
		nowMillis?: number,
	) => Effect.Effect<WebhookDeliveryRecord | null, WebhookDeliveryStoreError>
	readonly listDeliveries: (
		query: ListWebhookDeliveriesQuery,
		nowMillis?: number,
	) => Effect.Effect<ListWebhookDeliveriesPage, WebhookDeliveryStoreError>
	readonly redeliver: (
		deliveryId: WebhookDeliveryId,
		newDeliveryId: WebhookDeliveryId,
		nowMillis: number,
	) => Effect.Effect<EnqueueWebhookResult | null, WebhookDeliveryStoreError>
	readonly purge: Effect.Effect<void>
	readonly prune: (nowMillis: number) => Effect.Effect<void, WebhookDeliveryStoreError>
	readonly pendingHealthOutcomesCount: Effect.Effect<number>
	readonly drainDue: (
		deps: DrainWebhookDeliveriesDeps,
	) => Effect.Effect<DrainWebhookDeliveriesResult, WebhookDeliveryStoreError>
}

const decodeRetained = (raw: unknown) =>
	Effect.gen(function* () {
		const row = yield* Effect.mapError(decodeRow(raw), () =>
			malformed("Invalid retained webhook delivery"),
		)
		if (row.retry_delays_ms !== undefined && row.retry_delays_ms.length !== row.max_attempts - 1) {
			return yield* malformed("Retained retry schedule does not match the attempt budget")
		}
		return row
	})

const retainedPage = (rawRows: ReadonlyArray<unknown>) =>
	Effect.gen(function* () {
		if (rawRows.length > 32) {
			return yield* malformed("Retained webhook import exceeds one page")
		}
		return yield* Effect.forEach(rawRows, (raw) =>
			Effect.gen(function* () {
				const row = yield* decodeRetained(raw)
				const encoded = new TextEncoder().encode(JSON.stringify(row))
				const hash = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", encoded))
				const receipt = Hex.encode(new Uint8Array(hash))
				return { row, receipt }
			}),
		)
	})

export const makeWebhookDeliveryEngine = (
	webhookId: WebhookId,
	storage: ObjectStorage,
): WebhookDeliveryEngine => {
	const readRow = (id: string) =>
		Effect.flatMap(storage.get<unknown>(keys.row(id)), (value) =>
			value === undefined ? Effect.undefined : Effect.mapError(decodeRow(value), malformed),
		)

	const rowsOf = (ids: Iterable<string>) =>
		Effect.map(Effect.forEach(ids, readRow), (rows) =>
			rows.filter((row): row is StoredRow => row !== undefined),
		)

	const count = (key: string) => Effect.map(storage.get<number>(key), (value) => value ?? 0)

	const bump = (key: string, by: number) =>
		by === 0 ? Effect.void : Effect.flatMap(count(key), (value) => storage.put(key, value + by))

	const removeAll = (all: ReadonlyArray<string>) =>
		Effect.forEach(
			Array.from({ length: Math.ceil(all.length / DELETE_CHUNK) }, (_, index) =>
				all.slice(index * DELETE_CHUNK, (index + 1) * DELETE_CHUNK),
			),
			(chunk) => storage.delete(chunk),
			{ discard: true },
		)

	const firstKey = (prefix: string) =>
		Effect.map(storage.list<string>({ prefix, limit: 1 }), (entries) => [...entries.keys()][0])

	const ensureTerminalPartitions = Effect.gen(function* () {
		if ((yield* storage.get<number>(keys.failedCount)) !== undefined) {
			return
		}
		if ((yield* firstKey(keys.terminalPrefix)) === undefined) {
			return
		}
		const terminalEntries = yield* storage.list<string>({ prefix: keys.terminalPrefix })
		const existingFailed = yield* storage.list<string>({ prefix: keys.failedPrefix })
		const seenFailed = new Set(existingFailed.keys())
		const removeFromTerminal: Array<string> = []
		let terminalTotal = 0
		let failedTotal = seenFailed.size
		for (const [key, id] of terminalEntries.entries()) {
			const row = yield* readRow(id)
			if (row === undefined) {
				removeFromTerminal.push(key)
				continue
			}
			const bucket = bucketOf(row)
			if (bucket === "failed") {
				const failedKey = keys.failed(row)
				if (!seenFailed.has(failedKey)) {
					seenFailed.add(failedKey)
					yield* storage.put(failedKey, row.delivery_id)
					failedTotal += 1
				}
				removeFromTerminal.push(key)
			} else if (bucket === "terminal") {
				terminalTotal += 1
			} else {
				removeFromTerminal.push(key)
			}
		}
		if (removeFromTerminal.length > 0) {
			yield* removeAll(removeFromTerminal)
		}
		yield* storage.put(keys.terminalCount, terminalTotal)
		yield* storage.put(keys.failedCount, failedTotal)
	})

	const writeRow = (
		previous: StoredRow | undefined,
		written: Omit<StoredRow, "status"> & { readonly status: DeliveryLifecycle["status"] },
	) =>
		Effect.gen(function* () {
			const next = yield* Effect.mapError(decodeRow(written), malformed)
			const previousBucket = previous === undefined ? undefined : bucketOf(previous)
			const nextBucket = bucketOf(next)
			if (
				nextBucket !== "pending" ||
				(previousBucket !== undefined && previousBucket !== "pending")
			) {
				yield* ensureTerminalPartitions
				if ((yield* storage.get<number>(keys.failedCount)) === undefined) {
					yield* storage.put(keys.failedCount, 0)
				}
			}
			yield* storage.put(keys.row(next.delivery_id), next)
			if (previous === undefined) {
				yield* storage.put(keys.created(next), next.delivery_id)
				yield* storage.put(keys.dedupe(next.dedupe_key), next.delivery_id)
			}
			const previousIndexKey = previous === undefined ? undefined : indexKeyOf(previous)
			const nextIndexKey = indexKeyOf(next)
			if (previousIndexKey !== undefined && previousIndexKey !== nextIndexKey) {
				yield* storage.delete(previousIndexKey)
			}
			if (previousIndexKey !== nextIndexKey) {
				yield* storage.put(nextIndexKey, next.delivery_id)
			}
			if (previousBucket !== nextBucket) {
				if (previousBucket !== undefined) {
					yield* bump(countKeyOf(previousBucket), -1)
				}
				yield* bump(countKeyOf(nextBucket), 1)
			}
		})

	const deleteRow = (row: StoredRow) =>
		Effect.gen(function* () {
			const bucket = bucketOf(row)
			yield* storage.delete([
				keys.row(row.delivery_id),
				keys.created(row),
				keys.dedupe(row.dedupe_key),
				indexKeyOf(row),
			])
			yield* bump(countKeyOf(bucket), -1)
		})

	const retainedQueuePhase = Effect.flatMap(storage.get(keys.retainedQueuePhase), (raw) =>
		raw === undefined
			? Effect.undefined
			: decodeRetainedPhase(raw).pipe(
					Effect.mapError(() => malformed("Invalid retained webhook queue phase")),
				),
	)

	const nextAlarmAt = Effect.gen(function* () {
		if ((yield* retainedQueuePhase) === "held") {
			return null
		}
		const nextHealthAt = timeOf(yield* firstKey(keys.healthPrefix), keys.healthPrefix)
		const nextDeliveryAt = timeOf(yield* firstKey(keys.pendingPrefix), keys.pendingPrefix)
		const oldestTerminalAt = timeOf(yield* firstKey(keys.terminalPrefix), keys.terminalPrefix)
		const oldestFailedAt = timeOf(yield* firstKey(keys.failedPrefix), keys.failedPrefix)
		const oldestRetainedAt = minTimestamp(oldestTerminalAt, oldestFailedAt)
		return minTimestamp(
			nextHealthAt,
			nextDeliveryAt,
			oldestRetainedAt === null ? null : oldestRetainedAt + WEBHOOK_RETENTION_MS,
		)
	})

	const pruneBucket = (
		prefix: string,
		until: (at: number) => string,
		countKey: string,
		maxStored: number,
		nowMillis: number,
	) =>
		Effect.gen(function* () {
			const expired = yield* storage.list<string>({
				prefix,
				end: until(nowMillis - WEBHOOK_RETENTION_MS),
			})
			for (const row of yield* rowsOf(expired.values())) {
				yield* deleteRow(row)
			}
			const excess = (yield* count(countKey)) - maxStored
			if (excess > 0) {
				const oldest = yield* storage.list<string>({ prefix, limit: excess })
				for (const row of yield* rowsOf(oldest.values())) {
					yield* deleteRow(row)
				}
			}
		})

	const prune = (nowMillis: number) =>
		storage.transaction(
			Effect.gen(function* () {
				yield* ensureTerminalPartitions
				yield* pruneBucket(
					keys.terminalPrefix,
					keys.terminalUntil,
					keys.terminalCount,
					WEBHOOK_MAX_STORED_DELIVERIES,
					nowMillis,
				)
				yield* pruneBucket(
					keys.failedPrefix,
					keys.failedUntil,
					keys.failedCount,
					WEBHOOK_MAX_STORED_FAILED_DELIVERIES,
					nowMillis,
				)
			}),
		)

	const enqueue = (input: EnqueueWebhookDeliveryInput, nowMillis: number) =>
		Effect.gen(function* () {
			const existingId = yield* storage.get<string>(keys.dedupe(input.dedupe_key))
			const existing = existingId === undefined ? undefined : yield* readRow(existingId)
			if (existing !== undefined) {
				return { record: toRecord(webhookId, existing), nextAlarmAt: yield* nextAlarmAt }
			}
			if ((yield* readRow(input.delivery_id)) !== undefined) {
				return yield* new WebhookDeliveryStoreError({
					cause: "A webhook delivery already uses this ID.",
				})
			}
			if ((yield* count(keys.pendingCount)) >= WEBHOOK_MAX_PENDING_DELIVERIES) {
				return yield* new WebhookDeliveryStoreError({
					cause: `Webhook ${webhookId} pending delivery queue is full (${WEBHOOK_MAX_PENDING_DELIVERIES}).`,
				})
			}
			const delivery = queueDelivery(WEBHOOK_MAX_ATTEMPTS, nowMillis)
			const row = {
				delivery_id: input.delivery_id,
				event_id: input.event_id,
				event_type: input.event_type,
				dedupe_key: input.dedupe_key,
				payload_json: input.payload_json,
				status: delivery.status,
				attempt_count: delivery.attempts,
				max_attempts: delivery.max_attempts,
				next_attempt_at: delivery.next_attempt_at,
				last_attempt_at: null,
				last_http_status: null,
				last_outcome: null,
				last_error: null,
				created_at: nowMillis,
				updated_at: nowMillis,
				completed_at: null,
			}
			yield* writeRow(undefined, row)
			yield* prune(nowMillis)
			const stored = yield* readRow(input.delivery_id)
			if (stored === undefined) {
				return yield* new WebhookDeliveryStoreError({
					cause: `Failed to read inserted delivery ${input.delivery_id}.`,
				})
			}
			return { record: toRecord(webhookId, stored), nextAlarmAt: yield* nextAlarmAt }
		})

	const getDelivery = (deliveryId: WebhookDeliveryId, nowMillis?: number) =>
		Effect.gen(function* () {
			if (nowMillis !== undefined) {
				yield* prune(nowMillis)
			}
			const row = yield* readRow(deliveryId)
			return row === undefined ? null : toRecord(webhookId, row)
		})

	const listDeliveries = (query: ListWebhookDeliveriesQuery, nowMillis?: number) =>
		Effect.gen(function* () {
			if (nowMillis !== undefined) {
				yield* prune(nowMillis)
			}
			const limit = Math.max(1, Math.min(100, query.limit ?? 50))
			const cursor = query.page === undefined ? null : parseCursor(query.page)
			const ids = yield* storage.list<string>({
				prefix: keys.createdPrefix,
				...(cursor === null ? {} : { end: keys.created(cursor) }),
				reverse: true,
				limit: limit + 1,
			})
			const rows = yield* rowsOf(ids.values())
			const page = rows.slice(0, limit)
			const last = page.at(-1)
			return {
				data: page.map((row) => toRecord(webhookId, row)),
				next_page: rows.length > limit && last !== undefined ? formatCursor(last) : null,
			}
		})

	const redeliver = (
		deliveryId: WebhookDeliveryId,
		newDeliveryId: WebhookDeliveryId,
		nowMillis: number,
	) =>
		Effect.gen(function* () {
			yield* prune(nowMillis)
			const original = yield* readRow(deliveryId)
			if (original === undefined) {
				return null
			}
			return yield* enqueue(
				{
					delivery_id: newDeliveryId,
					event_id: WebhookEventId.make(original.event_id),
					event_type: original.event_type,
					dedupe_key: `redeliver:${newDeliveryId}`,
					payload_json: original.payload_json,
				},
				nowMillis,
			)
		})

	const purge = storage.transaction(
		Effect.flatMap(storage.list({ prefix: WEBHOOK_DELIVERY_KEY_PREFIX }), (entries) =>
			removeAll([...entries.keys()]),
		),
	)

	const listPendingHealthOutcomes = Effect.flatMap(
		storage.list<unknown>({ prefix: keys.healthPrefix }),
		(entries) =>
			Effect.forEach(entries.values(), (value) =>
				Effect.mapError(decodeHealthOutcome(value), malformed),
			),
	)

	const recordPendingHealthOutcome = (outcome: StoredHealthOutcome) =>
		Effect.gen(function* () {
			if ((yield* storage.get<string>(keys.healthIndex(outcome.outcome_id))) !== undefined) {
				return
			}
			yield* storage.put(keys.health(outcome), outcome)
			yield* storage.put(keys.healthIndex(outcome.outcome_id), keys.health(outcome))
		})

	const restoreDelivery = (row: StoredRow) =>
		Effect.gen(function* () {
			const current = yield* readRow(row.delivery_id)
			const dedupe = yield* storage.get<string>(keys.dedupe(row.dedupe_key))
			if (current === undefined && dedupe === undefined) {
				yield* writeRow(undefined, row)
			} else if (dedupe !== row.delivery_id || !sameJson(current, row)) {
				return yield* malformed("Retained webhook delivery conflicts with object storage")
			}
		})

	const verifyRetainedImport: WebhookDeliveryEngine["verifyRetainedImport"] = (rawRows) =>
		Effect.gen(function* () {
			const rows = yield* retainedPage(rawRows)
			return yield* storage.transaction(
				Effect.forEach(rows, ({ row, receipt }) =>
					Effect.gen(function* () {
						const stored = yield* storage.get<string>(keys.retainedReceipt(row.delivery_id))
						if (stored !== receipt) {
							return yield* malformed("Retained webhook delivery receipt does not match the import")
						}
						return { deliveryId: WebhookDeliveryId.make(row.delivery_id), digest: stored }
					}),
				),
			)
		})

	const importRetained: WebhookDeliveryEngine["importRetained"] = (rawRows, arm, hold = false) =>
		Effect.gen(function* () {
			const rows = yield* retainedPage(rawRows)
			return yield* storage.transaction(
				Effect.gen(function* () {
					if (hold && (yield* retainedQueuePhase) === undefined) {
						yield* storage.put(keys.retainedQueuePhase, "held")
					}
					let imported = 0
					for (const { row, receipt } of rows) {
						const key = keys.retainedReceipt(row.delivery_id)
						const retained = yield* storage.get<string>(key)
						if (retained !== undefined) {
							if (retained !== receipt) {
								return yield* malformed("Retained webhook delivery import was changed on replay")
							}
							continue
						}
						yield* restoreDelivery(row)
						yield* storage.put(key, receipt)
						imported += 1
					}
					yield* arm(yield* nextAlarmAt)
					return imported
				}),
			)
		})

	const activateRetained: WebhookDeliveryEngine["activateRetained"] = (arm) =>
		storage.transaction(
			Effect.gen(function* () {
				const phase = yield* retainedQueuePhase
				if (phase === undefined) {
					return yield* malformed("Retained webhook queue was not prepared")
				}
				if (phase === "held") {
					yield* storage.put(keys.retainedQueuePhase, "active")
				}
				yield* arm(yield* nextAlarmAt)
			}),
		)

	const restoreRetained: WebhookDeliveryEngine["restoreRetained"] = (read, arm) =>
		storage.transaction(
			Effect.gen(function* () {
				if (isRetainedQueueRestored(yield* storage.get(RETAINED_QUEUE_RESTORED))) {
					return
				}
				const retained = read()
				for (const raw of retained.deliveries) {
					yield* restoreDelivery(yield* decodeRetained(raw))
				}
				for (const raw of retained.healthOutcomes) {
					const outcome = yield* Effect.mapError(decodeHealthOutcome(raw), () =>
						malformed("Invalid retained webhook health outcome"),
					)
					const key = yield* storage.get<string>(keys.healthIndex(outcome.outcome_id))
					if (key === undefined) {
						yield* recordPendingHealthOutcome(outcome)
					} else if (!sameJson(yield* storage.get(key), outcome)) {
						return yield* malformed("Retained webhook health outcome conflicts with object storage")
					}
				}
				yield* storage.put(RETAINED_QUEUE_RESTORED, true)
				yield* arm(yield* nextAlarmAt)
			}),
		)

	const deletePendingHealthOutcome = (outcomeId: string) =>
		storage.transaction(
			Effect.gen(function* () {
				const key = yield* storage.get<string>(keys.healthIndex(outcomeId))
				yield* storage.delete([keys.healthIndex(outcomeId), ...(key === undefined ? [] : [key])])
			}),
		)

	const updateRow = (
		row: StoredRow,
		change: Partial<Omit<StoredRow, "status">> & {
			readonly status?: DeliveryLifecycle["status"]
		},
	) => writeRow(row, { ...row, ...change })

	const currentAttempt = (expected: StoredRow) =>
		Effect.map(readRow(expected.delivery_id), (current) =>
			current !== undefined &&
			isPending(current) &&
			current.dedupe_key === expected.dedupe_key &&
			current.created_at === expected.created_at &&
			current.attempt_count === expected.attempt_count &&
			current.next_attempt_at === expected.next_attempt_at
				? current
				: undefined,
		)

	const skipRow = (row: StoredRow, at: number, reason: string) => {
		const skipped = skipDelivery(lifecycleOf(row), at)
		return updateRow(row, {
			status: skipped.status,
			next_attempt_at: skipped.next_attempt_at,
			completed_at: skipped.completed_at,
			updated_at: at,
			last_error: truncateError(reason),
		})
	}

	const skipAllPending = (nowMillis: number, reason: string) =>
		storage.transaction(
			Effect.gen(function* () {
				const pending = yield* storage.list<string>({ prefix: keys.pendingPrefix })
				for (const row of yield* rowsOf(pending.values())) {
					yield* skipRow(row, nowMillis, reason)
				}
			}),
		)

	const flushHealthOutcomes = (
		deps: DrainWebhookDeliveriesDeps,
		currentEndpoint: WebhookEndpointState,
	) =>
		Effect.gen(function* () {
			let endpoint = currentEndpoint
			for (const entry of yield* listPendingHealthOutcomes) {
				endpoint = yield* deps.recordOutcome({
					outcome_id: entry.outcome_id,
					definition_revision: entry.definition_revision,
					outcome: entry.outcome,
					observed_at: entry.observed_at,
				})
				yield* deletePendingHealthOutcome(entry.outcome_id)
			}
			return endpoint
		})

	const deriveSecretsForAttempt = (
		deps: DrainWebhookDeliveriesDeps,
		masterKey: Mac.Key,
		endpoint: WebhookEndpointState,
		attemptAt: number,
	) =>
		Effect.gen(function* () {
			const resolveSecret = (secretRevision: number, secretSalt: string) => {
				const input = { webhookId, secretRevision, secretSalt, workspaceId: endpoint.workspace_id }
				const derive = deriveWebhookSigningSecret(deps.mac, masterKey, input)
				return Effect.gen(function* () {
					const retained = yield* deps.resolveSecret?.(input) ?? Effect.undefined
					return retained ?? (yield* derive)
				})
			}
			const secrets: Array<string> = [
				yield* resolveSecret(endpoint.secret_revision, endpoint.secret_salt),
			]
			if (
				endpoint.previous_secret_revision > 0 &&
				endpoint.previous_secret_salt.length > 0 &&
				endpoint.previous_secret_expires_at > attemptAt
			) {
				secrets.push(
					yield* resolveSecret(endpoint.previous_secret_revision, endpoint.previous_secret_salt),
				)
			}
			return secrets
		})

	const purged = (processed: number) =>
		Effect.as(purge, { processed, purged: true, nextAlarmAt: null })

	const drainDue = (deps: DrainWebhookDeliveriesDeps) =>
		Effect.gen(function* () {
			if ((yield* retainedQueuePhase) === "held") {
				return { processed: 0, purged: false, nextAlarmAt: null }
			}
			const nowMillis = yield* Clock.currentTimeMillis
			let endpoint = yield* deps.readEndpoint
			if (gone(endpoint)) {
				return yield* purged(0)
			}
			endpoint = yield* flushHealthOutcomes(deps, endpoint)
			if (gone(endpoint)) {
				return yield* purged(0)
			}
			if (endpoint.status !== "active") {
				yield* skipAllPending(nowMillis, `Webhook endpoint is ${endpoint.status}.`)
				yield* prune(nowMillis)
				return { processed: 0, purged: false, nextAlarmAt: yield* nextAlarmAt }
			}
			if (deps.canDispatch !== undefined && !(yield* deps.canDispatch(endpoint))) {
				yield* skipAllPending(nowMillis, "Webhook workspace is not active for delivery.")
				yield* prune(nowMillis)
				return { processed: 0, purged: false, nextAlarmAt: yield* nextAlarmAt }
			}

			const due = yield* storage.list<string>({
				prefix: keys.pendingPrefix,
				end: keys.pendingUntil(nowMillis),
				limit: deps.batchSize ?? WEBHOOK_BATCH_PER_ALARM,
			})
			const dueRows = yield* rowsOf(due.values())
			if (dueRows.length === 0) {
				yield* prune(nowMillis)
				return { processed: 0, purged: false, nextAlarmAt: yield* nextAlarmAt }
			}

			let cachedMasterKey: Mac.Key | undefined
			let processed = 0
			for (const [index, row] of dueRows.entries()) {
				if (index > 0) {
					endpoint = yield* deps.readEndpoint
					if (gone(endpoint)) {
						return yield* purged(processed)
					}
					endpoint = yield* flushHealthOutcomes(deps, endpoint)
					if (gone(endpoint)) {
						return yield* purged(processed)
					}
				}

				const attemptAt = yield* Clock.currentTimeMillis
				if (endpoint.status !== "active") {
					yield* skipAllPending(attemptAt, `Webhook endpoint is ${endpoint.status}.`)
					break
				}
				if (deps.canDispatch !== undefined && !(yield* deps.canDispatch(endpoint))) {
					yield* skipAllPending(attemptAt, "Webhook workspace is not active for delivery.")
					break
				}
				const definitionChanged =
					row.retained_definition_revision !== undefined &&
					row.retained_definition_revision !== endpoint.definition_revision
				const unsubscribed =
					row.event_type !== WEBHOOK_TEST_EVENT_TYPE &&
					!matchesWebhookSubscription(endpoint.event_types, row.event_type)
				if (definitionChanged || unsubscribed) {
					const skipped = yield* storage.transaction(
						Effect.gen(function* () {
							const current = yield* currentAttempt(row)
							if (current === undefined) {
								return false
							}
							yield* skipRow(
								current,
								attemptAt,
								definitionChanged
									? "Webhook endpoint definition changed since the delivery was retained."
									: `Webhook endpoint is no longer subscribed to ${current.event_type}.`,
							)
							return true
						}),
					)
					processed += Number(skipped)
					continue
				}

				const timing = deliveryTiming(row.created_at, row.next_attempt_at ?? attemptAt, attemptAt)
				const observe = (state: DeliverySample["state"], failure: DeliverySample["failure"]) =>
					deps.observe?.({ ...timing, state, failure }) ?? Effect.void
				const attemptRevision = endpoint.definition_revision
				const nextAttemptCount = row.attempt_count + 1
				const outcomeId = `${row.delivery_id}:${nextAttemptCount}`
				const validatedUrl = parsePublicHttpsWebhookUrl(endpoint.url)
				let classified: ClassifiedHttpResult
				let finishedAt = attemptAt
				let throttledMs = 0
				if (validatedUrl === null) {
					classified = {
						...classifyHttpResult({
							kind: "invalid_destination",
							message: "Webhook destination URL is not a permitted public HTTPS address.",
						}),
						httpStatus: row.last_http_status,
					}
				} else {
					cachedMasterKey ??= yield* deps.masterKey
					const secrets = yield* deriveSecretsForAttempt(deps, cachedMasterKey, endpoint, attemptAt)
					const timestampSeconds = Math.floor(attemptAt / 1000)
					const signingId = signingIdForDelivery(row)
					const signature = yield* signStandardWebhook({
						secrets,
						webhookId: signingId,
						timestampSeconds,
						payload: row.payload_json,
					})
					const current = yield* deps.readEndpoint
					if (
						current.status !== "active" ||
						current.definition_revision !== attemptRevision ||
						current.secret_revision !== endpoint.secret_revision ||
						current.previous_secret_revision !== endpoint.previous_secret_revision
					) {
						// Leave the delivery due so the next drain reads and signs with the current endpoint.
						continue
					}
					const send = deps.sender.send({
						url: validatedUrl,
						headers: {
							"user-agent": WEBHOOK_USER_AGENT,
							[STANDARD_WEBHOOK_HEADERS.id]: signingId,
							[STANDARD_WEBHOOK_HEADERS.timestamp]: String(timestampSeconds),
							[STANDARD_WEBHOOK_HEADERS.signature]: signature,
						},
						body: row.payload_json,
						timeoutMs: WEBHOOK_DELIVERY_TIMEOUT_MS,
					})
					const attempt = {
						workspaceId: current.workspace_id,
						deliveryId: row.delivery_id,
						ordinal: nextAttemptCount,
					}
					yield* observe("in_flight", "none")
					const httpResult = yield* deps.sendAttempt?.(attempt, send) ?? send
					if (httpResult.kind === "deferred") {
						const resumedAt = Math.max(httpResult.until, (yield* Clock.currentTimeMillis) + 1000)
						yield* storage.transaction(
							Effect.gen(function* () {
								const currentRow = yield* currentAttempt(row)
								if (currentRow !== undefined) {
									yield* updateRow(currentRow, { next_attempt_at: resumedAt })
								}
							}),
						)
						continue
					}

					finishedAt = yield* Clock.currentTimeMillis
					classified = classifyHttpResult(httpResult)
					throttledMs = throttleDelayMs(httpResult, finishedAt)
				}
				processed += 1

				const result: AttemptResult =
					classified.healthOutcome === "delivered"
						? "delivered"
						: classified.retryable
							? "retryable"
							: "permanent"
				const jitter =
					result === "retryable" && deps.jitterFraction !== undefined
						? yield* deps.jitterFraction
						: 0
				const scheduledDelay =
					result === "retryable"
						? (row.retry_delays_ms?.[nextAttemptCount - 1] ??
							retryDelayMsForAttempt(nextAttemptCount, jitter) ??
							0)
						: 0
				const retryDelay = scheduledDelay === 0 ? 0 : Math.max(scheduledDelay, throttledMs)
				const delivery = recordDeliveryAttempt(lifecycleOf(row), result, finishedAt, retryDelay)
				const healthOutcome =
					classified.healthOutcome === "delivered" && endpoint.failure_window_started_at === 0
						? null
						: classified.healthOutcome
				const settled = yield* storage
					.transaction(
						Effect.gen(function* () {
							const current = yield* currentAttempt(row)
							if (current === undefined) {
								return false
							}
							yield* updateRow(current, {
								status: delivery.status,
								attempt_count: delivery.attempts,
								next_attempt_at: delivery.next_attempt_at,
								completed_at: delivery.completed_at,
								last_attempt_at: finishedAt,
								last_http_status: classified.httpStatus,
								last_outcome: classified.deliveryOutcome,
								last_error: classified.errorMessage,
								updated_at: finishedAt,
							})
							if (healthOutcome !== null) {
								yield* recordPendingHealthOutcome({
									outcome_id: outcomeId,
									definition_revision: attemptRevision,
									outcome: healthOutcome,
									observed_at: finishedAt,
									created_at: finishedAt,
								})
							}
							return true
						}),
					)
					.pipe(
						Effect.tapCause(() =>
							observe("unknown", result === "delivered" ? "acknowledgement" : "persistence"),
						),
					)
				if (settled) {
					yield* observe(
						delivery.status === "failed"
							? "terminal"
							: delivery.status === "pending"
								? "delayed"
								: "delivered",
						result === "delivered"
							? "none"
							: classified.deliveryOutcome === "invalid_destination"
								? "configuration"
								: "recipient",
					)
				}
				if (settled && healthOutcome !== null) {
					endpoint = yield* flushHealthOutcomes(deps, endpoint)
					if (gone(endpoint)) {
						return yield* purged(processed)
					}
					if (endpoint.status !== "active") {
						yield* skipAllPending(finishedAt, `Webhook endpoint is ${endpoint.status}.`)
						break
					}
				}
			}

			const doneAt = yield* Clock.currentTimeMillis
			yield* prune(doneAt)
			return { processed, purged: false, nextAlarmAt: yield* nextAlarmAt }
		})

	return {
		restoreRetained,
		importRetained,
		activateRetained,
		verifyRetainedImport,
		nextAlarmAt,
		enqueue,
		getDelivery,
		listDeliveries,
		redeliver,
		purge,
		prune,
		pendingHealthOutcomesCount: Effect.map(
			storage.list({ prefix: keys.healthPrefix }),
			(entries) => entries.size,
		),
		drainDue,
	}
}
