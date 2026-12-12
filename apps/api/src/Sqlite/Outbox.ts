import type { DoSql } from "./SqlStorage.ts"

export const OUTBOX_CLAIM_WINDOW_MS = 60_000
export const OUTBOX_MIN_BACKOFF_MS = 1000
export const OUTBOX_MAX_BACKOFF_MS = 3_600_000
export const OUTBOX_STUCK_ATTEMPTS = 12

const DEFAULT_OUTBOX_CONCURRENCY = 6
const MAX_OUTBOX_ERROR_LENGTH = 512

export const outboxBackoffMs = (attempts: number): number =>
	Math.min(
		OUTBOX_MAX_BACKOFF_MS,
		OUTBOX_MIN_BACKOFF_MS * 2 ** Math.min(16, Math.max(0, attempts - 1)),
	)

export interface SqlOutboxItem {
	readonly queuedAt: number
	readonly attempts: number
}

export interface SqlOutboxFailureUpdate {
	readonly attempts: number
	readonly nextAttemptAt: number
	readonly lastError: string
}

export interface SqlOutboxDrainOptions<TItem extends SqlOutboxItem> {
	readonly sql: DoSql
	readonly nowMs: number
	readonly batchSize: number
	readonly concurrency?: number
	readonly claimWindowMs?: number
	readonly stuckAttempts?: number
	readonly selectDue: (nowMs: number, limit: number) => ReadonlyArray<TItem>
	readonly claimRow: (item: TItem, claimUntilMs: number) => void
	readonly deliver: (item: TItem) => Promise<void>
	readonly deleteRow: (item: TItem) => void
	readonly recordFailure: (item: TItem, failure: SqlOutboxFailureUpdate) => void
	readonly countRemaining: () => number
	readonly onStuck?: (item: TItem, error: unknown, attempts: number) => void
}

export interface SqlOutboxDrainResult {
	readonly attempted: number
	readonly flushed: number
	readonly failed: number
	readonly stuck: number
	readonly remaining: number
	readonly maxLagMs: number
}

export const drainSqlOutbox = async <TItem extends SqlOutboxItem>(
	options: SqlOutboxDrainOptions<TItem>,
): Promise<SqlOutboxDrainResult> => {
	const nowMs = Math.floor(options.nowMs)
	const batchSize = Math.max(1, Math.floor(options.batchSize))
	const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_OUTBOX_CONCURRENCY))
	const claimWindowMs = Math.max(1, Math.floor(options.claimWindowMs ?? OUTBOX_CLAIM_WINDOW_MS))
	const stuckAttempts = Math.max(1, Math.floor(options.stuckAttempts ?? OUTBOX_STUCK_ATTEMPTS))
	const claimUntilMs = Math.floor(nowMs + claimWindowMs)

	const claimed = options.sql.transaction(() => {
		const rows = options.selectDue(nowMs, batchSize)
		for (const item of rows) {
			options.claimRow(item, claimUntilMs)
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
				try {
					await options.deliver(item)
					options.deleteRow(item)
					flushed += 1
				} catch (error) {
					const nextAttempts = item.attempts + 1
					const nextAttemptAt = Math.floor(nowMs + outboxBackoffMs(nextAttempts))
					const message = error instanceof Error ? error.message : String(error)
					options.recordFailure(item, {
						attempts: nextAttempts,
						nextAttemptAt,
						lastError: message.slice(0, MAX_OUTBOX_ERROR_LENGTH),
					})
					failed += 1
					if (nextAttempts >= stuckAttempts) {
						stuck += 1
						options.onStuck?.(item, error, nextAttempts)
					}
				}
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
