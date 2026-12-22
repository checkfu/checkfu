import { describe, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { orDieObjectUpdating } from "../src/Placement.ts"
import {
	OUTBOX_CLAIM_WINDOW_MS,
	OUTBOX_MAX_BACKOFF_MS,
	OUTBOX_MIN_BACKOFF_MS,
	OUTBOX_STUCK_ATTEMPTS,
	drainSqlOutbox,
	outboxBackoffMs,
} from "../src/Sqlite/Outbox.ts"
import type { SqlOutboxDrainResult, DeliverySample } from "../src/Sqlite/Outbox.ts"
import {
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../src/Sqlite/SqlStorage.ts"
import type { DoSql } from "../src/Sqlite/SqlStorage.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

interface TestOutboxRow {
	readonly id: string
	readonly queuedAt: number
	readonly dueAt: number
	readonly attempts: number
}

const createOutboxTable = (sql: DoSql): void => {
	sql.exec(
		"CREATE TABLE test_outbox (id TEXT PRIMARY KEY, queued_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, last_error TEXT, claim_id TEXT)",
	)
}

const enqueueRow = (sql: DoSql, id: string, queuedAt: number, nextAttemptAt = queuedAt): void => {
	sql.exec(
		"INSERT INTO test_outbox (id, queued_at, attempts, next_attempt_at, last_error) VALUES (?, ?, 0, ?, NULL)",
		id,
		queuedAt,
		nextAttemptAt,
	)
}

const readRowState = (sql: DoSql, id: string) => {
	const row = sqlOne(
		sql,
		"SELECT attempts, next_attempt_at, last_error FROM test_outbox WHERE id = ?",
		id,
	)
	if (row === undefined) {
		return null
	}
	return {
		attempts: rowNumber(row, "attempts"),
		nextAttemptAt: rowNumber(row, "next_attempt_at"),
		lastError: rowNullableString(row, "last_error"),
	}
}

const drainTestOutbox = (
	sql: DoSql,
	options: {
		readonly nowMs: number
		readonly batchSize?: number
		readonly concurrency?: number
		readonly claimWindowMs?: number
		readonly stuckAttempts?: number
		readonly deliver: (item: TestOutboxRow) => Promise<void>
		readonly observe?: (item: TestOutboxRow, sample: DeliverySample) => void
		readonly onStuck?: (item: TestOutboxRow, error: unknown, attempts: number) => void
	},
): Promise<SqlOutboxDrainResult> =>
	drainSqlOutbox<TestOutboxRow>({
		sql,
		nowMs: options.nowMs,
		batchSize: options.batchSize ?? 100,
		...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
		...(options.claimWindowMs === undefined ? {} : { claimWindowMs: options.claimWindowMs }),
		...(options.stuckAttempts === undefined ? {} : { stuckAttempts: options.stuckAttempts }),
		selectDue: (dueBeforeMs, limit) =>
			sqlAll(
				sql,
				"SELECT id, queued_at, attempts, next_attempt_at FROM test_outbox WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC, id ASC LIMIT ?",
				dueBeforeMs,
				limit,
			).map((row) => ({
				id: rowString(row, "id"),
				queuedAt: rowNumber(row, "queued_at"),
				dueAt: rowNumber(row, "next_attempt_at"),
				attempts: rowNumber(row, "attempts"),
			})),
		claimRow: (item, claimUntilMs, claimId) => {
			sql.exec(
				"UPDATE test_outbox SET next_attempt_at = ?, claim_id = ? WHERE id = ?",
				claimUntilMs,
				claimId,
				item.id,
			)
		},
		deliver: options.deliver,
		deleteRow: (item, claimId) =>
			sqlOne(
				sql,
				"DELETE FROM test_outbox WHERE id = ? AND claim_id = ? RETURNING 1",
				item.id,
				claimId,
			) !== undefined,
		recordFailure: (item, failure, claimId) =>
			sqlOne(
				sql,
				"UPDATE test_outbox SET attempts = ?, next_attempt_at = ?, last_error = ?, claim_id = NULL WHERE id = ? AND claim_id = ? RETURNING 1",
				failure.attempts,
				failure.nextAttemptAt,
				failure.lastError,
				item.id,
				claimId,
			) !== undefined,
		countRemaining: () => {
			const row = sqlOne(sql, "SELECT COUNT(*) AS count FROM test_outbox")
			return row === undefined ? 0 : rowNumber(row, "count")
		},
		...(options.observe === undefined ? {} : { observe: options.observe }),
		...(options.onStuck === undefined ? {} : { onStuck: options.onStuck }),
	})

describe("drainSqlOutbox", () => {
	it("retains the same work and retry budget while an older peer lacks a method", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			createOutboxTable(sql)
			enqueueRow(sql, "usage_1", 1000)
			const delivered: Array<string> = []
			const drain = (nowMs: number, message?: string) =>
				drainTestOutbox(sql, {
					nowMs,
					stuckAttempts: 1,
					deliver: async (item) => {
						delivered.push(item.id)
						if (message) {
							await Effect.runPromise(orDieObjectUpdating(Effect.die(new TypeError(message))))
						}
					},
				})
			const waiting = await drain(
				1000,
				'The RPC receiver does not implement the method "recordUsageSettlement".',
			)
			expect(waiting).toMatchObject({ stuck: 0, remaining: 1 })
			expect(readRowState(sql, "usage_1")).toMatchObject({ attempts: 0, nextAttemptAt: 2000 })
			expect(await drain(2000, "storage unavailable")).toMatchObject({ stuck: 1, remaining: 1 })
			expect(readRowState(sql, "usage_1")).toMatchObject({ attempts: 1, nextAttemptAt: 3000 })
			expect(await drain(3000)).toMatchObject({ flushed: 1, remaining: 0 })
			expect(delivered).toEqual(["usage_1", "usage_1", "usage_1"])
		} finally {
			close()
		}
	})

	it("delivers in parallel up to bounded concurrency and deletes rows on ack", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			createOutboxTable(sql)
			for (let i = 0; i < 15; i += 1) {
				enqueueRow(sql, `item_${i}`, 1000 + i * 10, 1000)
			}

			let inFlight = 0
			let peakConcurrency = 0
			const delivered: Array<string> = []

			const result = await drainTestOutbox(sql, {
				nowMs: 2500,
				deliver: async (item) => {
					inFlight += 1
					peakConcurrency = Math.max(peakConcurrency, inFlight)
					await Promise.resolve()
					await Promise.resolve()
					delivered.push(item.id)
					inFlight -= 1
				},
			})

			expect(result).toEqual({
				attempted: 15,
				flushed: 15,
				failed: 0,
				stuck: 0,
				remaining: 0,
				maxLagMs: 1500,
			})
			expect(peakConcurrency).toBeGreaterThan(1)
			expect(peakConcurrency).toBeLessThanOrEqual(6)
			expect(delivered).toHaveLength(15)
			expect(sqlAll(sql, "SELECT id FROM test_outbox")).toEqual([])
		} finally {
			close()
		}
	})

	it("recovers crashed mid-delivery rows after the 60s claim window expires", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			createOutboxTable(sql)
			enqueueRow(sql, "crash_item", 10_000, 10_000)

			let enteredDeliver: (() => void) | undefined
			const deliverStarted = new Promise<void>((resolve) => {
				enteredDeliver = resolve
			})

			// Simulate a worker crash: claim commits, delivery starts and never settles.
			void drainTestOutbox(sql, {
				nowMs: 10_000,
				deliver: () => {
					enteredDeliver?.()
					return new Promise<void>(() => {
						// Intentionally unsettled to simulate an isolate crash mid-delivery.
					})
				},
			})
			await deliverStarted

			// Row lease was atomically pushed forward by OUTBOX_CLAIM_WINDOW_MS (60s).
			expect(readRowState(sql, "crash_item")).toEqual({
				attempts: 0,
				nextAttemptAt: 10_000 + OUTBOX_CLAIM_WINDOW_MS,
				lastError: null,
			})

			// Before the 60s lease expires, an overlapping drain does not double-claim the row.
			const midWindow = await drainTestOutbox(sql, {
				nowMs: 10_000 + OUTBOX_CLAIM_WINDOW_MS - 1,
				deliver: () => Promise.resolve(),
			})
			expect(midWindow).toEqual({
				attempted: 0,
				flushed: 0,
				failed: 0,
				stuck: 0,
				remaining: 1,
				maxLagMs: 0,
			})

			// Once 60s elapse, the crashed item is re-claimed and delivered cleanly.
			const recoveredIds: Array<string> = []
			const recovered = await drainTestOutbox(sql, {
				nowMs: 10_000 + OUTBOX_CLAIM_WINDOW_MS,
				deliver: (item) => {
					recoveredIds.push(item.id)
					return Promise.resolve()
				},
			})
			expect(recovered).toEqual({
				attempted: 1,
				flushed: 1,
				failed: 0,
				stuck: 0,
				remaining: 0,
				maxLagMs: OUTBOX_CLAIM_WINDOW_MS,
			})
			expect(recoveredIds).toEqual(["crash_item"])
			expect(readRowState(sql, "crash_item")).toBeNull()
		} finally {
			close()
		}
	})

	it("applies exponential backoff from 1s capped at 1h and truncates stored error text", async () => {
		expect(outboxBackoffMs(1)).toBe(OUTBOX_MIN_BACKOFF_MS)
		expect(outboxBackoffMs(2)).toBe(2000)
		expect(outboxBackoffMs(3)).toBe(4000)
		expect(outboxBackoffMs(12)).toBe(2_048_000)
		expect(outboxBackoffMs(13)).toBe(OUTBOX_MAX_BACKOFF_MS)
		expect(outboxBackoffMs(30)).toBe(OUTBOX_MAX_BACKOFF_MS)
		expect(OUTBOX_MIN_BACKOFF_MS).toBe(1000)
		expect(OUTBOX_MAX_BACKOFF_MS).toBe(3_600_000)

		const { sql, close } = makeTestDoSql()
		try {
			createOutboxTable(sql)
			enqueueRow(sql, "backoff_item", 5000, 5000)

			let nowMs = 5000
			const observedDelays: Array<number> = []
			const longError = "E".repeat(800)

			for (let attempt = 1; attempt <= 14; attempt += 1) {
				const res = await drainTestOutbox(sql, {
					nowMs,
					deliver: () => Promise.reject(new Error(longError)),
				})
				expect(res.attempted).toBe(1)
				expect(res.failed).toBe(1)
				const state = readRowState(sql, "backoff_item")
				expect(state).not.toBeNull()
				expect(state?.attempts).toBe(attempt)
				expect(state?.lastError).toHaveLength(512)
				observedDelays.push((state?.nextAttemptAt ?? 0) - nowMs)
				nowMs = state?.nextAttemptAt ?? nowMs
			}

			expect(observedDelays[0]).toBe(1000)
			expect(observedDelays[1]).toBe(2000)
			expect(observedDelays[2]).toBe(4000)
			expect(observedDelays[11]).toBe(2_048_000)
			expect(observedDelays[12]).toBe(3_600_000)
			expect(observedDelays[13]).toBe(3_600_000)
		} finally {
			close()
		}
	})

	it("invokes onStuck at attempt 12 without dropping the row", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			createOutboxTable(sql)
			enqueueRow(sql, "stuck_item", 10_000, 10_000)

			const stuckCalls: Array<{
				readonly id: string
				readonly attempts: number
				readonly message: string
			}> = []
			let nowMs = 10_000

			for (let attempt = 1; attempt <= OUTBOX_STUCK_ATTEMPTS; attempt += 1) {
				const result = await drainTestOutbox(sql, {
					nowMs,
					deliver: () => Promise.reject(new Error(`boom-${attempt}`)),
					onStuck: (item, error, attempts) => {
						stuckCalls.push({
							id: item.id,
							attempts,
							message: error instanceof Error ? error.message : String(error),
						})
					},
				})
				expect(result.failed).toBe(1)
				expect(result.remaining).toBe(1)
				if (attempt < OUTBOX_STUCK_ATTEMPTS) {
					expect(result.stuck).toBe(0)
					expect(stuckCalls).toEqual([])
				} else {
					expect(result.stuck).toBe(1)
					expect(stuckCalls).toEqual([{ id: "stuck_item", attempts: 12, message: "boom-12" }])
				}
				nowMs = readRowState(sql, "stuck_item")?.nextAttemptAt ?? nowMs
			}

			// Row remains durable and flushes once the downstream recovers.
			const recovered = await drainTestOutbox(sql, {
				nowMs,
				deliver: () => Promise.resolve(),
			})
			expect(recovered.flushed).toBe(1)
			expect(recovered.remaining).toBe(0)
		} finally {
			close()
		}
	})
})

