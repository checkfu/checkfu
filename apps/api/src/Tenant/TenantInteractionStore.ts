import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"

export type TenantInteractionKind = "approve" | "ask_user" | "request_secret" | "request_handoff"
export type TenantInteractionStatus = "pending" | "resolved" | "expired" | "cancelled"

export interface TenantInteractionRecord {
	readonly id: string
	readonly workspace_id: string
	readonly session_id: string
	readonly kind: TenantInteractionKind
	readonly status: TenantInteractionStatus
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

export interface UpsertTenantInteractionInput {
	readonly id: string
	readonly workspace_id: string
	readonly session_id: string
	readonly kind: TenantInteractionKind
	readonly status: TenantInteractionStatus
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

const decodeKind = (value: string): TenantInteractionKind =>
	value === "approve" ||
	value === "ask_user" ||
	value === "request_secret" ||
	value === "request_handoff"
		? value
		: "ask_user"

const decodeStatus = (value: string): TenantInteractionStatus =>
	value === "pending" || value === "resolved" || value === "expired" || value === "cancelled"
		? value
		: "pending"

const decodeRow = (row: SqlRow): TenantInteractionRecord => ({
	id: rowString(row, "id"),
	workspace_id: rowString(row, "workspace_id"),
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
	"id, workspace_id, session_id, kind, status, title, prompt, tool_name, tool_use_id, questions_json, payload_json, resolution_json, actor_json, resolved_by_json, expires_at_ms, created_at_ms, resolved_at_ms"

export const makeTenantInteractionStore = (sql: DoSql) => {
	const upsertWorkspaceInteraction = (input: UpsertTenantInteractionInput): void => {
		sql.exec(
			`INSERT INTO workspace_interactions (${SELECT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, resolution_json = excluded.resolution_json, resolved_by_json = excluded.resolved_by_json, resolved_at_ms = excluded.resolved_at_ms`,
			input.id,
			input.workspace_id,
			input.session_id,
			input.kind,
			input.status,
			input.title,
			input.prompt,
			input.tool_name,
			input.tool_use_id,
			input.questions_json,
			input.payload_json,
			input.resolution_json,
			input.actor_json,
			input.resolved_by_json,
			input.expires_at_ms,
			input.created_at_ms,
			input.resolved_at_ms,
		)
	}

	const listWorkspaceInteractions = (options: {
		readonly workspace_id: string
		readonly status?: TenantInteractionStatus
		readonly session_id?: string
		readonly limit?: number
		readonly now_ms?: number
	}): ReadonlyArray<TenantInteractionRecord> => {
		if (options.now_ms !== undefined) {
			sql.exec(
				"UPDATE workspace_interactions SET status = 'expired', resolved_at_ms = ? WHERE workspace_id = ? AND status = 'pending' AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?",
				options.now_ms,
				options.workspace_id,
				options.now_ms,
			)
		}
		const limit = Math.max(1, Math.min(options.limit ?? 100, 100))
		const clauses = ["workspace_id = ?"]
		const params: Array<string | number> = [options.workspace_id]
		if (options.status !== undefined) {
			clauses.push("status = ?")
			params.push(options.status)
		}
		if (options.session_id !== undefined) {
			clauses.push("session_id = ?")
			params.push(options.session_id)
		}
		params.push(limit)
		return sqlAll(
			sql,
			`SELECT ${SELECT_COLUMNS} FROM workspace_interactions WHERE ${clauses.join(" AND ")} ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
			...params,
		).map(decodeRow)
	}

	const listSessionIdsWithPendingInteractions = (
		workspaceId: string,
		nowMs?: number,
	): ReadonlyArray<string> => {
		if (nowMs !== undefined) {
			sql.exec(
				"UPDATE workspace_interactions SET status = 'expired', resolved_at_ms = ? WHERE workspace_id = ? AND status = 'pending' AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?",
				nowMs,
				workspaceId,
				nowMs,
			)
		}
		return sqlAll(
			sql,
			"SELECT DISTINCT session_id FROM workspace_interactions WHERE workspace_id = ? AND status = 'pending'",
			workspaceId,
		).map((row) => rowString(row, "session_id"))
	}

	return {
		upsertWorkspaceInteraction,
		listWorkspaceInteractions,
		listSessionIdsWithPendingInteractions,
	}
}
