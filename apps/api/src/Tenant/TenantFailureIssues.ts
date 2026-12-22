import * as Schema from "effect/Schema"
import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"
import type { TenantRunIndexRow } from "./TenantRunIndex.ts"

/** Where a failure issue stands: being looked at, fixed, or set aside for good. */
export const FailureIssueStatus = Schema.Literals(["open", "resolved", "ignored"])
/** A failure issue's status. */
export type FailureIssueStatus = typeof FailureIssueStatus.Type
const decodeStatus = Schema.decodeUnknownSync(FailureIssueStatus)

/** How many failures of one error type in one agent version, within a day, open an issue. */
export const FAILURE_ISSUE_THRESHOLD = 3
/** How many of an issue's newest failed runs it shows. */
export const FAILURE_ISSUE_EXAMPLES = 5
const DAY_MS = 24 * 60 * 60 * 1000

/** One failed run an issue shows as an example. */
export interface FailureIssueExample {
	readonly run_id: string
	readonly session_id: string
	readonly finished_at: number
}

/** The failures of one error type in one agent version, and what a person decided about them. */
export interface TenantFailureIssue {
	readonly id: string
	readonly workspace_id: string
	readonly agent_id: string
	readonly agent_version: number
	readonly error_type: string
	readonly status: FailureIssueStatus
	readonly resolution_note: string | null
	readonly occurrences: number
	readonly first_seen_at: number
	readonly last_seen_at: number
	readonly status_changed_at: number | null
	readonly created_at: number
	readonly examples: ReadonlyArray<FailureIssueExample>
}

/** Which issues a list reads. Every field narrows it. */
export interface TenantFailureIssueFilter {
	readonly workspace_id: string
	readonly agent_id?: string
	readonly agent_version?: number
	readonly status?: FailureIssueStatus
}

/** Newest failure first; `after` is the last issue of the page before. */
export interface TenantFailureIssuePage {
	readonly data: ReadonlyArray<TenantFailureIssue>
	readonly next: { readonly last_seen_at: number; readonly id: string } | null
}

/** What changing an issue's status found. */
export type FailureIssueUpdate =
	| { readonly type: "updated"; readonly issue: TenantFailureIssue }
	| { readonly type: "not_found" }

