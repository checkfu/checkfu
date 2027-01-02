import { CONTEXT_CHANGE_REQUEST_PREFIX } from "@checkfu/pi/session-protocol"
import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlBinding, SqlRow } from "../Sqlite/SqlStorage.ts"

/** Mutable per-session details row stored in `SessionDO.session_details`. */
export interface SessionDetailsRecord {
	readonly title: string | null
	readonly metadata_json: string
	readonly overrides_json: string
	readonly resources_json: string
	readonly system_context_json: string
	readonly runtime_json: string | null
	readonly archived: boolean
	readonly archived_at: number | null
	readonly deleted: boolean
	readonly initial_messages_remaining: number
	readonly model_spend_limit_json: string | null
	readonly open_model_request_id: string | null
	readonly model_requests_started: number
	readonly awaiting_ids_json: string
	readonly asked_calls: number
	readonly interrupted: boolean
}

/** Persisted tool confirmation or custom tool return record awaiting or after resolution. */
export interface SessionToolConfirmationRecord {
	readonly id: string
	readonly turn: number
	readonly tool_use_id: string
	readonly tool_name: string
	readonly server_name: string | null
	readonly input_json: string
	/** What a changed input is checked against. Absent for a call whose input cannot be changed. */
	readonly input_schema_json?: string
	readonly kind: "confirmation" | "custom_tool"
	readonly status: "pending" | "approved" | "denied" | "returned" | "cancelled" | "expired"
	readonly approved: boolean | null
	readonly result_json: string | null
	readonly created_at: number
	readonly resolved_at: number | null
	readonly expires_at: number | null
	readonly callback_hash: string | null
}

/** Saved and skipped session outputs recorded for a single turn. */
export interface SessionOutputRecord {
	readonly turn: number
	readonly saved_json: string
	readonly skipped_json: string
	readonly saved_at: number
}

/** The part of a request's input tokens its provider read from or wrote to a cache. */
export interface CachedTokens {
	readonly cache_read_tokens: number
	readonly cache_write_5m_tokens: number
	readonly cache_write_1h_tokens: number
}

const NO_CACHED_TOKENS: CachedTokens = {
	cache_read_tokens: 0,
	cache_write_5m_tokens: 0,
	cache_write_1h_tokens: 0,
}

const cachedTokens = (row: SqlRow): CachedTokens => ({
	cache_read_tokens: rowNumber(row, "cache_read_tokens"),
	cache_write_5m_tokens: rowNumber(row, "cache_write_5m_tokens"),
	cache_write_1h_tokens: rowNumber(row, "cache_write_1h_tokens"),
})

/** Individual model request accounting row persisted in `session_model_requests`. */
export interface SessionModelRequestRecord extends CachedTokens {
	readonly request_id: string
	readonly turn: number
	readonly provider: string
	readonly model: string
	readonly status: "started" | "settled" | "failed"
	readonly input_tokens: number
	readonly output_tokens: number
	readonly total_tokens: number
	readonly cost_micro_usd: number
	readonly priced: boolean
	readonly cost_reported: boolean
	readonly pricing_json: string
	readonly started_at: number
	readonly settled_at: number | null
}

/** Paginated model request record annotated with its monotonic sequence cursor. */
export interface SessionModelRequestPageItem extends SessionModelRequestRecord {
	readonly seq: number
}

/** Aggregated model request counts, token totals, and settled cost for a session. */
export interface SessionUsageSummaryRecord extends CachedTokens {
	readonly requests_started: number
	readonly requests_settled: number
	readonly unpriced_requests: number
	readonly unreported_usage_requests: number
	readonly known_cost_micro_usd: number
	readonly input_tokens: number
	readonly output_tokens: number
	readonly recorded_since: number
}

/** Cursor-paginated page of per-turn session output records. */
export interface SessionOutputPage {
	readonly data: ReadonlyArray<SessionOutputRecord>
	readonly next_cursor: string | null
}

/** Cursor-paginated page of session model request records. */
export interface SessionModelRequestPage {
	readonly data: ReadonlyArray<SessionModelRequestPageItem>
	readonly next_cursor: string | null
}

