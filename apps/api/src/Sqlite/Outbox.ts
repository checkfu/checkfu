import { isObjectUpdating } from "../Placement.ts"
import type { DoSql } from "./SqlStorage.ts"

/** Lease duration (ms) applied when claiming due outbox rows before delivery. */
export const OUTBOX_CLAIM_WINDOW_MS = 60_000
/** Initial retry backoff delay (ms) after the first failed outbox delivery attempt. */
export const OUTBOX_MIN_BACKOFF_MS = 1000
/** Maximum exponential backoff delay (ms) between outbox delivery retries (1 hour). */
export const OUTBOX_MAX_BACKOFF_MS = 3_600_000
/** Attempt threshold at which an outbox row is reported via `onStuck` while continuing retries. */
export const OUTBOX_STUCK_ATTEMPTS = 12

const DEFAULT_OUTBOX_CONCURRENCY = 6
const MAX_OUTBOX_ERROR_LENGTH = 512

/** Computes bounded exponential backoff in milliseconds for a 1-based retry attempt count. */
export const outboxBackoffMs = (attempts: number): number =>
	Math.min(
		OUTBOX_MAX_BACKOFF_MS,
		OUTBOX_MIN_BACKOFF_MS * 2 ** Math.min(16, Math.max(0, attempts - 1)),
	)

type DeliveryFailure = "none" | "recipient" | "configuration" | "persistence" | "acknowledgement"

/** Snapshot of a queued row or the outcome of one attempt. */
export interface DeliverySample {
	readonly state: "due" | "delayed" | "in_flight" | "terminal" | "delivered" | "empty" | "unknown"
	readonly failure: DeliveryFailure
	readonly overdueMs: number
	readonly ageMs: number
}

/** Age since enqueue and delay beyond the unmodified scheduled attempt. */
export const deliveryTiming = (queuedAt: number, dueAt: number, nowMs: number) => ({
	ageMs: Math.max(0, nowMs - queuedAt),
	overdueMs: Math.max(0, nowMs - dueAt),
})

/** Minimum metadata required for a row drained by `drainSqlOutbox`. */
export interface SqlOutboxItem {
	readonly queuedAt: number
	readonly dueAt: number
	readonly attempts: number
}

/** Failure metadata passed to `recordFailure` when an outbox item delivery throws. */
export interface SqlOutboxFailureUpdate {
	readonly attempts: number
	readonly nextAttemptAt: number
	readonly lastError: string
}

/** Callbacks and bounds configuring a single SQLite outbox drain pass. */
export interface SqlOutboxDrainOptions<TItem extends SqlOutboxItem> {
	readonly sql: DoSql
	readonly nowMs: number
	readonly batchSize: number
	readonly concurrency?: number
	readonly claimWindowMs?: number
	readonly stuckAttempts?: number
	readonly selectDue: (nowMs: number, limit: number) => ReadonlyArray<TItem>
	readonly claimRow: (item: TItem, claimUntilMs: number, claimId: string) => void
	readonly deliver: (item: TItem) => Promise<void>
	readonly deleteRow: (item: TItem, claimId: string) => boolean
	readonly recordFailure: (item: TItem, failure: SqlOutboxFailureUpdate, claimId: string) => boolean
	readonly countRemaining: () => number
	readonly observe?: (item: TItem, sample: DeliverySample) => void
	readonly onStuck?: (item: TItem, error: unknown, attempts: number) => void
}

/** Summary counts and lag metrics returned by a single `drainSqlOutbox` execution. */
export interface SqlOutboxDrainResult {
	readonly attempted: number
	readonly flushed: number
	readonly failed: number
	readonly stuck: number
	readonly remaining: number
	readonly maxLagMs: number
}

/** Claims due outbox rows in one SQLite transaction, delivers them with bounded concurrency, and reschedules failures. */
export const drainSqlOutbox = async <TItem extends SqlOutboxItem>(
	options: SqlOutboxDrainOptions<TItem>,
): Promise<SqlOutboxDrainResult> => {
	const nowMs = Math.floor(options.nowMs)
	const batchSize = Math.max(1, Math.floor(options.batchSize))
	const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_OUTBOX_CONCURRENCY))
	const claimWindowMs = Math.max(1, Math.floor(options.claimWindowMs ?? OUTBOX_CLAIM_WINDOW_MS))
	const stuckAttempts = Math.max(1, Math.floor(options.stuckAttempts ?? OUTBOX_STUCK_ATTEMPTS))
	const claimUntilMs = Math.floor(nowMs + claimWindowMs)

	const claimId = crypto.randomUUID()
	const claimed = options.sql.transaction(() => {
		const rows = options.selectDue(nowMs, batchSize)
		for (const item of rows) {
			options.claimRow(item, claimUntilMs, claimId)
		}
		return rows
	})

	let maxLagMs = 0
	for (const item of claimed) {
		maxLagMs = Math.max(maxLagMs, Math.max(0, nowMs - item.queuedAt))
	}

	let flushed = 0
	let failed = 0
	let stuck = 0

	if (claimed.length > 0) {
		let cursor = 0
		const workerCount = Math.min(concurrency, claimed.length)
		const workers = Array.from({ length: workerCount }, async () => {
			while (cursor < claimed.length) {
				const index = cursor
				cursor += 1
				const item = claimed[index]
				if (item === undefined) {
					continue
				}
				const timing = deliveryTiming(item.queuedAt, item.dueAt, nowMs)
				let delivered = false
				try {
					await options.deliver(item)
					delivered = true
					if (!options.deleteRow(item, claimId)) {
						continue
					}
				} catch (error) {
					const updating = isObjectUpdating(error)
					const nextAttempts = updating ? item.attempts : item.attempts + 1
					const nextAttemptAt = Math.floor(nowMs + outboxBackoffMs(nextAttempts))
					const message = error instanceof Error ? error.message : String(error)
					let updated: boolean
					try {
						updated = options.recordFailure(
							item,
							{
								attempts: nextAttempts,
								nextAttemptAt,
								lastError: message.slice(0, MAX_OUTBOX_ERROR_LENGTH),
							},
							claimId,
						)
					} catch (error) {
						options.observe?.(item, {
							...timing,
							state: "unknown",
							failure: delivered ? "acknowledgement" : "persistence",
						})
						throw error
					}
					if (!updated) {
						continue
					}
					options.observe?.(item, {
						...timing,
						state: "delayed",
						failure: delivered ? "acknowledgement" : "recipient",
					})
					failed += 1
					if (!updating && nextAttempts >= stuckAttempts) {
						stuck += 1
						options.onStuck?.(item, error, nextAttempts)
					}
					continue
				}
				flushed += 1
				options.observe?.(item, { ...timing, state: "delivered", failure: "none" })
			}
		})
		await Promise.all(workers)
	}

	return {
		attempted: claimed.length,
		flushed,
		failed,
		stuck,
		remaining: options.countRemaining(),
		maxLagMs,
	}
}
