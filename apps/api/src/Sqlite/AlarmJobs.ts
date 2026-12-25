import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "./SqlStorage.ts"
import type { DoSql, SqlRow } from "./SqlStorage.ts"

/** SQLite DDL statements for the per-DO `alarm_jobs` multiplexer table and indexes. */
export const ALARM_JOBS_STATEMENTS: ReadonlyArray<string> = [
	"CREATE TABLE IF NOT EXISTS alarm_jobs (job_id TEXT PRIMARY KEY, kind TEXT NOT NULL, due_at INTEGER NOT NULL, payload_json TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5, backoff_ms INTEGER NOT NULL DEFAULT 5000, last_error TEXT)",
	"CREATE INDEX IF NOT EXISTS alarm_jobs_due_idx ON alarm_jobs (due_at, job_id)",
	"CREATE INDEX IF NOT EXISTS alarm_jobs_kind_idx ON alarm_jobs (kind)",
]

/** Failure handling policy required for every scheduled alarm job (`retry` for state/money, `best_effort` for cleanup). */
export type AlarmJobPolicy = "retry" | "best_effort"

/** Persisted row returned by `makeAlarmJobs(...).list()` and passed to due job handlers. */
export interface AlarmJobRecord {
	readonly jobId: string
	readonly kind: string
	readonly dueAt: number
	readonly payloadJson: string
	readonly attempts: number
	readonly maxAttempts: number
	readonly policy: AlarmJobPolicy
	readonly backoffMs: number
	readonly lastError: string | null
}

/** Input for scheduling a job in the per-DO alarm multiplexer; `policy` is required with no default. */
export interface ScheduleAlarmJobInput {
	readonly jobId: string
	readonly kind: string
	readonly dueAt: number
	readonly payload?: unknown
	readonly policy: AlarmJobPolicy
	readonly maxAttempts?: number
	readonly backoffMs?: number
}

/** Durable Object platform alarm port used by `makeAlarmJobs`. */
export interface AlarmPlatformPort {
	readonly getAlarm?: () => Promise<number | null> | number | null
	readonly setAlarm: (atMs: number) => Promise<void> | void
	readonly deleteAlarm?: () => Promise<void> | void
	/** Hears about each failed job. `dropped` means that it will not be tried again. */
	readonly onFailure?: (job: AlarmJobRecord, error: unknown, dropped: boolean) => void
}

/** Execution summary returned by `makeAlarmJobs(...).runDue()`. */
export interface AlarmRunReport {
	readonly executed: number
	readonly succeeded: number
	readonly retried: number
	readonly deadLettered: number
	readonly nextDueAt: number | null
}

const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_BACKOFF_MS = 5000
const MAX_BACKOFF_MS = 60 * 60 * 1000
/**
 * How long a job of a kind this release has no handler for waits before it is tried again. Such a
 * job was scheduled by a newer release that has not reached this object yet, so it is kept and
 * spends none of its attempts.
 */
export const UNHANDLED_KIND_RETRY_MS = 60 * 1000
const DEFAULT_DUE_BATCH = 50

const decodeJob = (row: SqlRow): AlarmJobRecord => {
	const maxAttempts = rowNumber(row, "max_attempts")
	return {
		jobId: rowString(row, "job_id"),
		kind: rowString(row, "kind"),
		dueAt: rowNumber(row, "due_at"),
		payloadJson: rowString(row, "payload_json"),
		attempts: rowNumber(row, "attempts"),
		maxAttempts,
		policy: maxAttempts <= 0 ? "retry" : "best_effort",
		backoffMs: rowNumber(row, "backoff_ms"),
		lastError: rowNullableString(row, "last_error"),
	}
}