/** The details of a session that has no details row. */
export const DEFAULT_SESSION_DETAILS: SessionDetailsRecord = {
	title: null,
	metadata_json: "{}",
	overrides_json: "{}",
	resources_json: "[]",
	system_context_json: "{}",
	runtime_json: null,
	archived: false,
	archived_at: null,
	deleted: false,
	initial_messages_remaining: 0,
	model_spend_limit_json: null,
	open_model_request_id: null,
	model_requests_started: 0,
	awaiting_ids_json: "[]",
	asked_calls: 0,
	interrupted: false,
}

/** The session details in a row that holds their columns. */
export const decodeSessionDetails = (row: SqlRow): SessionDetailsRecord => ({
	title: rowNullableString(row, "title"),
	metadata_json: rowString(row, "metadata_json"),
	overrides_json: rowString(row, "overrides_json"),
	resources_json: rowString(row, "resources_json"),
	system_context_json: rowString(row, "system_context_json"),
	runtime_json: rowNullableString(row, "runtime_json"),
	archived: rowNumber(row, "archived") !== 0,
	archived_at: rowNullableNumber(row, "archived_at"),
	deleted: rowNumber(row, "deleted") !== 0,
	initial_messages_remaining: rowNumber(row, "initial_messages_remaining"),
	model_spend_limit_json: rowNullableString(row, "model_spend_limit_json"),
	open_model_request_id: rowNullableString(row, "open_model_request_id"),
	model_requests_started: rowNumber(row, "model_requests_started"),
	awaiting_ids_json: rowString(row, "awaiting_ids_json"),
	asked_calls: rowNumber(row, "asked_calls"),
	interrupted: rowNumber(row, "interrupted") !== 0,
})

const decodeToolConfirmation = (row: SqlRow): SessionToolConfirmationRecord => {
	const kindRaw = rowString(row, "kind")
	const statusRaw = rowString(row, "status")
	const approvedRaw = rowNullableNumber(row, "approved")
	const inputSchema = rowNullableString(row, "input_schema_json")
	return {
		id: rowString(row, "id"),
		turn: rowNumber(row, "turn"),
		tool_use_id: rowString(row, "tool_use_id"),
		tool_name: rowString(row, "tool_name"),
		server_name: rowNullableString(row, "server_name"),
		input_json: rowString(row, "input_json"),
		...(inputSchema === null ? {} : { input_schema_json: inputSchema }),
		kind: kindRaw === "custom_tool" ? "custom_tool" : "confirmation",
		status:
			statusRaw === "approved" ||
			statusRaw === "denied" ||
			statusRaw === "returned" ||
			statusRaw === "cancelled" ||
			statusRaw === "expired"
				? statusRaw
				: "pending",
		approved: approvedRaw === null ? null : approvedRaw !== 0,
		result_json: rowNullableString(row, "result_json"),
		created_at: rowNumber(row, "created_at"),
		resolved_at: rowNullableNumber(row, "resolved_at"),
		expires_at: rowNullableNumber(row, "expires_at"),
		callback_hash: rowNullableString(row, "callback_hash"),
	}
}

const decodeOutput = (row: SqlRow): SessionOutputRecord => ({
	turn: rowNumber(row, "turn"),
	saved_json: rowString(row, "saved_json"),
	skipped_json: rowString(row, "skipped_json"),
	saved_at: rowNumber(row, "saved_at"),
})

const decodeModelRequest = (row: SqlRow): SessionModelRequestRecord => {
	const statusRaw = rowString(row, "status")
	return {
		request_id: rowString(row, "request_id"),
		turn: rowNumber(row, "turn"),
		provider: rowString(row, "provider"),
		model: rowString(row, "model"),
		status: statusRaw === "settled" || statusRaw === "failed" ? statusRaw : "started",
		input_tokens: rowNumber(row, "input_tokens"),
		output_tokens: rowNumber(row, "output_tokens"),
		total_tokens: rowNumber(row, "total_tokens"),
		...cachedTokens(row),
		cost_micro_usd: rowNumber(row, "cost_micro_usd"),
		priced: rowNumber(row, "priced") !== 0,
		cost_reported: rowNumber(row, "cost_reported") !== 0,
		pricing_json: rowString(row, "pricing_json"),
		started_at: rowNumber(row, "started_at"),
		settled_at: rowNullableNumber(row, "settled_at"),
	}
}

