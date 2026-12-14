import {
	HISTORY_READ_CHARS,
	HISTORY_SCAN_EVENTS,
	HISTORY_SEARCH_MATCHES,
	HISTORY_SNIPPET_CHARS,
	HISTORY_SNIPPET_LEAD_CHARS,
} from "@checkfu/pi/session-protocol"
import type {
	HistoryAuthor,
	HistoryMatch,
	HistoryMessage,
	HistoryReadInput,
	HistorySearchInput,
	HistorySearchPage,
	HistoryTurnPage,
} from "@checkfu/pi/session-protocol"
import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"

const authorOf = (type: string): HistoryAuthor | undefined =>
	type === "user.message" ? "user" : type === "agent.message" ? "agent" : undefined

const BODY_SQL =
	"CASE WHEN type IN ('user.message', 'agent.message') AND spillover_r2_key IS NULL THEN (SELECT group_concat(json_extract(part.value, '$.text'), char(10)) FROM json_each(payload_json, '$.content') AS part WHERE json_extract(part.value, '$.type') = 'text') END"

const searchSql = (terms: number): string =>
	[
		"WITH scanned AS (SELECT seq, turn, type, payload_json, spillover_r2_key FROM events WHERE seq < ? ORDER BY seq DESC LIMIT ?),",
		`texts AS MATERIALIZED (SELECT seq, turn, type, spillover_r2_key IS NOT NULL AS spilled, ${BODY_SQL} AS body FROM scanned),`,
		"found AS (SELECT seq, turn, type, spilled, body, instr(lower(body), ?) AS at FROM texts),",
		`matched AS (SELECT seq, turn, type, spilled, body, CASE WHEN at > 0${" AND instr(lower(body), ?) > 0".repeat(terms - 1)} THEN max(1, at - ?) END AS start FROM found)`,
		"SELECT seq, turn, type, spilled, length(body) AS chars, start, CASE WHEN start IS NOT NULL THEN substr(body, start, ?) END AS snippet FROM matched ORDER BY seq DESC",
	].join(" ")

const READ_SQL = [
	"WITH scanned AS (SELECT seq, type, payload_json, spillover_r2_key FROM events WHERE turn = ? AND seq >= ? ORDER BY seq ASC LIMIT ?),",
	`texts AS MATERIALIZED (SELECT seq, type, spillover_r2_key IS NOT NULL AS spilled, ${BODY_SQL} AS body FROM scanned)`,
	"SELECT seq, type, spilled, length(body) AS chars, substr(body, CASE WHEN seq = ? THEN ? ELSE 0 END + 1, ?) AS part FROM texts ORDER BY seq ASC",
].join(" ")

/**
 * Searches the newest `HISTORY_SCAN_EVENTS` events before `beforeSeq` for user and agent messages
 * holding every term. Lowercasing covers ASCII letters only.
 */
export const searchHistory = (sql: DoSql, input: HistorySearchInput): HistorySearchPage => {
	const [first, ...rest] = input.terms
	if (first === undefined) {
		return { matches: [], unavailable: 0, nextBeforeSeq: null }
	}
	const rows = sqlAll(
		sql,
		searchSql(input.terms.length),
		input.beforeSeq ?? Number.MAX_SAFE_INTEGER,
		HISTORY_SCAN_EVENTS,
		first,
		...rest,
		HISTORY_SNIPPET_LEAD_CHARS,
		HISTORY_SNIPPET_CHARS,
	)
	const matches: Array<HistoryMatch> = []
	let unavailable = 0
	for (const row of rows) {
		const seq = rowNumber(row, "seq")
		const author = authorOf(rowString(row, "type"))
		if (author === undefined) {
			continue
		}
		if (rowNumber(row, "spilled") !== 0) {
			unavailable += 1
			continue
		}
		const snippet = rowNullableString(row, "snippet")
		const start = rowNullableNumber(row, "start")
		if (snippet === null || start === null) {
			continue
		}
		matches.push({
			seq,
			turn: rowNumber(row, "turn"),
			author,
			snippet,
			cutBefore: start > 1,
			cutAfter: start - 1 + HISTORY_SNIPPET_CHARS < rowNumber(row, "chars"),
		})
		if (matches.length === HISTORY_SEARCH_MATCHES) {
			return { matches, unavailable, nextBeforeSeq: seq }
		}
	}
	const last = rows.at(-1)
	return {
		matches,
		unavailable,
		nextBeforeSeq:
			rows.length === HISTORY_SCAN_EVENTS && last !== undefined ? rowNumber(last, "seq") : null,
	}
}

/** Reads one turn's user and agent messages in order, `HISTORY_READ_CHARS` characters at a time. */
export const readHistory = (sql: DoSql, input: HistoryReadInput): HistoryTurnPage => {
	const fromSeq = input.fromSeq ?? 0
	const rows = sqlAll(
		sql,
		READ_SQL,
		input.turn,
		fromSeq,
		HISTORY_SCAN_EVENTS,
		fromSeq,
		input.offset ?? 0,
		HISTORY_READ_CHARS,
	)
	const messages: Array<HistoryMessage> = []
	let budget = HISTORY_READ_CHARS
	for (const row of rows) {
		const seq = rowNumber(row, "seq")
		const author = authorOf(rowString(row, "type"))
		if (author === undefined) {
			continue
		}
		if (budget === 0) {
			return { turn: input.turn, messages, next: { seq, offset: 0 } }
		}
		if (rowNumber(row, "spilled") !== 0) {
			messages.push({ seq, author, text: null, offset: 0 })
			continue
		}
		const offset = seq === fromSeq ? (input.offset ?? 0) : 0
		const taken = Array.from(rowNullableString(row, "part") ?? "").slice(0, budget)
		messages.push({ seq, author, text: taken.join(""), offset })
		budget -= taken.length
		if (offset + taken.length < (rowNullableNumber(row, "chars") ?? 0)) {
			return { turn: input.turn, messages, next: { seq, offset: offset + taken.length } }
		}
	}
	const last = rows.at(-1)
	return {
		turn: input.turn,
		messages,
		next:
			rows.length === HISTORY_SCAN_EVENTS && last !== undefined
				? { seq: rowNumber(last, "seq") + 1, offset: 0 }
				: null,
	}
}