/** Persist a job inside a local transaction. Sync the platform alarm immediately after commit. */
export const saveAlarmJob = (sql: DoSql, input: ScheduleAlarmJobInput) => {
	const payloadJson = JSON.stringify(input.payload ?? null)
	const policy = input.policy
	const maxAttempts =
		policy === "retry" ? 0 : Math.max(1, input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
	const backoffMs = Math.max(100, input.backoffMs ?? DEFAULT_BACKOFF_MS)
	sql.exec(
		"INSERT INTO alarm_jobs (rowid, job_id, kind, due_at, payload_json, attempts, max_attempts, backoff_ms, last_error) VALUES (random(), ?, ?, ?, ?, 0, ?, ?, NULL) ON CONFLICT(job_id) DO UPDATE SET rowid = excluded.rowid, kind = excluded.kind, due_at = excluded.due_at, payload_json = excluded.payload_json, attempts = 0, max_attempts = excluded.max_attempts, backoff_ms = excluded.backoff_ms, last_error = NULL",
		input.jobId,
		input.kind,
		Math.floor(input.dueAt),
		payloadJson,
		maxAttempts,
		backoffMs,
	)
}

/** Multiplex multiple scheduled jobs through a single SQLite-backed Durable Object alarm. */
export const makeAlarmJobs = (sql: DoSql, platform: AlarmPlatformPort) => {
	const nextDueAt = (): number | null => {
		const row = sqlOne(sql, "SELECT MIN(due_at) AS next_due FROM alarm_jobs")
		return row === undefined ? null : rowNullableNumber(row, "next_due")
	}

	const syncPlatformAlarm = async (options?: {
		readonly minAlarmAtMs?: number
		readonly advancePastNext?: boolean
	}): Promise<number | null> => {
		const next = nextDueAt()
		if (next === null) {
			if (platform.deleteAlarm !== undefined) {
				await platform.deleteAlarm()
			}
			return null
		}
		// Continuation alarms armed from inside alarm() must be strictly newer than the firing
		// timestamp so workerd does not delete the alarm when the current invocation completes.
		const bumped = options?.advancePastNext === true ? next + 1 : next
		const target =
			options?.minAlarmAtMs === undefined
				? bumped
				: Math.max(bumped, Math.floor(options.minAlarmAtMs))
		await platform.setAlarm(target)
		return target
	}

	const schedule = async (input: ScheduleAlarmJobInput): Promise<number | null> => {
		saveAlarmJob(sql, input)
		return syncPlatformAlarm()
	}

	// Both the job and the platform wake can be lost independently during a restart.
	const resume = async (nowMs: number, missing?: ScheduleAlarmJobInput) => {
		if (
			missing !== undefined &&
			sqlOne(sql, "SELECT job_id FROM alarm_jobs WHERE job_id = ?", missing.jobId) === undefined
		) {
			saveAlarmJob(sql, missing)
		}
		const armed = await platform.getAlarm?.()
		// Read after the wait, so that a job scheduled meanwhile keeps its earlier alarm.
		const next = nextDueAt()
		if (next === null) {
			return
		}
		if (armed !== null && armed !== undefined && armed >= nowMs && armed <= next) {
			return
		}
		await platform.setAlarm(Math.max(next, Math.floor(nowMs)))
	}

	const cancel = async (jobId: string): Promise<boolean> => {
		const existed =
			sqlOne(sql, "DELETE FROM alarm_jobs WHERE job_id = ? RETURNING job_id", jobId) !== undefined
		if (existed) {
			await syncPlatformAlarm()
		}
		return existed
	}

	const cancelByKind = async (kind: string): Promise<void> => {
		sql.exec("DELETE FROM alarm_jobs WHERE kind = ?", kind)
		await syncPlatformAlarm()
	}

	const list = (limit = 100): ReadonlyArray<AlarmJobRecord> =>
		sqlAll(sql, "SELECT * FROM alarm_jobs ORDER BY due_at ASC, job_id ASC LIMIT ?", limit).map(
			decodeJob,
		)

	const runDue = async (
		nowMs: number,
		handlers: Readonly<Record<string, (job: AlarmJobRecord) => Promise<void> | void>>,
		options?: {
			readonly batchSize?: number
		},
	): Promise<AlarmRunReport> => {
		const batchSize = options?.batchSize ?? DEFAULT_DUE_BATCH
		// Each schedule assigns a random rowid, including after cancellation. Keep all 64 bits
		// across the JS boundary, even when the platform returns integers as doubles.
		const due = sqlAll(
			sql,
			"SELECT CAST(rowid AS TEXT) AS generation FROM alarm_jobs WHERE due_at <= ? ORDER BY due_at ASC, job_id ASC LIMIT ?",
			Math.floor(nowMs),
			batchSize,
		)

		let executed = 0
		let succeeded = 0
		let retried = 0
		let deadLettered = 0

		for (const entry of due) {
			const generation = rowString(entry, "generation")
			const row = sqlOne(sql, "SELECT * FROM alarm_jobs WHERE rowid = ?", generation)
			if (row === undefined) {
				continue
			}
			const job = decodeJob(row)
			executed += 1
			const handler = handlers[job.kind]
			if (handler === undefined) {
				const message = `No alarm handler for job kind "${job.kind}": a newer release scheduled it.`
				sql.exec(
					"UPDATE alarm_jobs SET due_at = ?, last_error = ? WHERE rowid = ?",
					Math.floor(nowMs + UNHANDLED_KIND_RETRY_MS),
					message,
					generation,
				)
				retried += 1
				platform.onFailure?.(job, new Error(message), false)
				continue
			}
			try {
				await handler(job)
				sql.exec("DELETE FROM alarm_jobs WHERE rowid = ?", generation)
				succeeded += 1
			} catch (error) {
				if (sqlOne(sql, "SELECT 1 FROM alarm_jobs WHERE rowid = ?", generation) === undefined) {
					continue
				}
				const nextAttempt = job.attempts + 1
				const message = error instanceof Error ? error.message : String(error)
				if (job.policy === "best_effort" && nextAttempt >= job.maxAttempts) {
					sql.exec("DELETE FROM alarm_jobs WHERE rowid = ?", generation)
					deadLettered += 1
					platform.onFailure?.(job, error, true)
				} else {
					const delay = Math.min(MAX_BACKOFF_MS, job.backoffMs * 2 ** Math.min(20, nextAttempt - 1))
					sql.exec(
						"UPDATE alarm_jobs SET attempts = ?, due_at = ?, last_error = ? WHERE rowid = ?",
						nextAttempt,
						Math.floor(nowMs + delay),
						message.slice(0, 1024),
						generation,
					)
					retried += 1
					platform.onFailure?.(job, error, false)
				}
			}
		}

		const next = await syncPlatformAlarm({
			minAlarmAtMs: Math.floor(nowMs) + 1,
			advancePastNext: due.length === 0,
		})
		return {
			executed,
			succeeded,
			retried,
			deadLettered,
			nextDueAt: next,
		}
	}

	return {
		syncPlatformAlarm,
		schedule,
		resume,
		cancel,
		cancelByKind,
		list,
		nextDueAt,
		runDue,
	}
}
