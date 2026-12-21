import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"

/** One settled run of a session, as the workspace's run index keeps it. */
export interface TenantRunIndexRow {
	readonly id: string
	readonly workspace_id: string
	readonly session_id: string
	readonly agent_id: string
	readonly agent_version: number
	readonly turn: number
	readonly status: string
	readonly stop_reason: string | null
	readonly error_type: string | null
	readonly actor: string | null
	readonly cost_micro_usd: number
	/** Model requests of the run with no known price, which cost_micro_usd leaves out. */
	readonly unpriced_requests: number
	readonly input_tokens: number
	readonly output_tokens: number
	readonly tool_calls: number
	readonly started_at: number | null
	readonly finished_at: number
	readonly first_token_ms: number | null
	readonly first_tool_ms: number | null
	/** Whether its agent version lists the tool whose successful call ended the run as a handoff tool. */
	readonly handed_off: boolean
}

/** A settled run as a session reports it: the tool that may have handed it off, not yet weighed. */
export type TenantRunIndexRecord = Omit<TenantRunIndexRow, "handed_off" | "unpriced_requests"> & {
	readonly goal_results?: Readonly<Record<string, boolean>>
	readonly handoff_candidate: string | null
	/** Left out by a session on an older build, which counted none. */
	readonly unpriced_requests?: number
}

/** Which runs a list or a grouping reads. Every field narrows it. */
export interface TenantRunIndexFilter {
	readonly workspace_id: string
	readonly session_id?: string
	readonly agent_id?: string
	readonly agent_version?: number
	readonly status?: string
	readonly stop_reason?: string
	readonly error_type?: string
	readonly actor?: string
	readonly handed_off?: boolean
	readonly finished_after_ms?: number
	readonly finished_before_ms?: number
	/** Leaves out the runs of the sessions an eval run started for its cases. */
	readonly without_eval_cases?: boolean
	readonly experiment_id?: string
}

/** What runs are grouped by. */
export type TenantRunIndexGroupBy = "agent" | "version" | "status" | "error_type" | "actor" | "day"

/** The runs that share one key, and how they went. */
export interface TenantRunIndexGroup {
	readonly key: string | null
	readonly runs: number
	readonly completed: number
	readonly failed: number
	readonly cost_micro_usd: number
	readonly unpriced_requests: number
	readonly p50_duration_ms: number | null
	readonly p90_duration_ms: number | null
	readonly p90_first_token_ms: number | null
}

/** Newest first; `after` is the last row of the page before. */
export interface TenantRunIndexPage {
	readonly data: ReadonlyArray<TenantRunIndexRow>
	readonly next: { readonly finished_at: number; readonly id: string } | null
}

/** How long runs stay in the index, from when they finished. */
export const RUN_INDEX_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const MAX_GROUPS = 100
const DAY_MS = 24 * 60 * 60 * 1000

const GROUP_KEY: Record<TenantRunIndexGroupBy, string> = {
	agent: "agent_id",
	version: "agent_id || ':' || agent_version",
	status: "status",
	error_type: "error_type",
	actor: "actor",
	day: `CAST((finished_at / ${DAY_MS}) * ${DAY_MS} AS TEXT)`,
}

const decodeRow = (row: SqlRow): TenantRunIndexRow => ({
	id: rowString(row, "id"),
	workspace_id: rowString(row, "workspace_id"),
	session_id: rowString(row, "session_id"),
	agent_id: rowString(row, "agent_id"),
	agent_version: rowNumber(row, "agent_version"),
	turn: rowNumber(row, "turn"),
	status: rowString(row, "status"),
	stop_reason: rowNullableString(row, "stop_reason"),
	error_type: rowNullableString(row, "error_type"),
	actor: rowNullableString(row, "actor"),
	cost_micro_usd: rowNumber(row, "cost_micro_usd"),
	unpriced_requests: rowNumber(row, "unpriced_requests"),
	input_tokens: rowNumber(row, "input_tokens"),
	output_tokens: rowNumber(row, "output_tokens"),
	tool_calls: rowNumber(row, "tool_calls"),
	started_at: rowNullableNumber(row, "started_at"),
	finished_at: rowNumber(row, "finished_at"),
	first_token_ms: rowNullableNumber(row, "first_token_ms"),
	first_tool_ms: rowNullableNumber(row, "first_tool_ms"),
	handed_off: rowNumber(row, "handed_off") === 1,
})