const pushColumn = (
	columns: Array<string>,
	bindings: Array<SqlBinding>,
	column: string,
	value: string | number | boolean | null | undefined,
): void => {
	if (value === undefined) {
		return
	}
	columns.push(column)
	bindings.push(typeof value === "boolean" ? (value ? 1 : 0) : value)
}

/** The `session_idempotency` key of the request that created the session, kept for as long as the session is. */
export const sessionCreateKey = (idempotencyKey: string): string => `create:${idempotencyKey}`
/** Leaves out the summary of a context change: it is stored under the session's last turn, whose run did not make it. */
export const MADE_BY_ITS_TURN = `substr(request_id, 1, ${CONTEXT_CHANGE_REQUEST_PREFIX.length}) != '${CONTEXT_CHANGE_REQUEST_PREFIX}'`
/** Retention window (24 hours) for the other `session_idempotency` rows, which dedupe sent events. */
const SESSION_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
/** Maximum number of expired `session_idempotency` rows pruned per maintenance batch. */
const SESSION_IDEMPOTENCY_PRUNE_BATCH = 200
/** Minimum elapsed time between automatic write-path `session_idempotency` prune sweeps. */
const SESSION_IDEMPOTENCY_PRUNE_INTERVAL_MS = 60 * 60 * 1000

