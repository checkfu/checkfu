import { rowNullableNumber, rowNumber, rowString, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"

/** A request can be held here a moment before the subagent's own object records it. */
const UNRECORDED_REQUEST_MS = 60_000

/** Requests that no turn of the parent started are under no run's cap. */
const NO_TURN = 0

/** What the session that started a subagent is told about the subagent's spend. */
export type SubagentSpendReport =
	| {
			readonly type: "settled"
			readonly session_id: string
			readonly request_id: string
			/** Null when it never became known. */
			readonly cost_micro_usd: number | null
	  }
	/** The subagent does not know the request, or never sent it. */
	| { readonly type: "released"; readonly session_id: string; readonly request_id: string }
	/** What the subagent settled without a report. Final once its object runs the code that reports. */
	| {
			readonly type: "unreported"
			readonly session_id: string
			readonly micro_usd: number
			readonly final: boolean
	  }

/** What the parent must read from its subagents before it can say whether a request fits its limits. */
export interface SubagentSpendCheck {
	readonly unread: ReadonlyArray<string>
	/** Requests that hold money and have not been reported. */
	readonly held: ReadonlyArray<{ readonly session_id: string; readonly request_id: string }>
}

/** The one count of what a session's subagents spend, kept by the session whose limits hold them. */
export const makeSubagentSpendStore = (sql: DoSql, now: () => number) => {
	/** Puts a subagent under the turn that last sent it work, and under that turn's cap also once the turn is over. */
	const assign = (sessionId: string, turn: number, runLimit: number | undefined): void => {
		sql.exec(
			"INSERT INTO subagent_sessions (session_id, turn, created_at, spend_turn, run_limit_micro_usd) VALUES (?, ?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET spend_turn = excluded.spend_turn, run_limit_micro_usd = excluded.run_limit_micro_usd",
			sessionId,
			turn,
			Math.floor(now()),
			turn,
			runLimit ?? null,
		)
	}

	const assignment = (sessionId: string) => {
		const row = sqlOne(
			sql,
			"SELECT COALESCE(spend_turn, turn) AS turn, run_limit_micro_usd FROM subagent_sessions WHERE session_id = ?",
			sessionId,
		)
		return row === undefined
			? null
			: {
					turn: rowNumber(row, "turn"),
					runLimit: rowNullableNumber(row, "run_limit_micro_usd") ?? undefined,
				}
	}

	const isCounted = (requestId: string): boolean =>
		sqlOne(
			sql,
			"SELECT 1 FROM subagent_model_requests WHERE request_id = ? AND status <> 'released'",
			requestId,
		) !== undefined

	/** Holds the most a request is expected to cost; undefined when that is not known. */
	const hold = (
		sessionId: string,
		requestId: string,
		turn: number | null,
		maxCostMicroUsd: number | undefined,
	): void => {
		sql.exec(
			"INSERT INTO subagent_model_requests (request_id, session_id, turn, status, micro_usd, started_at) VALUES (?, ?, ?, 'started', ?, ?) ON CONFLICT (request_id) DO UPDATE SET turn = excluded.turn, status = 'started', micro_usd = excluded.micro_usd, started_at = excluded.started_at",
			requestId,
			sessionId,
			turn ?? NO_TURN,
			maxCostMicroUsd ?? null,
			now(),
		)
	}

	const recordSubagentSpend = (report: SubagentSpendReport): void =>
		sql.transaction(() => {
			const assigned = assignment(report.session_id)
			if (assigned === null) {
				return
			}
			switch (report.type) {
				case "settled":
					// Without a price the request keeps the amount it held.
					sql.exec(
						"INSERT INTO subagent_model_requests (request_id, session_id, turn, status, micro_usd, started_at) VALUES (?, ?, ?, 'settled', ?, ?) ON CONFLICT (request_id) DO UPDATE SET status = 'settled', micro_usd = COALESCE(excluded.micro_usd, micro_usd) WHERE status <> 'settled'",
						report.request_id,
						report.session_id,
						assigned.turn,
						report.cost_micro_usd,
						now(),
					)
					return
				case "released":
					sql.exec(
						"UPDATE subagent_model_requests SET status = 'released' WHERE request_id = ? AND status = 'started'",
						report.request_id,
					)
					return
				case "unreported":
					sql.exec(
						"UPDATE subagent_sessions SET unreported_micro_usd = MAX(unreported_micro_usd, ?), unreported_final = ? WHERE session_id = ? AND unreported_final = 0",
						report.micro_usd,
						report.final ? 1 : 0,
						report.session_id,
					)
					return
			}
		})

	/** What all subagents have settled, and what the requests under `turn` have spent, those in flight at their most. */
	const spent = (turn: number) => {
		const row = sqlOne(
			sql,
			"SELECT (SELECT COALESCE(SUM(unreported_micro_usd), 0) FROM subagent_sessions) + COALESCE(SUM(CASE WHEN status = 'settled' THEN micro_usd END), 0) AS settled, COALESCE(SUM(status = 'settled' AND micro_usd IS NULL), 0) AS unpriced, COALESCE(SUM(CASE WHEN turn = ? AND status <> 'released' THEN micro_usd END), 0) AS run FROM subagent_model_requests",
			turn,
		)
		return row === undefined
			? { settledMicroUsd: 0, unpricedRequests: 0, runMicroUsd: 0 }
			: {
					settledMicroUsd: rowNumber(row, "settled"),
					unpricedRequests: rowNumber(row, "unpriced"),
					runMicroUsd: rowNumber(row, "run"),
				}
	}

	const unread = (): SubagentSpendCheck["unread"] =>
		sqlAll(sql, "SELECT session_id FROM subagent_sessions WHERE unreported_final = 0").map((row) =>
			rowString(row, "session_id"),
		)

	const unsettled = (turn: number): SubagentSpendCheck["held"] =>
		sqlAll(
			sql,
			"SELECT session_id, request_id FROM subagent_model_requests WHERE turn = ? AND status = 'started' AND started_at <= ?",
			turn,
			now() - UNRECORDED_REQUEST_MS,
		).map((row) => ({
			session_id: rowString(row, "session_id"),
			request_id: rowString(row, "request_id"),
		}))

	const erase = (): void => {
		sql.exec("DELETE FROM subagent_model_requests")
		sql.exec("DELETE FROM subagent_sessions")
	}

	return {
		assign,
		assignment,
		isCounted,
		hold,
		recordSubagentSpend,
		spent,
		unread,
		unsettled,
		erase,
	}
}