const whereOf = (filter: TenantRunIndexFilter) => {
	// Older builds recorded a turn-0 row for a session ended before its first turn; it is no run.
	const clauses = ["workspace_id = ?", "turn >= 1"]
	const bindings: Array<string | number> = [filter.workspace_id]
	const equal = (column: string, value: string | number | undefined) => {
		if (value !== undefined) {
			clauses.push(`${column} = ?`)
			bindings.push(value)
		}
	}
	if (filter.experiment_id !== undefined) {
		clauses.push(
			"EXISTS(SELECT 1 FROM experiment_sessions s WHERE s.session_id=runs_index.session_id AND s.version=runs_index.agent_version AND s.experiment_id=?)",
		)
		bindings.push(filter.experiment_id)
	}
	equal("session_id", filter.session_id)
	equal("agent_id", filter.agent_id)
	equal("agent_version", filter.agent_version)
	equal("status", filter.status)
	equal("stop_reason", filter.stop_reason)
	equal("error_type", filter.error_type)
	equal("actor", filter.actor)
	equal("handed_off", filter.handed_off === undefined ? undefined : filter.handed_off ? 1 : 0)
	if (filter.finished_after_ms !== undefined) {
		clauses.push("finished_at >= ?")
		bindings.push(filter.finished_after_ms)
	}
	if (filter.finished_before_ms !== undefined) {
		clauses.push("finished_at < ?")
		bindings.push(filter.finished_before_ms)
	}
	if (filter.without_eval_cases === true) {
		clauses.push(
			"session_id NOT IN (SELECT json_extract(launch.value, '$.session_id') FROM eval_runs, json_each(eval_runs.cases_json) AS launch WHERE eval_runs.workspace_id = runs_index.workspace_id AND json_extract(launch.value, '$.session_id') IS NOT NULL)",
		)
	}
	return { clauses, bindings }
}