/** Issues for a workspace's failed runs, one per agent version and error type, kept from its run index. */
export const makeTenantFailureIssues = (sql: DoSql) => {
	const failedRuns = `FROM runs_index WHERE workspace_id = ? AND agent_id = ? AND agent_version = ? AND error_type = ? AND status = 'failed'`

	const decode = (row: SqlRow): TenantFailureIssue => {
		const key = [
			rowString(row, "workspace_id"),
			rowString(row, "agent_id"),
			rowNumber(row, "agent_version"),
			rowString(row, "error_type"),
		] as const
		const count = sqlOne(sql, `SELECT COUNT(*) AS n ${failedRuns}`, ...key)
		return {
			id: rowString(row, "id"),
			workspace_id: key[0],
			agent_id: key[1],
			agent_version: key[2],
			error_type: key[3],
			status: decodeStatus(rowString(row, "status")),
			resolution_note: rowNullableString(row, "resolution_note"),
			occurrences: count === undefined ? 0 : rowNumber(count, "n"),
			first_seen_at: rowNumber(row, "first_seen_at"),
			last_seen_at: rowNumber(row, "last_seen_at"),
			status_changed_at: rowNullableNumber(row, "status_changed_at"),
			created_at: rowNumber(row, "created_at"),
			examples: sqlAll(
				sql,
				`SELECT id, session_id, finished_at ${failedRuns} ORDER BY finished_at DESC, id DESC LIMIT ?`,
				...key,
				FAILURE_ISSUE_EXAMPLES,
			).map((example) => ({
				run_id: rowString(example, "id"),
				session_id: rowString(example, "session_id"),
				finished_at: rowNumber(example, "finished_at"),
			})),
		}
	}

	// Called after the run index holds the run, so a delivery repeated by the outbox counts it once.
	const noteRun = (run: TenantRunIndexRow, nowMs: number): void => {
		if (run.status !== "failed" || run.error_type === null) {
			return
		}
		const key = [run.workspace_id, run.agent_id, run.agent_version, run.error_type] as const
		const existing = sqlOne(
			sql,
			"SELECT id, status, status_changed_at FROM failure_issues WHERE workspace_id = ? AND agent_id = ? AND agent_version = ? AND error_type = ?",
			...key,
		)
		if (existing === undefined) {
			// Every new qualifying window contains this run, so only its nearest neighbors matter.
			const neighbors = (before: boolean) =>
				sqlAll(
					sql,
					`SELECT finished_at ${failedRuns} AND (finished_at, id) ${before ? "<" : ">"} (?, ?)
ORDER BY ${before ? "finished_at DESC, id DESC" : "finished_at ASC, id ASC"} LIMIT ?`,
					...key,
					run.finished_at,
					run.id,
					FAILURE_ISSUE_THRESHOLD - 1,
				).map((row) => rowNumber(row, "finished_at"))
			const times = [...neighbors(true).reverse(), run.finished_at, ...neighbors(false)]
			const first = times.find((time, index) => {
				const last = times[index + FAILURE_ISSUE_THRESHOLD - 1]
				return last !== undefined && last - time < DAY_MS
			})
			if (first === undefined) {
				return
			}
			const newest = sqlOne(
				sql,
				`SELECT finished_at ${failedRuns} ORDER BY finished_at DESC, id DESC LIMIT 1`,
				...key,
			)
			sql.exec(
				`INSERT INTO failure_issues (id, workspace_id, agent_id, agent_version, error_type, status, resolution_note, first_seen_at, last_seen_at, status_changed_at, created_at)
				VALUES ('iss_' || lower(hex(randomblob(12))), ?, ?, ?, ?, 'open', NULL, ?, ?, NULL, ?)
				ON CONFLICT (workspace_id, agent_id, agent_version, error_type) DO NOTHING`,
				...key,
				first,
				newest === undefined ? run.finished_at : rowNumber(newest, "finished_at"),
				nowMs,
			)
			return
		}
		const reopens =
			rowString(existing, "status") === "resolved" &&
			run.finished_at > (rowNullableNumber(existing, "status_changed_at") ?? 0)
		sql.exec(
			`UPDATE failure_issues SET last_seen_at = MAX(last_seen_at, ?)${reopens ? ", status = 'open', status_changed_at = ?" : ""} WHERE id = ?`,
			run.finished_at,
			...(reopens ? [nowMs] : []),
			rowString(existing, "id"),
		)
	}

	const listIssues = (
		filter: TenantFailureIssueFilter,
		after: { readonly last_seen_at: number; readonly id: string } | null,
		limit: number,
	): TenantFailureIssuePage => {
		const clauses = ["workspace_id = ?"]
		const bindings: Array<string | number> = [filter.workspace_id]
		for (const [column, value] of [
			["agent_id", filter.agent_id],
			["agent_version", filter.agent_version],
			["status", filter.status],
		] as const) {
			if (value !== undefined) {
				clauses.push(`${column} = ?`)
				bindings.push(value)
			}
		}
		if (after !== null) {
			clauses.push("(last_seen_at < ? OR (last_seen_at = ? AND id < ?))")
			bindings.push(after.last_seen_at, after.last_seen_at, after.id)
		}
		const rows = sqlAll(
			sql,
			`SELECT * FROM failure_issues WHERE ${clauses.join(" AND ")} ORDER BY last_seen_at DESC, id DESC LIMIT ?`,
			...bindings,
			limit + 1,
		)
		const data = rows.slice(0, limit).map(decode)
		const last = data.at(-1)
		return {
			data,
			next:
				rows.length > limit && last !== undefined
					? { last_seen_at: last.last_seen_at, id: last.id }
					: null,
		}
	}

	const getIssue = (workspaceId: string, id: string): TenantFailureIssue | null => {
		const row = sqlOne(
			sql,
			"SELECT * FROM failure_issues WHERE workspace_id = ? AND id = ?",
			workspaceId,
			id,
		)
		return row === undefined ? null : decode(row)
	}

	const updateIssue = (
		workspaceId: string,
		id: string,
		change: { readonly status: FailureIssueStatus; readonly note: string | null },
		nowMs: number,
	): FailureIssueUpdate => {
		const current = getIssue(workspaceId, id)
		if (current === null) {
			return { type: "not_found" }
		}
		sql.exec(
			"UPDATE failure_issues SET status = ?, resolution_note = ?, status_changed_at = CASE WHEN status = ? THEN status_changed_at ELSE ? END WHERE id = ?",
			change.status,
			change.note,
			change.status,
			nowMs,
			id,
		)
		const issue = getIssue(workspaceId, id)
		return issue === null ? { type: "not_found" } : { type: "updated", issue }
	}

	const deleteWorkspaceIssues = (workspaceId: string): void => {
		sql.exec("DELETE FROM failure_issues WHERE workspace_id = ?", workspaceId)
	}

	return {
		noteFailedRun: noteRun,
		listFailureIssues: listIssues,
		getFailureIssue: getIssue,
		updateFailureIssue: updateIssue,
		deleteWorkspaceFailureIssues: deleteWorkspaceIssues,
	}
}
