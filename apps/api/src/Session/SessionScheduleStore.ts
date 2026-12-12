import {
	rowNumber,
	rowNullableNumber,
	rowNullableString,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"

export type SessionScheduleMode = "continue" | "alongside" | "fresh"
export type SessionScheduleStatus = "active" | "paused" | "completed"

export interface SessionScheduleRecord {
	readonly id: string
	readonly session_id: string
	readonly name: string
	readonly schedule_json: string
	readonly prompt: string
	readonly mode: SessionScheduleMode
	readonly watch_command: string | null
	readonly background_model: string | null
	readonly quiet_hours_json: string | null
	readonly end_at_ms: number | null
	readonly status: SessionScheduleStatus
	readonly last_watch_hash: string | null
	readonly last_run_at_ms: number | null
	readonly next_run_at_ms: number | null
	readonly run_count: number
	readonly created_at_ms: number
	readonly updated_at_ms: number
}

export interface CreateSessionScheduleInput {
	readonly id: string
	readonly session_id: string
	readonly name: string
	readonly schedule_json: string
	readonly prompt: string
	readonly mode: SessionScheduleMode
	readonly watch_command: string | null
	readonly background_model: string | null
	readonly quiet_hours_json: string | null
	readonly end_at_ms: number | null
	readonly next_run_at_ms: number | null
}

export interface UpdateSessionSchedulePatch {
	readonly name?: string
	readonly schedule_json?: string
	readonly prompt?: string
	readonly mode?: SessionScheduleMode
	readonly watch_command?: string | null
	readonly background_model?: string | null
	readonly quiet_hours_json?: string | null
	readonly end_at_ms?: number | null
	readonly status?: SessionScheduleStatus
	readonly next_run_at_ms?: number | null
}

export interface RecordScheduleTickInput {
	readonly id: string
	readonly fired_at_ms: number | null
	readonly next_run_at_ms: number | null
	readonly watch_hash?: string | null
	readonly incremented: boolean
	readonly completed?: boolean
}

const decodeMode = (raw: string): SessionScheduleMode =>
	raw === "alongside" || raw === "fresh" ? raw : "continue"

const decodeStatus = (raw: string): SessionScheduleStatus =>
	raw === "paused" || raw === "completed" ? raw : "active"

const decodeRow = (row: SqlRow): SessionScheduleRecord => ({
	id: rowString(row, "id"),
	session_id: rowString(row, "session_id"),
	name: rowString(row, "name"),
	schedule_json: rowString(row, "schedule_json"),
	prompt: rowString(row, "prompt"),
	mode: decodeMode(rowString(row, "mode")),
	watch_command: rowNullableString(row, "watch_command"),
	background_model: rowNullableString(row, "background_model"),
	quiet_hours_json: rowNullableString(row, "quiet_hours_json"),
	end_at_ms: rowNullableNumber(row, "end_at_ms"),
	status: decodeStatus(rowString(row, "status")),
	last_watch_hash: rowNullableString(row, "last_watch_hash"),
	last_run_at_ms: rowNullableNumber(row, "last_run_at_ms"),
	next_run_at_ms: rowNullableNumber(row, "next_run_at_ms"),
	run_count: rowNumber(row, "run_count"),
	created_at_ms: rowNumber(row, "created_at_ms"),
	updated_at_ms: rowNumber(row, "updated_at_ms"),
})

export const makeSessionScheduleStore = (sql: DoSql, now: () => number) => {
	const getSchedule = (id: string): SessionScheduleRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM session_schedules WHERE id = ?", id)
		return row === undefined ? null : decodeRow(row)
	}

	const listSchedules = (): ReadonlyArray<SessionScheduleRecord> =>
		sqlAll(sql, "SELECT * FROM session_schedules ORDER BY created_at_ms DESC, id DESC").map(
			decodeRow,
		)

	const createSchedule = (input: CreateSessionScheduleInput): SessionScheduleRecord => {
		const ts = now()
		sql.exec(
			`INSERT INTO session_schedules (
				id, session_id, name, schedule_json, prompt, mode,
				watch_command, background_model, quiet_hours_json, end_at_ms,
				status, last_watch_hash, last_run_at_ms, next_run_at_ms,
				run_count, created_at_ms, updated_at_ms
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?, 0, ?, ?)`,
			input.id,
			input.session_id,
			input.name,
			input.schedule_json,
			input.prompt,
			input.mode,
			input.watch_command,
			input.background_model,
			input.quiet_hours_json,
			input.end_at_ms,
			input.next_run_at_ms,
			ts,
			ts,
		)
		const created = getSchedule(input.id)
		if (created === null) {
			throw new Error(`Failed to persist session schedule ${input.id}`)
		}
		return created
	}

	const updateSchedule = (
		id: string,
		patch: UpdateSessionSchedulePatch,
	): SessionScheduleRecord | null => {
		const existing = getSchedule(id)
		if (existing === null) {
			return null
		}
		const ts = now()
		sql.exec(
			`UPDATE session_schedules SET
				name = ?,
				schedule_json = ?,
				prompt = ?,
				mode = ?,
				watch_command = ?,
				background_model = ?,
				quiet_hours_json = ?,
				end_at_ms = ?,
				status = ?,
				next_run_at_ms = ?,
				updated_at_ms = ?
			WHERE id = ?`,
			patch.name ?? existing.name,
			patch.schedule_json ?? existing.schedule_json,
			patch.prompt ?? existing.prompt,
			patch.mode ?? existing.mode,
			patch.watch_command !== undefined ? patch.watch_command : existing.watch_command,
			patch.background_model !== undefined ? patch.background_model : existing.background_model,
			patch.quiet_hours_json !== undefined ? patch.quiet_hours_json : existing.quiet_hours_json,
			patch.end_at_ms !== undefined ? patch.end_at_ms : existing.end_at_ms,
			patch.status ?? existing.status,
			patch.next_run_at_ms !== undefined ? patch.next_run_at_ms : existing.next_run_at_ms,
			ts,
			id,
		)
		return getSchedule(id)
	}

	const deleteSchedule = (id: string): boolean => {
		const existing = getSchedule(id)
		if (existing === null) {
			return false
		}
		sql.exec("DELETE FROM session_schedules WHERE id = ?", id)
		return true
	}

	const recordScheduleTick = (input: RecordScheduleTickInput): SessionScheduleRecord | null => {
		const existing = getSchedule(input.id)
		if (existing === null) {
			return null
		}
		const ts = now()
		const nextStatus: SessionScheduleStatus = input.completed ? "completed" : existing.status
		sql.exec(
			`UPDATE session_schedules SET
				last_watch_hash = ?,
				last_run_at_ms = ?,
				next_run_at_ms = ?,
				run_count = ?,
				status = ?,
				updated_at_ms = ?
			WHERE id = ?`,
			input.watch_hash !== undefined ? input.watch_hash : existing.last_watch_hash,
			input.fired_at_ms !== null ? input.fired_at_ms : existing.last_run_at_ms,
			input.completed ? null : input.next_run_at_ms,
			input.incremented ? existing.run_count + 1 : existing.run_count,
			nextStatus,
			ts,
			input.id,
		)
		return getSchedule(input.id)
	}

	const eraseSchedules = (): void => {
		sql.exec("DELETE FROM session_schedules")
	}

	return {
		createSchedule,
		getSchedule,
		listSchedules,
		updateSchedule,
		deleteSchedule,
		recordScheduleTick,
		eraseSchedules,
	}
}
