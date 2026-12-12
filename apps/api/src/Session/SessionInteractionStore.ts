import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"

export type SessionInteractionKind = "approve" | "ask_user" | "request_secret" | "request_handoff"
export type SessionInteractionStatus = "pending" | "resolved" | "expired" | "cancelled"

export interface SessionInteractionRecord {
	readonly id: string
	readonly session_id: string
	readonly kind: SessionInteractionKind
	readonly status: SessionInteractionStatus
	readonly title: string
	readonly prompt: string | null
	readonly tool_name: string | null
	readonly tool_use_id: string | null
	readonly questions_json: string
	readonly payload_json: string
	readonly resolution_json: string | null
	readonly actor_json: string | null
	readonly resolved_by_json: string | null
	readonly expires_at_ms: number | null
	readonly created_at_ms: number
	readonly resolved_at_ms: number | null
}

export interface CreateSessionInteractionInput {
	readonly id: string
	readonly session_id: string
	readonly kind: SessionInteractionKind
	readonly title: string
	readonly prompt?: string | null
	readonly tool_name?: string | null
	readonly tool_use_id?: string | null
	readonly questions_json?: string
	readonly payload_json?: string
	readonly actor_json?: string | null
	readonly expires_at_ms?: number | null
}

export interface ResolveSessionInteractionInput {
	readonly id: string
	readonly status: "resolved" | "cancelled"
	readonly resolution_json?: string | null
	readonly resolved_by_json?: string | null
}

export interface ResolveSessionInteractionResult {
	readonly resolved: boolean
	readonly record: SessionInteractionRecord | null
}

const decodeKind = (value: string): SessionInteractionKind =>
	value === "approve" ||
	value === "ask_user" ||
	value === "request_secret" ||
	value === "request_handoff"
		? value
		: "ask_user"

const decodeStatus = (value: string): SessionInteractionStatus =>
	value === "pending" || value === "resolved" || value === "expired" || value === "cancelled"
		? value
		: "pending"

const decodeInteraction = (row: SqlRow): SessionInteractionRecord => ({
	id: rowString(row, "id"),
	session_id: rowString(row, "session_id"),
	kind: decodeKind(rowString(row, "kind")),
	status: decodeStatus(rowString(row, "status")),
	title: rowString(row, "title"),
	prompt: rowNullableString(row, "prompt"),
	tool_name: rowNullableString(row, "tool_name"),
	tool_use_id: rowNullableString(row, "tool_use_id"),
	questions_json: rowString(row, "questions_json"),
	payload_json: rowString(row, "payload_json"),
	resolution_json: rowNullableString(row, "resolution_json"),
	actor_json: rowNullableString(row, "actor_json"),
	resolved_by_json: rowNullableString(row, "resolved_by_json"),
	expires_at_ms: rowNullableNumber(row, "expires_at_ms"),
	created_at_ms: rowNumber(row, "created_at_ms"),
	resolved_at_ms: rowNullableNumber(row, "resolved_at_ms"),
})

const SELECT_COLUMNS =
	"id, session_id, kind, status, title, prompt, tool_name, tool_use_id, questions_json, payload_json, resolution_json, actor_json, resolved_by_json, expires_at_ms, created_at_ms, resolved_at_ms"

export const makeSessionInteractionStore = (sql: DoSql, now: () => number) => {
	const expireOverdueInteractions = (nowMs: number = now()): number => {
		const overdue = sqlAll(
			sql,
			"SELECT id FROM session_interactions WHERE status = 'pending' AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?",
			nowMs,
		)
		if (overdue.length === 0) {
			return 0
		}
		sql.exec(
			"UPDATE session_interactions SET status = 'expired', resolved_at_ms = ? WHERE status = 'pending' AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?",
			nowMs,
			nowMs,
		)
		return overdue.length
	}

	const getInteraction = (id: string): SessionInteractionRecord | null => {
		expireOverdueInteractions()
		const row = sqlOne(sql, `SELECT ${SELECT_COLUMNS} FROM session_interactions WHERE id = ?`, id)
		return row === undefined ? null : decodeInteraction(row)
	}

	const createInteraction = (input: CreateSessionInteractionInput): SessionInteractionRecord => {
		const ts = now()
		sql.exec(
			`INSERT INTO session_interactions (${SELECT_COLUMNS}) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`,
			input.id,
			input.session_id,
			input.kind,
			input.title,
			input.prompt ?? null,
			input.tool_name ?? null,
			input.tool_use_id ?? null,
			input.questions_json ?? "[]",
			input.payload_json ?? "{}",
			input.actor_json ?? null,
			input.expires_at_ms ?? null,
			ts,
		)
		return {
			id: input.id,
			session_id: input.session_id,
			kind: input.kind,
			status: "pending",
			title: input.title,
			prompt: input.prompt ?? null,
			tool_name: input.tool_name ?? null,
			tool_use_id: input.tool_use_id ?? null,
			questions_json: input.questions_json ?? "[]",
			payload_json: input.payload_json ?? "{}",
			resolution_json: null,
			actor_json: input.actor_json ?? null,
			resolved_by_json: null,
			expires_at_ms: input.expires_at_ms ?? null,
			created_at_ms: ts,
			resolved_at_ms: null,
		}
	}

	const listInteractions = (options?: {
		readonly status?: SessionInteractionStatus
		readonly limit?: number
	}): ReadonlyArray<SessionInteractionRecord> => {
		expireOverdueInteractions()
		const limit = Math.max(1, Math.min(options?.limit ?? 100, 100))
		const rows =
			options?.status === undefined
				? sqlAll(
						sql,
						`SELECT ${SELECT_COLUMNS} FROM session_interactions ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
						limit,
					)
				: sqlAll(
						sql,
						`SELECT ${SELECT_COLUMNS} FROM session_interactions WHERE status = ? ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
						options.status,
						limit,
					)
		return rows.map(decodeInteraction)
	}

	// Atomic first-writer-wins transition from pending -> resolved | cancelled.
	const resolveInteraction = (
		input: ResolveSessionInteractionInput,
	): ResolveSessionInteractionResult => {
		const ts = now()
		expireOverdueInteractions(ts)
		let won = false
		sql.transaction(() => {
			const existing = sqlOne(sql, "SELECT status FROM session_interactions WHERE id = ?", input.id)
			if (existing === undefined || rowString(existing, "status") !== "pending") {
				return
			}
			sql.exec(
				"UPDATE session_interactions SET status = ?, resolution_json = ?, resolved_by_json = ?, resolved_at_ms = ? WHERE id = ? AND status = 'pending'",
				input.status,
				input.resolution_json ?? "{}",
				input.resolved_by_json ?? null,
				ts,
				input.id,
			)
			won = true
		})
		const record = getInteraction(input.id)
		return { resolved: won, record }
	}

	const countPendingInteractions = (): number => {
		expireOverdueInteractions()
		const row = sqlOne(
			sql,
			"SELECT COUNT(*) AS count FROM session_interactions WHERE status = 'pending'",
		)
		return row === undefined ? 0 : rowNumber(row, "count")
	}

	const eraseInteractions = (): void => {
		sql.exec("DELETE FROM session_interactions")
	}

	return {
		createInteraction,
		getInteraction,
		listInteractions,
		resolveInteraction,
		expireOverdueInteractions,
		countPendingInteractions,
		eraseInteractions,
	}
}
