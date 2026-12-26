import { rowNullableNumber, rowNumber, rowString, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"

/** A request can be held here a moment before the subagent's own object records it. */
const UNRECORDED_REQUEST_MS = 60_000

/** What a subagent session tells the session that started it: one settled request, or all it has settled so far. */
export type SubagentSpendReport =
	| {
			readonly session_id: string
			readonly request_id: string
			readonly cost_micro_usd: number
			readonly priced: boolean
	  }
	| { readonly session_id: string; readonly settled_micro_usd: number }

/** What the parent must read from its subagents before it can say whether a request fits its limits. */
export interface SubagentSpendCheck {
	/** Subagents of v0.0.9, whose spend was never reported here. */
	readonly unread: ReadonlyArray<string>
	/** Requests that hold money and have not been reported. */
	readonly held: ReadonlyArray<{ readonly session_id: string; readonly request_id: string }>
}

/** The one count of what a session's subagents spend, kept by the session whose limits hold them. */
export const makeSubagentSpendStore = (sql: DoSql, now: () => number) => {
	/** Puts a subagent under the turn that last sent it work, and under that turn's cap also once the turn is over. */
	const assign = (sessionId: string, turn: number, runLimit: number | undefined): void => {
		sql.exec(
			"INSERT INTO subagent_sessions (session_id, turn, created_at, spend_turn, run_limit_micro_usd, earlier_micro_usd) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT (session_id) DO UPDATE SET spend_turn = excluded.spend_turn, run_limit_micro_usd = excluded.run_limit_micro_usd",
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

	const isHeld = (requestId: string): boolean =>
		sqlOne(sql, "SELECT 1 FROM subagent_model_requests WHERE request_id = ?", requestId) !==
		undefined

	const hold = (
		sessionId: string,
		requestId: string,
		turn: number,
		maxCostMicroUsd: number | undefined,
	): void => {
		sql.exec(
			"INSERT INTO subagent_model_requests (request_id, session_id, turn, status, micro_usd, priced, started_at) VALUES (?, ?, ?, 'started', ?, 1, ?)",
			requestId,
			sessionId,
			turn,
			maxCostMicroUsd ?? 0,
			now(),
		)
	}

	const recordSubagentSpend = (report: SubagentSpendReport): void =>
		sql.transaction(() => {
			const assigned = assignment(report.session_id)
			if (assigned === null) {
				return
			}
			if ("request_id" in report) {
				sql.exec(
					"INSERT INTO subagent_model_requests (request_id, session_id, turn, status, micro_usd, priced, started_at) VALUES (?, ?, ?, 'settled', ?, ?, ?) ON CONFLICT (request_id) DO UPDATE SET status = 'settled', micro_usd = CASE WHEN excluded.priced THEN excluded.micro_usd ELSE micro_usd END, priced = excluded.priced WHERE status = 'started'",
					report.request_id,
					report.session_id,
					assigned.turn,
					report.priced ? report.cost_micro_usd : 0,
					report.priced ? 1 : 0,
					now(),
				)
				return
			}
			sql.exec(
				"UPDATE subagent_sessions SET earlier_micro_usd = MAX(0, ? - (SELECT COALESCE(SUM(micro_usd), 0) FROM subagent_model_requests r WHERE r.session_id = subagent_sessions.session_id AND r.status = 'settled' AND r.priced)) WHERE session_id = ? AND earlier_micro_usd IS NULL",
				report.settled_micro_usd,
				report.session_id,
			)
		})

	/** What all subagents have settled, and what those under `turn` have spent, with requests in flight or of unknown cost at their most. */
	const spent = (turn: number) => {
		const row = sqlOne(
			sql,
			"SELECT (SELECT COALESCE(SUM(earlier_micro_usd), 0) FROM subagent_sessions) + COALESCE(SUM(CASE WHEN status = 'settled' AND priced THEN micro_usd END), 0) AS settled, COALESCE(SUM(priced = 0), 0) AS unpriced, COALESCE(SUM(CASE WHEN turn = ? THEN micro_usd END), 0) AS run FROM subagent_model_requests",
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
		sqlAll(sql, "SELECT session_id FROM subagent_sessions WHERE earlier_micro_usd IS NULL").map(
			(row) => rowString(row, "session_id"),
		)

	const unreported = (turn: number): SubagentSpendCheck["held"] =>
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
		isHeld,
		hold,
		recordSubagentSpend,
		spent,
		unread,
		unreported,
		erase,
	}
}