/** The workspace's index of settled runs: recorded once a run settles, listed and grouped by filter. */
export const makeTenantRunIndex = (sql: DoSql) => {
	const recordRun = (row: TenantRunIndexRecord): TenantRunIndexRow => {
		const listed =
			row.handoff_candidate !== null &&
			sqlOne(
				sql,
				"SELECT 1 AS listed FROM agent_versions_v2, json_each(agent_versions_v2.handoff_tools) WHERE agent_id = ? AND version = ? AND json_each.value = ?",
				row.agent_id,
				row.agent_version,
				row.handoff_candidate,
			) !== undefined
		const {
			goal_results,
			handoff_candidate: _candidate,
			unpriced_requests: unpriced = 0,
			...recorded
		} = row
		sql.exec(
			`INSERT INTO runs_index (id, workspace_id, session_id, agent_id, agent_version, turn, status, stop_reason, error_type, actor, cost_micro_usd, input_tokens, output_tokens, tool_calls, started_at, finished_at, duration_ms, first_token_ms, first_tool_ms, handed_off, unpriced_requests, goal_results)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET goal_results = CASE WHEN excluded.finished_at > runs_index.finished_at THEN excluded.goal_results ELSE runs_index.goal_results END, status = excluded.status, stop_reason = excluded.stop_reason, error_type = excluded.error_type, cost_micro_usd = excluded.cost_micro_usd, unpriced_requests = excluded.unpriced_requests, input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, tool_calls = excluded.tool_calls, finished_at = excluded.finished_at, duration_ms = excluded.duration_ms, first_token_ms = COALESCE(excluded.first_token_ms, runs_index.first_token_ms), first_tool_ms = COALESCE(excluded.first_tool_ms, runs_index.first_tool_ms), handed_off = excluded.handed_off
			WHERE excluded.finished_at >= runs_index.finished_at`,
			row.id,
			row.workspace_id,
			row.session_id,
			row.agent_id,
			row.agent_version,
			row.turn,
			row.status,
			row.stop_reason,
			row.error_type,
			row.actor,
			row.cost_micro_usd,
			row.input_tokens,
			row.output_tokens,
			row.tool_calls,
			row.started_at,
			row.finished_at,
			row.started_at === null ? null : Math.max(0, row.finished_at - row.started_at),
			row.first_token_ms,
			row.first_tool_ms,
			listed ? 1 : 0,
			unpriced,
			JSON.stringify(goal_results ?? {}),
		)
		return { ...recorded, handed_off: listed, unpriced_requests: unpriced }
	}

	const listRuns = (
		filter: TenantRunIndexFilter,
		after: { readonly finished_at: number; readonly id: string } | null,
		limit: number,
	): TenantRunIndexPage => {
		const { clauses, bindings } = whereOf(filter)
		if (after !== null) {
			clauses.push("(finished_at < ? OR (finished_at = ? AND id < ?))")
			bindings.push(after.finished_at, after.finished_at, after.id)
		}
		const rows = sqlAll(
			sql,
			`SELECT * FROM runs_index WHERE ${clauses.join(" AND ")} ORDER BY finished_at DESC, id DESC LIMIT ?`,
			...bindings,
			limit + 1,
		).map(decodeRow)
		const data = rows.slice(0, limit)
		const last = data.at(-1)
		return {
			data,
			next:
				rows.length > limit && last !== undefined
					? { finished_at: last.finished_at, id: last.id }
					: null,
		}
	}

	const percentile = (
		column: "duration_ms" | "first_token_ms",
		where: {
			readonly clauses: ReadonlyArray<string>
			readonly bindings: ReadonlyArray<string | number>
		},
		key: string,
		value: string | null,
		fraction: number,
	): number | null => {
		const keyClause = value === null ? `${key} IS NULL` : `${key} = ?`
		const scope = [...where.clauses, keyClause, `${column} IS NOT NULL`].join(" AND ")
		const scoped = value === null ? [...where.bindings] : [...where.bindings, value]
		const count = sqlOne(sql, `SELECT COUNT(*) AS n FROM runs_index WHERE ${scope}`, ...scoped)
		const n = count === undefined ? 0 : rowNumber(count, "n")
		if (n === 0) {
			return null
		}
		const row = sqlOne(
			sql,
			`SELECT ${column} AS v FROM runs_index WHERE ${scope} ORDER BY ${column} LIMIT 1 OFFSET ?`,
			...scoped,
			Math.min(n - 1, Math.floor(fraction * n)),
		)
		return row === undefined ? null : rowNumber(row, "v")
	}

	const groupRuns = (
		filter: TenantRunIndexFilter,
		groupBy: TenantRunIndexGroupBy,
	): ReadonlyArray<TenantRunIndexGroup> => {
		const where = whereOf(filter)
		const key = GROUP_KEY[groupBy]
		return sqlAll(
			sql,
			`SELECT ${key} AS key, COUNT(*) AS runs, SUM(status = 'completed') AS completed, SUM(status = 'failed') AS failed, COALESCE(SUM(cost_micro_usd), 0) AS cost, COALESCE(SUM(unpriced_requests), 0) AS unpriced FROM runs_index WHERE ${where.clauses.join(" AND ")} GROUP BY ${key} ORDER BY runs DESC, key LIMIT ?`,
			...where.bindings,
			MAX_GROUPS,
		).map((row) => {
			const value = rowNullableString(row, "key")
			return {
				key: value,
				runs: rowNumber(row, "runs"),
				completed: rowNumber(row, "completed"),
				failed: rowNumber(row, "failed"),
				cost_micro_usd: rowNumber(row, "cost"),
				unpriced_requests: rowNumber(row, "unpriced"),
				p50_duration_ms: percentile("duration_ms", where, key, value, 0.5),
				p90_duration_ms: percentile("duration_ms", where, key, value, 0.9),
				p90_first_token_ms: percentile("first_token_ms", where, key, value, 0.9),
			}
		})
	}

	const pruneRuns = (nowMs: number, limit: number): void => {
		sql.exec(
			"DELETE FROM runs_index WHERE id IN (SELECT id FROM runs_index WHERE finished_at < ? LIMIT ?)",
			nowMs - RUN_INDEX_RETENTION_MS,
			limit,
		)
	}

	const deleteWorkspaceRuns = (workspaceId: string): void => {
		sql.exec("DELETE FROM runs_index WHERE workspace_id = ?", workspaceId)
	}

	return {
		recordRunIndex: recordRun,
		listPeople: (workspace: string, after: string | null, limit: number) => {
			const rows = sqlAll(
				sql,
				`SELECT actor, COUNT(*) AS runs, MIN(finished_at) AS first_seen_at, MAX(finished_at) AS last_seen_at
 FROM runs_index WHERE workspace_id=? AND actor > ? GROUP BY actor ORDER BY actor LIMIT ?`,
				workspace,
				after ?? "",
				limit + 1,
			)
			const data = rows.slice(0, limit).map((row) => ({
				actor: rowString(row, "actor"),
				runs: rowNumber(row, "runs"),
				first_seen_at: rowNumber(row, "first_seen_at"),
				last_seen_at: rowNumber(row, "last_seen_at"),
			}))
			return { data, next_page: rows.length > limit ? (data.at(-1)?.actor ?? null) : null }
		},
		listRunIndex: listRuns,
		groupRunIndex: groupRuns,
		pruneRunIndex: pruneRuns,
		deleteWorkspaceRunIndex: deleteWorkspaceRuns,
	}
}
