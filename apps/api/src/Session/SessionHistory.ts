import {
	HISTORY_MAX_SEARCH_MATCHES,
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

const MESSAGE_TYPES = "'user.message', 'agent.message'"
const TOOL_RESULT_TYPES = "'agent.tool_result', 'agent.mcp_tool_result', 'user.custom_tool_result'"

const TYPES_OF: Record<HistoryAuthor, string> = {
	user: "'user.message'",
	agent: "'agent.message'",
	tool: TOOL_RESULT_TYPES,
}

const authorOf = (type: string): HistoryAuthor | undefined =>
	type === "user.message"
		? "user"
		: type === "agent.message"
			? "agent"
			: TOOL_RESULT_TYPES.includes(`'${type}'`)
				? "tool"
				: undefined

// The text parts of a message or tool result of the events row named `e`, or NULL.
const bodyOf = (e: string): string =>
	`CASE WHEN ${e}.type IN (${MESSAGE_TYPES}, ${TOOL_RESULT_TYPES}) AND ${e}.spillover_r2_key IS NULL THEN (SELECT group_concat(json_extract(part.value, '$.text'), char(10)) FROM json_each(${e}.payload_json, '$.content') AS part WHERE json_extract(part.value, '$.type') = 'text') END`

const READ_SQL = [
	"WITH scanned AS (SELECT seq, type, payload_json, spillover_r2_key, archive_r2_key FROM events WHERE turn = ? AND seq >= ? ORDER BY seq ASC LIMIT ?),",
	`texts AS MATERIALIZED (SELECT seq, type, spillover_r2_key IS NOT NULL OR archive_r2_key IS NOT NULL AS stored_apart, ${bodyOf("scanned")} AS body FROM scanned)`,
	"SELECT seq, type, stored_apart, length(body) AS chars, substr(body, CASE WHEN seq = ? THEN ? ELSE 0 END + 1, ?) AS part FROM texts ORDER BY seq ASC",
].join(" ")

/** Events one indexing step reads; a search indexes what is new in steps of this size. */
const INDEX_PAGE = 500

// Older servers indexed history answers, so also exclude them before limiting hits.
const HISTORY_RESULT = `e.type = 'agent.tool_result' AND (
SELECT json_extract(call.payload_json, '$.name') FROM events AS call
WHERE call.turn = e.turn AND call.seq < e.seq AND call.type = 'agent.tool_use'
AND json_extract(call.payload_json, '$.tool_use_id') = json_extract(e.payload_json, '$.tool_use_id')
ORDER BY call.seq DESC LIMIT 1
) IN ('search_history', 'read_history','history_search','history_read')`

const INDEX_SQL = `SELECT e.seq, CASE WHEN ${HISTORY_RESULT} THEN NULL ELSE ${bodyOf("e")} END AS body FROM events AS e WHERE e.seq > ? ORDER BY e.seq ASC LIMIT ?`

const indexedSeq = (sql: DoSql): number => {
	const [row] = sqlAll(sql, "SELECT indexed_seq FROM history_index_state WHERE id = 1")
	return row === undefined ? 0 : rowNumber(row, "indexed_seq")
}

// The index is a cache of the event log: made on the first search, dropped with the events.
const CREATE_INDEX_SQL =
	"CREATE VIRTUAL TABLE IF NOT EXISTS history_index USING fts5(body, content='', tokenize='porter unicode61')"

/** Adds every event after the last indexed one to the full-text index, in pages. */
const indexHistory = (sql: DoSql): void => {
	sql.exec(CREATE_INDEX_SQL)
	let from = indexedSeq(sql)
	for (;;) {
		const rows = sqlAll(sql, INDEX_SQL, from, INDEX_PAGE)
		const last = rows.at(-1)
		if (last === undefined) {
			return
		}
		sql.transaction(() => {
			for (const row of rows) {
				const body = rowNullableString(row, "body")
				if (body !== null && body.length > 0) {
					sql.exec(
						"INSERT INTO history_index (rowid, body) VALUES (?, ?)",
						rowNumber(row, "seq"),
						body,
					)
				}
			}
			from = rowNumber(last, "seq")
			sql.exec(
				"INSERT INTO history_index_state (id, indexed_seq) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET indexed_seq = excluded.indexed_seq",
				from,
			)
		})
		if (rows.length < INDEX_PAGE) {
			return
		}
	}
}

/** Drops the full-text index, with the events it was built from; the next search makes it again. */
export const clearHistoryIndex = (sql: DoSql): void => {
	sql.exec("DROP TABLE IF EXISTS history_index")
	sql.exec("DELETE FROM history_index_state")
}

// Each term as a quoted FTS5 string, so punctuation in a query is a word boundary and never syntax.
const matchQuery = (terms: ReadonlyArray<string>): string | undefined => {
	const words = terms.filter((term) => /[\p{L}\p{N}]/u.test(term))
	return words.length === 0
		? undefined
		: words.map((term) => `"${term.replaceAll('"', '""')}"`).join(" ")
}

// The index ignores case and accents. One character stands for one, so a position holds in the body.
const folded = (text: string): string =>
	text
		.replaceAll(/\P{ASCII}/gu, (character) => {
			const base = character.toLowerCase().normalize("NFD").replaceAll(/\p{M}/gu, "")
			return base.length === character.length ? base : character
		})
		.toLowerCase()

const wordsOf = (text: string) => [...folded(text).matchAll(/[\p{L}\p{N}]+/gu)]

const sharedStart = (a: string, b: string): number => {
	let length = 0
	while (length < a.length && a[length] === b[length]) {
		length += 1
	}
	return length
}

/**
 * Where an excerpt starts so that it shows the match of the longest search word. The index matches
 * by stem and does not say where, so the match is the word that begins most like it.
 */
const snippetStart = (body: string, terms: ReadonlyArray<string>): number => {
	const [longest = ""] = terms
		.flatMap((term) => wordsOf(term).map(([word]) => word))
		.sort((a, b) => b.length - a.length)
	let at = 0
	let best = 0
	for (const { 0: word, index } of wordsOf(body)) {
		const shared = sharedStart(word, longest)
		if (shared > best) {
			best = shared
			at = index
		}
	}
	return Math.max(0, at - HISTORY_SNIPPET_LEAD_CHARS)
}

/**
 * Searches the session's user and agent messages and tool results through its full-text index,
 * best match first. Words match by stem ("deploying" finds "deploy"). The index catches up with
 * the event log first, so the first search of an older session indexes it whole.
 */
export const searchHistory = (
	sql: DoSql,
	input: HistorySearchInput,
	activeTurn?: number,
): HistorySearchPage => {
	const query = matchQuery(input.terms)
	if (query === undefined) {
		return { matches: [], unavailable: 0, nextBeforeSeq: null }
	}
	indexHistory(sql)
	const types =
		input.author === undefined ? `${MESSAGE_TYPES}, ${TOOL_RESULT_TYPES}` : TYPES_OF[input.author]
	const inRange = [
		`e.type IN (${types})`,
		"e.seq < ?",
		"e.turn > ?",
		"e.turn < ?",
		"(e.type <> 'user.message' OR e.turn <> ?)",
	].join(" AND ")
	const filters = `${inRange} AND (${HISTORY_RESULT}) IS NOT TRUE`
	const bounds = [
		input.beforeSeq ?? Number.MAX_SAFE_INTEGER,
		input.turnAfter ?? -1,
		input.turnBefore ?? Number.MAX_SAFE_INTEGER,
		activeTurn ?? -1,
	]
	const limit = Math.min(
		Math.max(1, input.limit ?? HISTORY_SEARCH_MATCHES),
		HISTORY_MAX_SEARCH_MATCHES,
	)
	const rows = sqlAll(
		sql,
		`WITH hits AS (SELECT rowid AS seq, bm25(history_index) AS rank FROM history_index WHERE history_index MATCH ?) SELECT e.seq, e.turn, e.type, ${bodyOf("e")} AS body FROM hits JOIN events AS e ON e.seq = hits.seq WHERE e.archive_r2_key IS NULL AND ${filters} ORDER BY hits.rank, e.seq DESC LIMIT ?`,
		query,
		...bounds,
		limit,
	)
	const matches: Array<HistoryMatch> = []
	for (const row of rows) {
		const author = authorOf(rowString(row, "type"))
		const body = rowNullableString(row, "body")
		if (author === undefined || body === null) {
			continue
		}
		const start = snippetStart(body, input.terms)
		matches.push({
			seq: rowNumber(row, "seq"),
			turn: rowNumber(row, "turn"),
			author,
			snippet: body.slice(start, start + HISTORY_SNIPPET_CHARS),
			cutBefore: start > 0,
			cutAfter: start + HISTORY_SNIPPET_CHARS < body.length,
		})
	}
	const [spilled] = sqlAll(
		sql,
		`SELECT count(*) AS n FROM events AS e INDEXED BY events_spilled_idx WHERE e.spillover_r2_key IS NOT NULL AND ${filters}`,
		...bounds,
	)
	// An archived result no longer says which tool gave it, so one of a history tool counts too.
	const [archived] = sqlAll(
		sql,
		`SELECT count(*) AS n FROM events AS e INDEXED BY events_turn_idx WHERE e.turn <= (SELECT archived_through_turn FROM session_meta WHERE id = 1) AND e.archive_r2_key IS NOT NULL AND ${inRange}`,
		...bounds,
	)
	return {
		matches,
		unavailable:
			(spilled === undefined ? 0 : rowNumber(spilled, "n")) +
			(archived === undefined ? 0 : rowNumber(archived, "n")),
		nextBeforeSeq: null,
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
		if (rowNumber(row, "stored_apart") !== 0) {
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

/** Search and exact reads use the same actor boundary, including for guessed sequence numbers. */
export type PassageRequest = { readonly workspace: string; readonly actor: string } & (
	| { readonly terms: ReadonlyArray<string> }
	| { readonly seq: number }
)

/** The passage exposed to a reader, never a tool result or the raw event payload. */
export interface HistoryPassage {
	readonly seq: number
	readonly turn: number
	readonly author: "user" | "agent"
	readonly text: string
	readonly truncated: boolean
}

/** Only completed turns in which every user message was for the granted actor can be shared. */
export const historyPassages = (
	sql: DoSql,
	input: PassageRequest,
): ReadonlyArray<HistoryPassage> => {
	const search = "terms" in input
	const query = search ? matchQuery(input.terms) : undefined
	if (search) {
		if (query === undefined) {
			return []
		}
		indexHistory(sql)
	}
	const size = search ? HISTORY_SNIPPET_CHARS : HISTORY_READ_CHARS
	const rows = sqlAll(
		sql,
		`SELECT e.seq,e.turn,e.type,${bodyOf("e")} AS body FROM events AS e
${search ? "JOIN history_index ON history_index.rowid=e.seq WHERE history_index MATCH ?" : "WHERE e.seq=?"}
AND e.type IN (${MESSAGE_TYPES}) AND e.spillover_r2_key IS NULL
AND e.turn IN (SELECT turn FROM runs WHERE finished_at IS NOT NULL)
AND (SELECT MIN(json_extract(u.payload_json,'$.actor') IS ?) FROM events u WHERE u.turn=e.turn AND u.type='user.message')=1
${search ? "ORDER BY bm25(history_index),e.seq DESC LIMIT ?" : ""}`,
		...(search ? [query ?? "", input.actor, HISTORY_SEARCH_MATCHES] : [input.seq, input.actor]),
	)
	return rows.flatMap((row) => {
		const body = rowNullableString(row, "body")
		if (!body) {
			return []
		}
		const start = search ? snippetStart(body, input.terms) : 0
		return [
			{
				seq: rowNumber(row, "seq"),
				turn: rowNumber(row, "turn"),
				author: rowString(row, "type") === "user.message" ? ("user" as const) : ("agent" as const),
				text: body.slice(start, start + size),
				truncated: start > 0 || body.length > size,
			},
		]
	})
}