/** Creates the SQLite store managing session details, confirmations, outputs, requests, and idempotency. */
export const makeSessionRuntimeStore = (
	sql: DoSql,
	now: () => number,
	options?: {
		readonly initialIdempotencyPruneAt?: number | null
	},
) => {
	let lastIdempotencyPruneAt: number | null = options?.initialIdempotencyPruneAt ?? null
	const getDetails = (): SessionDetailsRecord => {
		const row = sqlOne(sql, "SELECT * FROM session_details WHERE id = 1")
		return row === undefined ? DEFAULT_SESSION_DETAILS : decodeSessionDetails(row)
	}

	const patchDetails = (patch: Partial<SessionDetailsRecord>): SessionDetailsRecord => {
		const columns: Array<string> = []
		const bindings: Array<SqlBinding> = []
		pushColumn(columns, bindings, "title", patch.title)
		pushColumn(columns, bindings, "metadata_json", patch.metadata_json)
		pushColumn(columns, bindings, "overrides_json", patch.overrides_json)
		pushColumn(columns, bindings, "resources_json", patch.resources_json)
		pushColumn(columns, bindings, "system_context_json", patch.system_context_json)
		pushColumn(columns, bindings, "runtime_json", patch.runtime_json)
		pushColumn(columns, bindings, "archived", patch.archived)
		pushColumn(columns, bindings, "archived_at", patch.archived_at)
		pushColumn(columns, bindings, "deleted", patch.deleted)
		pushColumn(columns, bindings, "initial_messages_remaining", patch.initial_messages_remaining)
		pushColumn(columns, bindings, "model_spend_limit_json", patch.model_spend_limit_json)
		pushColumn(columns, bindings, "open_model_request_id", patch.open_model_request_id)
		pushColumn(columns, bindings, "model_requests_started", patch.model_requests_started)
		pushColumn(columns, bindings, "awaiting_ids_json", patch.awaiting_ids_json)
		pushColumn(columns, bindings, "asked_calls", patch.asked_calls)
		pushColumn(columns, bindings, "interrupted", patch.interrupted)

		if (columns.length === 0) {
			return getDetails()
		}

		const columnList = columns.join(", ")
		const placeholders = columns.map(() => "?").join(", ")
		const updateSet = columns.map((column) => `${column} = excluded.${column}`).join(", ")
		const row = sqlOne(
			sql,
			`INSERT INTO session_details (id, ${columnList}) VALUES (1, ${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updateSet} RETURNING *`,
			...bindings,
		)
		if (row === undefined) {
			throw new Error("Failed to update session_details")
		}
		return decodeSessionDetails(row)
	}

	const putToolConfirmation = (input: {
		readonly id: string
		readonly turn: number
		readonly tool_use_id: string
		readonly tool_name: string
		readonly server_name?: string | null
		readonly input_json: string
		readonly input_schema_json?: string
		readonly kind: "confirmation" | "custom_tool"
		readonly expires_at?: number
	}): SessionToolConfirmationRecord => {
		const ts = now()
		const serverName = input.server_name ?? null
		const expiresAt = input.expires_at ?? null
		const inserted = sqlOne(
			sql,
			"INSERT INTO tool_confirmations (id, turn, tool_use_id, tool_name, server_name, input_json, kind, status, approved, result_json, created_at, resolved_at, expires_at, input_schema_json) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id",
			input.id,
			input.turn,
			input.tool_use_id,
			input.tool_name,
			serverName,
			input.input_json,
			input.kind,
			ts,
			expiresAt,
			input.input_schema_json ?? null,
		)
		if (inserted !== undefined) {
			return {
				id: input.id,
				turn: input.turn,
				tool_use_id: input.tool_use_id,
				tool_name: input.tool_name,
				server_name: serverName,
				input_json: input.input_json,
				...(input.input_schema_json === undefined
					? {}
					: { input_schema_json: input.input_schema_json }),
				kind: input.kind,
				status: "pending",
				approved: null,
				result_json: null,
				created_at: ts,
				resolved_at: null,
				expires_at: expiresAt,
				callback_hash: null,
			}
		}
		const row = sqlOne(sql, "SELECT * FROM tool_confirmations WHERE id = ?", input.id)
		if (row === undefined) {
			throw new Error(`Failed to store tool confirmation ${input.id}`)
		}
		return decodeToolConfirmation(row)
	}

	const getToolConfirmation = (id: string): SessionToolConfirmationRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM tool_confirmations WHERE id = ?", id)
		return row === undefined ? null : decodeToolConfirmation(row)
	}

	const resolveToolConfirmation = (input: {
		readonly id: string
		readonly status: "approved" | "denied" | "returned" | "cancelled" | "expired"
		readonly approved?: boolean | null
		readonly result_json?: string | null
	}): SessionToolConfirmationRecord | null => {
		const ts = now()
		const updated = sqlOne(
			sql,
			"UPDATE tool_confirmations SET status = ?, approved = ?, result_json = ?, resolved_at = ? WHERE id = ? AND status = 'pending' RETURNING *",
			input.status,
			input.approved === undefined || input.approved === null ? null : input.approved ? 1 : 0,
			input.result_json ?? null,
			ts,
			input.id,
		)
		if (updated !== undefined) {
			return decodeToolConfirmation(updated)
		}
		return getToolConfirmation(input.id)
	}

	const setToolCallbackHash = (id: string, hash: string): void => {
		sql.exec(
			"UPDATE tool_confirmations SET callback_hash = ? WHERE id = ? AND status = 'pending'",
			hash,
			id,
		)
	}

	const listPendingToolConfirmations = (
		turn?: number,
	): ReadonlyArray<SessionToolConfirmationRecord> =>
		turn === undefined
			? sqlAll(
					sql,
					"SELECT * FROM tool_confirmations WHERE status = 'pending' ORDER BY created_at ASC, id ASC",
				).map(decodeToolConfirmation)
			: sqlAll(
					sql,
					"SELECT * FROM tool_confirmations WHERE turn = ? AND status = 'pending' ORDER BY created_at ASC, id ASC",
					turn,
				).map(decodeToolConfirmation)

	const putSessionOutputs = (input: {
		readonly turn: number
		readonly saved_json: string
		readonly skipped_json: string
	}): SessionOutputRecord => {
		const ts = now()
		sql.exec(
			"INSERT INTO session_outputs (turn, saved_json, skipped_json, saved_at) VALUES (?, ?, ?, ?) ON CONFLICT(turn) DO UPDATE SET saved_json = excluded.saved_json, skipped_json = excluded.skipped_json, saved_at = excluded.saved_at",
			input.turn,
			input.saved_json,
			input.skipped_json,
			ts,
		)
		return {
			turn: input.turn,
			saved_json: input.saved_json,
			skipped_json: input.skipped_json,
			saved_at: ts,
		}
	}

	const getSessionOutputs = (turn: number): SessionOutputRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM session_outputs WHERE turn = ?", turn)
		return row === undefined ? null : decodeOutput(row)
	}

	const listSessionOutputs = (options?: {
		readonly order?: "asc" | "desc"
		readonly after_turn?: number
		readonly limit?: number
	}): SessionOutputPage => {
		const limit = Math.max(1, Math.min(options?.limit ?? 50, 200))
		const order = options?.order ?? "desc"
		const conditions: Array<string> = []
		const params: Array<string | number | null> = []
		if (options?.after_turn !== undefined) {
			conditions.push(order === "desc" ? "turn < ?" : "turn > ?")
			params.push(options.after_turn)
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
		const dir = order === "desc" ? "DESC" : "ASC"
		const rows = sqlAll(
			sql,
			`SELECT * FROM session_outputs ${where} ORDER BY turn ${dir} LIMIT ?`,
			...params,
			limit + 1,
		)
		const hasMore = rows.length > limit
		const slice = hasMore ? rows.slice(0, limit) : rows
		const last = slice.at(-1)
		return {
			data: slice.map(decodeOutput),
			next_cursor: hasMore && last !== undefined ? String(rowNumber(last, "turn")) : null,
		}
	}

	const beginModelRequest = (input: {
		readonly request_id: string
		readonly turn: number
		readonly provider: string
		readonly model: string
		readonly pricing_json?: string
		/** What the request may cost at most, held against a run's cap until it settles. */
		readonly reserved_micro_usd?: number
	}): SessionModelRequestRecord => {
		const ts = now()
		const pricingJson = input.pricing_json ?? "{}"
		const inserted = sqlOne(
			sql,
			"INSERT INTO session_model_requests (request_id, turn, provider, model, status, pricing_json, started_at, reserved_micro_usd) VALUES (?, ?, ?, ?, 'started', ?, ?, ?) ON CONFLICT(request_id) DO NOTHING RETURNING request_id",
			input.request_id,
			input.turn,
			input.provider,
			input.model,
			pricingJson,
			ts,
			input.reserved_micro_usd ?? 0,
		)
		if (inserted !== undefined) {
			return {
				request_id: input.request_id,
				turn: input.turn,
				provider: input.provider,
				model: input.model,
				status: "started",
				input_tokens: 0,
				output_tokens: 0,
				total_tokens: 0,
				...NO_CACHED_TOKENS,
				cost_micro_usd: 0,
				priced: true,
				cost_reported: false,
				pricing_json: pricingJson,
				started_at: ts,
				settled_at: null,
			}
		}
		const row = sqlOne(
			sql,
			"SELECT * FROM session_model_requests WHERE request_id = ?",
			input.request_id,
		)
		if (row === undefined) {
			throw new Error(`Failed to record model request ${input.request_id}`)
		}
		return decodeModelRequest(row)
	}

	const settleModelRequestInTx = (input: {
		readonly request_id: string
		readonly status: "settled" | "failed"
		readonly input_tokens: number
		readonly output_tokens: number
		readonly total_tokens: number
		readonly cost_micro_usd: number
		readonly priced: boolean
		readonly cost_reported?: boolean
		readonly cached?: CachedTokens
	}): SessionModelRequestRecord | null => {
		const ts = now()
		const cached = input.cached ?? NO_CACHED_TOKENS
		// Only a started request settles, so a late or repeated settlement changes nothing.
		const row = sqlOne(
			sql,
			"UPDATE session_model_requests SET status = ?, input_tokens = ?, output_tokens = ?, total_tokens = ?, cost_micro_usd = ?, priced = ?, cost_reported = ?, cache_read_tokens = ?, cache_write_5m_tokens = ?, cache_write_1h_tokens = ?, settled_at = ? WHERE request_id = ? AND status = 'started' RETURNING *",
			input.status,
			input.input_tokens,
			input.output_tokens,
			input.total_tokens,
			input.cost_micro_usd,
			input.priced ? 1 : 0,
			input.priced && input.cost_reported === true ? 1 : 0,
			cached.cache_read_tokens,
			cached.cache_write_5m_tokens,
			cached.cache_write_1h_tokens,
			ts,
			input.request_id,
		)
		return row === undefined ? null : decodeModelRequest(row)
	}

	/** What a turn's model requests have cost so far, counting each one in flight or of unknown cost at the most it may cost. */
	const turnModelSpend = (turn: number): number =>
		rowNumber(
			sqlOne(
				sql,
				`SELECT COALESCE(SUM(CASE WHEN status = 'started' OR priced = 0 THEN reserved_micro_usd ELSE cost_micro_usd END), 0) AS spent FROM session_model_requests WHERE turn = ? AND ${MADE_BY_ITS_TURN}`,
				turn,
			) ?? { spent: 0 },
			"spent",
		)

	const getModelRequest = (requestId: string): SessionModelRequestRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM session_model_requests WHERE request_id = ?", requestId)
		return row === undefined ? null : decodeModelRequest(row)
	}

	const listModelRequests = (options?: {
		readonly order?: "asc" | "desc"
		readonly after?: number
		readonly limit?: number
		readonly turn?: number
	}): SessionModelRequestPage => {
		const limit = Math.max(1, Math.min(options?.limit ?? 50, 200))
		const order = options?.order ?? "asc"
		const conditions: Array<string> = []
		const params: Array<string | number | null> = []
		if (options?.after !== undefined) {
			conditions.push(order === "desc" ? "rowid < ?" : "rowid > ?")
			params.push(options.after)
		}
		if (options?.turn !== undefined) {
			conditions.push("turn = ?")
			params.push(options.turn)
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
		const dir = order === "desc" ? "DESC" : "ASC"
		const rows = sqlAll(
			sql,
			`SELECT rowid AS seq, * FROM session_model_requests ${where} ORDER BY rowid ${dir} LIMIT ?`,
			...params,
			limit + 1,
		)
		const hasMore = rows.length > limit
		const slice = hasMore ? rows.slice(0, limit) : rows
		const last = slice.at(-1)
		return {
			data: slice.map((row) => ({ ...decodeModelRequest(row), seq: rowNumber(row, "seq") })),
			next_cursor: hasMore && last !== undefined ? String(rowNumber(last, "seq")) : null,
		}
	}

	const getUsageSummary = (): SessionUsageSummaryRecord => {
		const row = sqlOne(
			sql,
			"SELECT COUNT(*) AS requests_started, SUM(CASE WHEN status IN ('settled', 'failed') THEN 1 ELSE 0 END) AS requests_settled, SUM(CASE WHEN status = 'settled' AND priced = 0 THEN 1 ELSE 0 END) AS unpriced_requests, SUM(CASE WHEN status = 'settled' AND total_tokens = 0 AND input_tokens = 0 AND output_tokens = 0 AND (priced = 0 OR cost_reported = 1) THEN 1 ELSE 0 END) AS unreported_usage_requests, COALESCE(SUM(CASE WHEN status = 'settled' AND priced = 1 THEN cost_micro_usd ELSE 0 END), 0) AS known_cost_micro_usd, COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens, COALESCE(SUM(cache_write_5m_tokens), 0) AS cache_write_5m_tokens, COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens, COALESCE(MIN(started_at), 0) AS recorded_since FROM session_model_requests",
		)
		if (row === undefined) {
			return {
				requests_started: 0,
				requests_settled: 0,
				unpriced_requests: 0,
				unreported_usage_requests: 0,
				known_cost_micro_usd: 0,
				input_tokens: 0,
				output_tokens: 0,
				...NO_CACHED_TOKENS,
				recorded_since: 0,
			}
		}
		return {
			requests_started: rowNumber(row, "requests_started"),
			requests_settled: rowNullableNumber(row, "requests_settled") ?? 0,
			unpriced_requests: rowNullableNumber(row, "unpriced_requests") ?? 0,
			unreported_usage_requests: rowNullableNumber(row, "unreported_usage_requests") ?? 0,
			known_cost_micro_usd: rowNumber(row, "known_cost_micro_usd"),
			input_tokens: rowNumber(row, "input_tokens"),
			output_tokens: rowNumber(row, "output_tokens"),
			...cachedTokens(row),
			recorded_since: rowNumber(row, "recorded_since"),
		}
	}

	const pruneIdempotencyInTx = (
		nowMs: number,
		pruneOptions?: {
			readonly maxAgeMs?: number
			readonly limit?: number
		},
	): number => {
		const maxAgeMs = Math.max(0, Math.floor(pruneOptions?.maxAgeMs ?? SESSION_IDEMPOTENCY_TTL_MS))
		const limit = Math.max(1, Math.floor(pruneOptions?.limit ?? SESSION_IDEMPOTENCY_PRUNE_BATCH))
		const cutoff = Math.floor(nowMs) - maxAgeMs
		const deleted = sqlAll(
			sql,
			"DELETE FROM session_idempotency WHERE key_hash IN (SELECT key_hash FROM session_idempotency WHERE created_at < ? AND key_hash NOT GLOB ? ORDER BY created_at ASC LIMIT ?) RETURNING key_hash",
			cutoff,
			`${sessionCreateKey("")}*`,
			limit,
		)
		lastIdempotencyPruneAt = nowMs
		return deleted.length
	}

	const pruneIdempotency = (
		nowMs: number = now(),
		pruneOptions?: {
			readonly maxAgeMs?: number
			readonly limit?: number
		},
	): number => sql.transaction(() => pruneIdempotencyInTx(nowMs, pruneOptions))

	const readIdempotency = (keyHash: string) => {
		const row = sqlOne(
			sql,
			"SELECT fingerprint, result_json FROM session_idempotency WHERE key_hash = ? AND created_at > ?",
			keyHash,
			now() - SESSION_IDEMPOTENCY_TTL_MS,
		)
		return row === undefined
			? null
			: {
					fingerprint: rowString(row, "fingerprint"),
					result_json: rowString(row, "result_json"),
				}
	}

	const claimIdempotencyInTx = (input: {
		readonly key_hash: string
		readonly fingerprint: string
		readonly result_json: string
	}):
		| { readonly status: "claimed" }
		| { readonly status: "reused"; readonly result_json: string }
		| { readonly status: "conflict" } => {
		if (input.result_json !== "{}") {
			const populated = sqlOne(
				sql,
				"UPDATE session_idempotency SET result_json = ? WHERE key_hash = ? AND fingerprint = ? AND result_json = '{}' RETURNING key_hash",
				input.result_json,
				input.key_hash,
				input.fingerprint,
			)
			if (populated !== undefined) {
				return { status: "reused" as const, result_json: input.result_json }
			}
		}
		const ts = now()
		if (
			lastIdempotencyPruneAt === null ||
			ts - lastIdempotencyPruneAt >= SESSION_IDEMPOTENCY_PRUNE_INTERVAL_MS
		) {
			pruneIdempotencyInTx(ts)
		}
		const inserted = sqlOne(
			sql,
			"INSERT INTO session_idempotency (key_hash, fingerprint, result_json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(key_hash) DO NOTHING RETURNING key_hash",
			input.key_hash,
			input.fingerprint,
			input.result_json,
			ts,
		)
		if (inserted !== undefined) {
			return { status: "claimed" as const }
		}
		const existing = sqlOne(
			sql,
			"SELECT fingerprint, result_json FROM session_idempotency WHERE key_hash = ?",
			input.key_hash,
		)
		if (existing === undefined) {
			throw new Error(`Idempotency key ${input.key_hash} missing after conflict`)
		}
		if (rowString(existing, "fingerprint") !== input.fingerprint) {
			return { status: "conflict" as const }
		}
		return { status: "reused" as const, result_json: rowString(existing, "result_json") }
	}

	const claimIdempotency = (input: Parameters<typeof claimIdempotencyInTx>[0]) =>
		sql.transaction(() => claimIdempotencyInTx(input))

	const eraseRuntimeTables = (): void => {
		sql.exec("DELETE FROM tool_confirmations")
		sql.exec("DELETE FROM session_outputs")
		sql.exec("DELETE FROM session_model_requests")
		sql.exec("DELETE FROM session_idempotency")
		sql.exec("DELETE FROM session_details")
	}

	return {
		getDetails,
		patchDetails,
		putToolConfirmation,
		getToolConfirmation,
		resolveToolConfirmation,
		setToolCallbackHash,
		listPendingToolConfirmations,
		putSessionOutputs,
		getSessionOutputs,
		listSessionOutputs,
		beginModelRequest,
		turnModelSpend,
		settleModelRequestInTx,
		getModelRequest,
		listModelRequests,
		getUsageSummary,
		readIdempotency,
		claimIdempotency,
		claimIdempotencyInTx,
		pruneIdempotency,
		eraseRuntimeTables,
	}
}