it("does not count or alert a stuck attempt after ownership changes", async () => {
	const { sql, close } = makeTestDoSql()
	try {
		createOutboxTable(sql)
		enqueueRow(sql, "delivery", 0)
		const first = Promise.withResolvers<void>()
		const second = Promise.withResolvers<void>()
		let alerts = 0
		const stale = drainTestOutbox(sql, {
			nowMs: 0,
			stuckAttempts: 1,
			deliver: () => first.promise,
			onStuck: () => {
				alerts += 1
			},
		})
		const active = drainTestOutbox(sql, {
			nowMs: OUTBOX_CLAIM_WINDOW_MS,
			deliver: () => second.promise,
		})
		first.reject(new Error("late"))
		expect(await stale).toMatchObject({ attempted: 1, failed: 0, stuck: 0 })
		expect(alerts).toBe(0)
		second.resolve()
		expect(await active).toMatchObject({ attempted: 1, flushed: 1 })
	} finally {
		close()
	}
})

it("distinguishes acknowledgement failure from remote rejection and keeps the original due time", async () => {
	const { sql, close } = makeTestDoSql()
	try {
		createOutboxTable(sql)
		enqueueRow(sql, "one", 10, 1000)
		sql.exec(
			"CREATE TRIGGER stop_ack BEFORE DELETE ON test_outbox BEGIN SELECT RAISE(ABORT,'lost ack'); END",
		)
		const samples: Array<DeliverySample> = []
		const report = await drainTestOutbox(sql, {
			nowMs: 1025,
			deliver: () => Promise.resolve(),
			observe: (_, sample) => samples.push(sample),
		})
		expect(report).toMatchObject({ failed: 1, flushed: 0, remaining: 1 })
		expect(samples).toEqual([
			{ state: "delayed", failure: "acknowledgement", ageMs: 1015, overdueMs: 25 },
		])
	} finally {
		close()
	}
})
