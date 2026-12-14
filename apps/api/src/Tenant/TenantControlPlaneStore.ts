import {
	DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS,
	DEFAULT_WORKSPACE_REQUESTS_PER_MINUTE,
	WORKSPACE_REQUESTS_PER_MINUTE,
} from "@checkfu/sdk/Limits"
import type { WorkspaceRequestsPerMinute } from "@checkfu/sdk/Limits"
import { rowNumber, rowString, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlBinding, SqlRow } from "../Sqlite/SqlStorage.ts"

/** Default workspace identifier used as the directory `TenantDO` key. */
export const DEFAULT_WORKSPACE_ID_VALUE = "ws_default"
/** Display name assigned to the auto-provisioned default workspace. */
export const DEFAULT_WORKSPACE_NAME_VALUE = "Default"
/** Grace window in milliseconds during which a rotated webhook secret remains valid. */
export const WEBHOOK_SECRET_ROTATION_GRACE_MS = 86_400_000
/** Failure duration window in milliseconds before a failing webhook is automatically disabled. */
export const SUSTAINED_FAILURE_DISABLE_WINDOW_MS = 86_400_000
/** Retention window in milliseconds for `webhook_outcome_dedup` rows, matching the 14-day delivery retention window. */
export const WEBHOOK_OUTCOME_DEDUP_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const WEBHOOK_OUTCOME_DEDUP_PRUNE_BATCH = 500
/** Settled-spend multiplier over hard limit that triggers runaway budget abort. */
export const RUNAWAY_BUDGET_ABORT_MULTIPLIER = 2

/** Lifecycle status of a tenant workspace. */
export type WorkspaceStatusValue = "active" | "archived" | "erasing" | "erased"

/**
 * How the blocking workspace budgets that apply to a session stand: none apply (`open`), at least
 * one applies and none is spent (`guarded`), or one is spent (`blocked`).
 */
export type WorkspaceBudgetAdmission = "open" | "guarded" | "blocked"

/** Persisted workspace metadata row stored in the directory `TenantDO`. */
export type TenantWorkspaceRecord = {
	readonly id: string
	readonly status: WorkspaceStatusValue
	readonly name: string
	readonly description: string
	readonly metadata_json: string
	readonly is_default: boolean
	/** True while the workspace refuses to start new work. */
	readonly paused: boolean
	readonly admission_reason: string
	/** Milliseconds of the last admission change, 0 when it never changed. */
	readonly admission_changed_at: number
	/** Milliseconds when the last stop of running work was asked for, 0 when none since the last resume. */
	readonly stop_requested_at: number
	/** Milliseconds when that stop finished, 0 while it runs. */
	readonly stop_completed_at: number
	/** Requests per minute the workspace may make before API calls are refused. */
	readonly requests_per_minute: WorkspaceRequestsPerMinute
	/** Sessions that may run a turn at once. */
	readonly max_running_sessions: number
	readonly revision: number
	readonly created_at: number
	readonly updated_at: number
	readonly archived_at: number
}

/** Cursor-paginated page of workspace records. */
export type TenantWorkspacePage = {
	readonly data: ReadonlyArray<TenantWorkspaceRecord>
	readonly next_cursor: string | null
}

/** Result of creating a workspace with idempotency and collision reporting. */
export type TenantWorkspaceCreateResult =
	| { readonly ok: true; readonly workspace: TenantWorkspaceRecord; readonly created: boolean }
	| { readonly ok: false; readonly error: "idempotency_reused" | "already_exists" }

/** Error codes returned when a workspace update or archive mutation is rejected. */
export type TenantWorkspaceMutationError =
	| "not_found"
	| "erasing"
	| "archived"
	| "default_protected"
	| "not_paused"

/** Outcome of mutating a workspace record. */
export type TenantWorkspaceMutationResult =
	| { readonly ok: true; readonly workspace: TenantWorkspaceRecord }
	| { readonly ok: false; readonly error: TenantWorkspaceMutationError }

/** Persisted named API key record scoped to a workspace. */
export type TenantNamedApiKeyRecord = {
	readonly id: string
	readonly status: "active" | "archived"
	readonly name: string
	readonly hint: string
	readonly secret_hash: string
	readonly workspace_id: string
	readonly created_at: number
	readonly archived_at: number
}

/** Cursor-paginated page of named workspace API keys. */
export type TenantNamedApiKeyPage = {
	readonly data: ReadonlyArray<TenantNamedApiKeyRecord>
	readonly next_cursor: string | null
}

/** Current tamper-evident hash chain head for a workspace's audit log. */
export type TenantAuditChainHeadRecord = {
	readonly workspace_id: string
	readonly sequence: number
	readonly head_hash: string
	readonly last_record_id: string
	readonly updated_at: number
	readonly pruned_through_sequence: number
	readonly pruned_head_hash: string
}

/** Input payload for atomically appending an entry to a workspace's audit hash chain. */
export type TenantAuditChainAppendInput = {
	readonly id: string
	readonly workspace_id: string
	readonly expected_sequence: number
	readonly action: string
	readonly actor_id: string
	readonly resource_id: string
	readonly detail_json: string
	readonly previous_head_hash: string
	readonly content_hash: string
	readonly head_hash: string
	readonly redaction_target_record_id: string
	readonly redaction_original_hash: string
	readonly redaction_replacement_hash: string
	readonly occurred_at_ms: number
}

/** Compare-and-swap result of appending a row to the workspace audit hash chain. */
export type TenantAuditChainAppendResult =
	| { readonly ok: true; readonly sequence: number; readonly head_hash: string }
	| { readonly ok: false; readonly actual_sequence: number }

/** Resource granularity at which a workspace budget is scoped. */
export type TenantWorkspaceBudgetScopeKind = "workspace" | "agent" | "session"
/** Usage metric measured by a workspace budget. */
export type TenantWorkspaceBudgetMetric = "total_spend_micro_usd" | "total_tokens"
/** Reset cadence for a workspace budget accounting window. */
export type TenantWorkspaceBudgetWindowKind = "daily" | "monthly" | "lifetime"
/** Enforcement action taken when a workspace budget reaches its limit. */
export type TenantWorkspaceBudgetAction = "alert" | "block"
/** Lifecycle status of a workspace budget. */
export type TenantWorkspaceBudgetStatus = "active" | "paused" | "archived"

/** Input for atomically debiting matching active workspace budgets and checking runaway thresholds. */
export interface TenantSettleWorkspaceBudgetsInput {
	readonly workspace_id: string
	readonly agent_id: string
	readonly session_id: string
	readonly request_id: string
	readonly total_tokens: number
	readonly cost_micro_usd: number
	readonly record_spend: boolean
	readonly check_runaway: boolean
	readonly max_count: number
	readonly now_ms: number
}

/** A budget's spend reached its soft or hard limit in a window; it is told once per window and limit. */
export interface TenantBudgetAlert {
	readonly budget_id: string
	readonly event_type: "budget.threshold_reached" | "budget.exceeded"
	readonly period_key: string
	readonly limit_units: number
	readonly occurred_at: number
}

/** Result of atomically debiting matching active workspace budgets and evaluating runaway abort. */
export interface TenantSettleWorkspaceBudgetsResult {
	readonly recorded_budget_ids: ReadonlyArray<string>
	readonly runaway: boolean
	/** The alerts this request's debit raised, also when the debit was already recorded. */
	readonly alerts: ReadonlyArray<TenantBudgetAlert>
}

/** Persisted workspace budget policy and current-period spend counter row. */
export type TenantWorkspaceBudgetRecord = {
	readonly id: string
	readonly workspace_id: string
	readonly status: TenantWorkspaceBudgetStatus
	readonly name: string
	readonly scope_kind: TenantWorkspaceBudgetScopeKind
	readonly scope_resource_id: string
	readonly metric: TenantWorkspaceBudgetMetric
	readonly window_kind: TenantWorkspaceBudgetWindowKind
	readonly soft_limit: number
	readonly hard_limit: number
	readonly action: TenantWorkspaceBudgetAction
	readonly period_key: string
	readonly period_order: number
	readonly spent_units: number
	readonly created_at: number
	readonly updated_at: number
	readonly archived_at: number
}

/** Cursor-paginated page of workspace budget records. */
export type TenantWorkspaceBudgetPage = {
	readonly data: ReadonlyArray<TenantWorkspaceBudgetRecord>
	readonly next_cursor: string | null
}

/** Outcome of creating, updating, or archiving a workspace budget. */
export type TenantBudgetMutationResult =
	| { readonly ok: true; readonly budget: TenantWorkspaceBudgetRecord }
	| { readonly ok: false; readonly error: "not_found" | "archived" | "already_exists" | "invalid" }

/** Target scope of a tenant erasure job. */
export type TenantErasureScopeKind = "session" | "workspace"
/** Active execution stage of a multi-phase erasure job. */
export type TenantErasureStage = "fencing" | "purging_objects" | "purging_storage" | "purging_index"
/** Lifecycle status of an erasure job from pending through completion or block. */
export type TenantErasureStatus = "pending" | TenantErasureStage | "completed" | "blocked"

/** Persisted erasure job tracking purge progress for a session or workspace. */
export type TenantErasureJobRecord = {
	readonly id: string
	readonly workspace_id: string
	readonly scope_kind: TenantErasureScopeKind
	readonly target_session_id: string
	readonly status: TenantErasureStatus
	readonly objects_purged: number
	readonly storage_purged: number
	readonly index_purged: number
	readonly blocked_reason: string
	readonly attempts: number
	readonly created_at: number
	readonly updated_at: number
	readonly completed_at: number
}

/** Cursor-paginated page of erasure job records. */
export type TenantErasureJobPage = {
	readonly data: ReadonlyArray<TenantErasureJobRecord>
	readonly next_cursor: string | null
}

/** Outcome of creating, advancing, or retrying an erasure job. */
export type TenantErasureMutationResult =
	| { readonly ok: true; readonly job: TenantErasureJobRecord }
	| {
			readonly ok: false
			readonly error: "not_found" | "already_exists" | "invalid" | "completed" | "not_retryable"
	  }

/** Operational status of a workspace webhook endpoint. */
export type TenantWebhookStatus =
	| "active"
	| "paused"
	| "disabled_redirect"
	| "disabled_sustained_failure"
	| "deleted"

/** Delivery outcome classification recorded against a webhook endpoint. */
export type TenantWebhookOutcomeKind = "delivered" | "redirect" | "failed"

/** Persisted webhook endpoint configuration, secret revision state, and failure counters. */
export type TenantWebhookEndpointRecord = {
	readonly id: string
	readonly workspace_id: string
	readonly status: TenantWebhookStatus
	readonly url: string
	readonly description: string
	readonly event_types: string
	readonly definition_revision: number
	readonly secret_revision: number
	readonly secret_salt: string
	readonly previous_secret_revision: number
	readonly previous_secret_salt: string
	readonly previous_secret_expires_at: number
	readonly failure_window_started_at: number
	readonly last_failure_at: number
	readonly consecutive_failures: number
	readonly created_at: number
	readonly updated_at: number
}

/** Historical revision entry tracking webhook subscription activation and subscribed event types. */
export type TenantWebhookSubscriptionEntry = {
	readonly seq: number
	readonly webhook_id: string
	readonly definition_revision: number
	readonly occurred_at: number
	readonly active: boolean
	readonly event_types: string
}

/** Cursor-paginated page of webhook endpoint records. */
export type TenantWebhookPage = {
	readonly data: ReadonlyArray<TenantWebhookEndpointRecord>
	readonly next_cursor: string | null
}

/** Result of creating a webhook endpoint with idempotency and validation feedback. */
export type TenantWebhookCreateResult =
	| {
			readonly ok: true
			readonly webhook: TenantWebhookEndpointRecord
			readonly created: boolean
	  }
	| { readonly ok: false; readonly error: "idempotency_reused" | "already_exists" | "invalid_url" }

/** Outcome of updating, pausing, resuming, or deleting a webhook endpoint. */
export type TenantWebhookMutationResult =
	| { readonly ok: true; readonly webhook: TenantWebhookEndpointRecord }
	| { readonly ok: false; readonly error: "not_found" | "deleted" | "invalid_url" }

/** Outcome of rotating a webhook endpoint signing secret and starting its grace window. */
export type TenantWebhookRotateResult =
	| {
			readonly ok: true
			readonly webhook: TenantWebhookEndpointRecord
			readonly rotated_revision: number
			readonly rotated_salt: string
			readonly rotated_previous_expires_at: number
	  }
	| {
			readonly ok: false
			readonly error: "not_found" | "deleted" | "idempotency_reused" | "rotation_in_progress"
			readonly previous_secret_expires_at?: number
	  }

const normalizeSearchKey = (text: string): string =>
	text.trim().toWellFormed().replaceAll("\0", "\uFFFD").normalize().toUpperCase()

const escapeLike = (text: string): string => `%${text.replaceAll(/[!%_]/gu, "!$&")}%`

const formatPositionCursor = (createdAt: number, id: string): string => `${createdAt}:${id}`

const parsePositionCursor = (
	cursor: string | undefined,
): { readonly created_at: number; readonly id: string } | null => {
	if (cursor === undefined || cursor.length === 0) {
		return null
	}
	const sep = cursor.indexOf(":")
	if (sep <= 0) {
		return null
	}
	const created_at = Number(cursor.slice(0, sep))
	const id = cursor.slice(sep + 1)
	if (!Number.isSafeInteger(created_at) || id.length === 0) {
		return null
	}
	return { created_at, id }
}

const clampPageLimit = (limit: number | undefined, fallback = 50, max = 200): number =>
	Math.max(1, Math.min(max, Math.floor(limit ?? fallback)))

/** Computes the UTC period key (`YYYY-MM-DD`, `YYYY-MM`, or `lifetime`) for a budget window. */
export const computeBudgetPeriodKey = (
	windowKind: TenantWorkspaceBudgetWindowKind,
	nowMs: number,
): string => {
	if (windowKind === "lifetime") {
		return "lifetime"
	}
	const iso = new Date(nowMs).toISOString()
	return windowKind === "daily" ? iso.slice(0, 10) : iso.slice(0, 7)
}

/** Converts a calendar budget period key into a monotonically comparable numeric sort order. */
export const computeCalendarPeriodOrder = (key: string): number => {
	if (!/^[0-9]{4}-[0-9]{2}(?:-[0-9]{2})?$/u.test(key)) {
		return 0
	}
	const digits = key.replaceAll("-", "")
	return Number(digits.length === 6 ? `${digits}00` : digits)
}

const decodeRequestsPerMinute = (value: number): WorkspaceRequestsPerMinute =>
	WORKSPACE_REQUESTS_PER_MINUTE.find((tier) => tier === value) ??
	DEFAULT_WORKSPACE_REQUESTS_PER_MINUTE

const decodeWorkspace = (row: SqlRow): TenantWorkspaceRecord => {
	const rawStatus = rowString(row, "status")
	const status: WorkspaceStatusValue =
		rawStatus === "archived" || rawStatus === "erasing" || rawStatus === "erased"
			? rawStatus
			: "active"
	return {
		id: rowString(row, "id"),
		status,
		name: rowString(row, "name"),
		description: rowString(row, "description"),
		metadata_json: rowString(row, "metadata_json"),
		is_default: rowNumber(row, "is_default") !== 0,
		paused: rowString(row, "admission") === "paused",
		admission_reason: rowString(row, "admission_reason"),
		admission_changed_at: rowNumber(row, "admission_changed_at"),
		stop_requested_at: rowNumber(row, "stop_requested_at"),
		stop_completed_at: rowNumber(row, "stop_completed_at"),
		requests_per_minute: decodeRequestsPerMinute(rowNumber(row, "requests_per_minute")),
		max_running_sessions: rowNumber(row, "max_running_sessions"),
		revision: rowNumber(row, "revision"),
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
		archived_at: rowNumber(row, "archived_at"),
	}
}

const decodeNamedApiKey = (row: SqlRow): TenantNamedApiKeyRecord => ({
	id: rowString(row, "id"),
	status: rowString(row, "status") === "archived" ? "archived" : "active",
	name: rowString(row, "name"),
	hint: rowString(row, "hint"),
	secret_hash: rowString(row, "secret_hash"),
	workspace_id: rowString(row, "workspace_id"),
	created_at: rowNumber(row, "created_at"),
	archived_at: rowNumber(row, "archived_at"),
})

const decodeBudgetAlert = (row: SqlRow): TenantBudgetAlert => ({
	budget_id: rowString(row, "budget_id"),
	event_type:
		rowString(row, "event_type") === "budget.exceeded"
			? "budget.exceeded"
			: "budget.threshold_reached",
	period_key: rowString(row, "period_key"),
	limit_units: rowNumber(row, "limit_units"),
	occurred_at: rowNumber(row, "occurred_at"),
})

const decodeWorkspaceBudget = (row: SqlRow): TenantWorkspaceBudgetRecord => {
	const rawScope = rowString(row, "scope_kind")
	const rawMetric = rowString(row, "metric")
	const rawWindow = rowString(row, "window_kind")
	const rawAction = rowString(row, "action")
	const rawStatus = rowString(row, "status")
	return {
		id: rowString(row, "id"),
		workspace_id: rowString(row, "workspace_id"),
		status: rawStatus === "paused" || rawStatus === "archived" ? rawStatus : "active",
		name: rowString(row, "name"),
		scope_kind: rawScope === "agent" || rawScope === "session" ? rawScope : "workspace",
		scope_resource_id: rowString(row, "scope_resource_id"),
		metric: rawMetric === "total_tokens" ? "total_tokens" : "total_spend_micro_usd",
		window_kind: rawWindow === "daily" || rawWindow === "lifetime" ? rawWindow : "monthly",
		soft_limit: rowNumber(row, "soft_limit"),
		hard_limit: rowNumber(row, "hard_limit"),
		action: rawAction === "block" ? "block" : "alert",
		period_key: rowString(row, "period_key"),
		period_order: rowNumber(row, "period_order"),
		spent_units: rowNumber(row, "spent_units"),
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
		archived_at: rowNumber(row, "archived_at"),
	}
}

const decodeErasureJob = (row: SqlRow): TenantErasureJobRecord => {
	const rawScope = rowString(row, "scope_kind")
	const rawStatus = rowString(row, "status")
	const status: TenantErasureStatus =
		rawStatus === "fencing" ||
		rawStatus === "purging_objects" ||
		rawStatus === "purging_storage" ||
		rawStatus === "purging_index" ||
		rawStatus === "completed" ||
		rawStatus === "blocked"
			? rawStatus
			: "pending"
	return {
		id: rowString(row, "id"),
		workspace_id: rowString(row, "workspace_id"),
		scope_kind: rawScope === "workspace" ? "workspace" : "session",
		target_session_id: rowString(row, "target_session_id"),
		status,
		objects_purged: rowNumber(row, "objects_purged"),
		storage_purged: rowNumber(row, "storage_purged"),
		index_purged: rowNumber(row, "index_purged"),
		blocked_reason: rowString(row, "blocked_reason"),
		attempts: rowNumber(row, "attempts"),
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
		completed_at: rowNumber(row, "completed_at"),
	}
}

const decodeWebhookStatus = (raw: string): TenantWebhookStatus =>
	raw === "paused" ||
	raw === "disabled_redirect" ||
	raw === "disabled_sustained_failure" ||
	raw === "deleted"
		? raw
		: "active"

const decodeWebhookEndpoint = (row: SqlRow): TenantWebhookEndpointRecord => ({
	id: rowString(row, "id"),
	workspace_id: rowString(row, "workspace_id"),
	status: decodeWebhookStatus(rowString(row, "status")),
	url: rowString(row, "url"),
	description: rowString(row, "description"),
	event_types: rowString(row, "event_types"),
	definition_revision: rowNumber(row, "definition_revision"),
	secret_revision: rowNumber(row, "secret_revision"),
	secret_salt: rowString(row, "secret_salt"),
	previous_secret_revision: rowNumber(row, "previous_secret_revision"),
	previous_secret_salt: rowString(row, "previous_secret_salt"),
	previous_secret_expires_at: rowNumber(row, "previous_secret_expires_at"),
	failure_window_started_at: rowNumber(row, "failure_window_started_at"),
	last_failure_at: rowNumber(row, "last_failure_at"),
	consecutive_failures: rowNumber(row, "consecutive_failures"),
	created_at: rowNumber(row, "created_at"),
	updated_at: rowNumber(row, "updated_at"),
})

const decodeWebhookSubscriptionEntry = (row: SqlRow): TenantWebhookSubscriptionEntry => ({
	seq: rowNumber(row, "seq"),
	webhook_id: rowString(row, "webhook_id"),
	definition_revision: rowNumber(row, "definition_revision"),
	occurred_at: rowNumber(row, "occurred_at"),
	active: rowNumber(row, "active") !== 0,
	event_types: rowString(row, "event_types"),
})

const parseSavedRotation = (
	raw: string,
): {
	readonly rotated_revision: number
	readonly rotated_salt: string
	readonly rotated_previous_expires_at: number
} | null => {
	const value: unknown = JSON.parse(raw)
	if (typeof value !== "object" || value === null) {
		return null
	}
	const rev = "rotated_revision" in value ? value.rotated_revision : undefined
	const salt = "rotated_salt" in value ? value.rotated_salt : undefined
	const expires =
		"rotated_previous_expires_at" in value ? value.rotated_previous_expires_at : undefined
	if (typeof rev !== "number" || typeof salt !== "string" || typeof expires !== "number") {
		return null
	}
	return {
		rotated_revision: rev,
		rotated_salt: salt,
		rotated_previous_expires_at: expires,
	}
}

const APPLIES_TO_SCOPE =
	"AND (scope_kind = 'workspace' OR (scope_kind = 'agent' AND scope_resource_id = ?) OR (scope_kind = 'session' AND scope_resource_id = ?))"

const shouldAbortRunaway = (settled: number, limit: number): boolean =>
	limit <= 0 ? settled > 0 : settled >= limit * RUNAWAY_BUDGET_ABORT_MULTIPLIER

/** Creates the SQLite store for workspaces, named API keys, audit heads, budgets, erasures, and webhooks. */
export const makeTenantControlPlaneStore = (sql: DoSql, now: () => number = Date.now) => {
	// =========================================================================
	// 1. Workspaces (stored in directory TenantDO(ws_default))
	// =========================================================================
	const getWorkspace = (id: string): TenantWorkspaceRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, status, name, description, metadata_json, is_default, admission, admission_reason, admission_changed_at, stop_requested_at, stop_completed_at, requests_per_minute, max_running_sessions, revision, created_at, updated_at, archived_at FROM workspaces WHERE id = ?",
			id,
		)
		return row === undefined ? null : decodeWorkspace(row)
	}

	const ensureDefaultWorkspace = (nowMs?: number): TenantWorkspaceRecord => {
		const existing = getWorkspace(DEFAULT_WORKSPACE_ID_VALUE)
		if (existing !== null) {
			return existing
		}
		const ts = nowMs ?? now()
		sql.exec(
			`INSERT INTO workspaces (id, status, name, name_search, description, metadata_json, is_default, revision, created_at, updated_at, archived_at)
			 VALUES (?, 'active', ?, ?, '', '{}', 1, 1, ?, ?, 0)
			 ON CONFLICT(id) DO NOTHING`,
			DEFAULT_WORKSPACE_ID_VALUE,
			DEFAULT_WORKSPACE_NAME_VALUE,
			normalizeSearchKey(DEFAULT_WORKSPACE_NAME_VALUE),
			ts,
			ts,
		)
		const created = getWorkspace(DEFAULT_WORKSPACE_ID_VALUE)
		if (created === null) {
			throw new Error("Default workspace missing after insert")
		}
		return created
	}

	const createWorkspace = (input: {
		readonly id: string
		readonly name: string
		readonly description: string
		readonly metadata_json: string
		readonly idempotency_key_hash?: string
		readonly fingerprint?: string
		readonly now_ms?: number
	}): TenantWorkspaceCreateResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			if (input.idempotency_key_hash !== undefined && input.fingerprint !== undefined) {
				const existingClaim = sqlOne(
					sql,
					"SELECT fingerprint, resource_id FROM idempotency_keys WHERE scope = 'workspace.create' AND key_hash = ?",
					input.idempotency_key_hash,
				)
				if (existingClaim !== undefined) {
					if (rowString(existingClaim, "fingerprint") !== input.fingerprint) {
						return { ok: false as const, error: "idempotency_reused" as const }
					}
					const ws = getWorkspace(rowString(existingClaim, "resource_id"))
					if (ws === null) {
						return { ok: false as const, error: "idempotency_reused" as const }
					}
					return { ok: true as const, workspace: ws, created: false }
				}
			}
			const existing = getWorkspace(input.id)
			if (existing !== null) {
				return { ok: false as const, error: "already_exists" as const }
			}
			const isDefault = input.id === DEFAULT_WORKSPACE_ID_VALUE ? 1 : 0
			sql.exec(
				`INSERT INTO workspaces (id, status, name, name_search, description, metadata_json, is_default, revision, created_at, updated_at, archived_at)
				 VALUES (?, 'active', ?, ?, ?, ?, ?, 1, ?, ?, 0)`,
				input.id,
				input.name,
				normalizeSearchKey(input.name),
				input.description,
				input.metadata_json,
				isDefault,
				ts,
				ts,
			)
			if (input.idempotency_key_hash !== undefined && input.fingerprint !== undefined) {
				sql.exec(
					"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES ('workspace.create', ?, ?, ?, '{}', ?)",
					input.idempotency_key_hash,
					input.fingerprint,
					input.id,
					ts,
				)
			}
			return {
				ok: true as const,
				created: true,
				workspace: {
					id: input.id,
					status: "active",
					name: input.name,
					description: input.description,
					metadata_json: input.metadata_json,
					is_default: isDefault !== 0,
					paused: false,
					admission_reason: "",
					admission_changed_at: 0,
					stop_requested_at: 0,
					stop_completed_at: 0,
					requests_per_minute: DEFAULT_WORKSPACE_REQUESTS_PER_MINUTE,
					max_running_sessions: DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS,
					revision: 1,
					created_at: ts,
					updated_at: ts,
					archived_at: 0,
				},
			}
		})
	}

	const updateWorkspace = (input: {
		readonly id: string
		readonly name: string | null
		readonly description: string | null
		readonly metadata_json: string | null
		readonly admission?: { readonly paused: boolean; readonly reason: string }
		readonly limits?: {
			readonly requests_per_minute?: WorkspaceRequestsPerMinute
			readonly max_running_sessions?: number
		}
		readonly now_ms?: number
	}): TenantWorkspaceMutationResult =>
		sql.transaction(() => {
			const existing =
				input.id === DEFAULT_WORKSPACE_ID_VALUE
					? ensureDefaultWorkspace(input.now_ms)
					: getWorkspace(input.id)
			if (existing === null || existing.status === "erased") {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "erasing") {
				return { ok: false as const, error: "erasing" as const }
			}
			if (existing.status === "archived") {
				return { ok: false as const, error: "archived" as const }
			}
			const nextName = input.name ?? existing.name
			const nextDescription = input.description ?? existing.description
			const nextMetadata = input.metadata_json ?? existing.metadata_json
			const paused = input.admission?.paused ?? existing.paused
			const reason = input.admission?.reason ?? existing.admission_reason
			const admitted = paused === existing.paused && reason === existing.admission_reason
			const requestsPerMinute = input.limits?.requests_per_minute ?? existing.requests_per_minute
			const maxRunningSessions = input.limits?.max_running_sessions ?? existing.max_running_sessions
			if (
				nextName === existing.name &&
				nextDescription === existing.description &&
				nextMetadata === existing.metadata_json &&
				admitted &&
				requestsPerMinute === existing.requests_per_minute &&
				maxRunningSessions === existing.max_running_sessions
			) {
				return { ok: true as const, workspace: existing }
			}
			const ts = input.now_ms ?? now()
			const admissionChangedAt = admitted ? existing.admission_changed_at : ts
			const stopRequestedAt = paused ? existing.stop_requested_at : 0
			const stopCompletedAt = paused ? existing.stop_completed_at : 0
			const nextRevision = existing.revision + 1
			sql.exec(
				"UPDATE workspaces SET name = ?, name_search = ?, description = ?, metadata_json = ?, admission = ?, admission_reason = ?, admission_changed_at = ?, stop_requested_at = ?, stop_completed_at = ?, requests_per_minute = ?, max_running_sessions = ?, revision = ?, updated_at = ? WHERE id = ?",
				nextName,
				normalizeSearchKey(nextName),
				nextDescription,
				nextMetadata,
				paused ? "paused" : "",
				reason,
				admissionChangedAt,
				stopRequestedAt,
				stopCompletedAt,
				requestsPerMinute,
				maxRunningSessions,
				nextRevision,
				ts,
				input.id,
			)
			return {
				ok: true as const,
				workspace: {
					...existing,
					name: nextName,
					description: nextDescription,
					metadata_json: nextMetadata,
					paused,
					admission_reason: reason,
					admission_changed_at: admissionChangedAt,
					stop_requested_at: stopRequestedAt,
					stop_completed_at: stopCompletedAt,
					requests_per_minute: requestsPerMinute,
					max_running_sessions: maxRunningSessions,
					revision: nextRevision,
					updated_at: ts,
				},
			}
		})

	const archiveWorkspace = (id: string, nowMs?: number): TenantWorkspaceMutationResult =>
		sql.transaction(() => {
			const existing =
				id === DEFAULT_WORKSPACE_ID_VALUE ? ensureDefaultWorkspace(nowMs) : getWorkspace(id)
			if (existing === null || existing.status === "erased") {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "erasing") {
				return { ok: false as const, error: "erasing" as const }
			}
			if (existing.is_default) {
				return { ok: false as const, error: "default_protected" as const }
			}
			if (existing.status === "archived") {
				return { ok: true as const, workspace: existing }
			}
			const ts = nowMs ?? now()
			const nextRevision = existing.revision + 1
			sql.exec(
				"UPDATE workspaces SET status = 'archived', revision = ?, updated_at = ?, archived_at = ? WHERE id = ?",
				nextRevision,
				ts,
				ts,
				id,
			)
			return {
				ok: true as const,
				workspace: {
					...existing,
					status: "archived",
					revision: nextRevision,
					updated_at: ts,
					archived_at: ts,
				},
			}
		})

	const restoreWorkspace = (id: string, nowMs?: number): TenantWorkspaceMutationResult =>
		sql.transaction(() => {
			const existing =
				id === DEFAULT_WORKSPACE_ID_VALUE ? ensureDefaultWorkspace(nowMs) : getWorkspace(id)
			if (existing === null || existing.status === "erased") {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "erasing") {
				return { ok: false as const, error: "erasing" as const }
			}
			if (existing.status === "active") {
				return { ok: true as const, workspace: existing }
			}
			const ts = nowMs ?? now()
			const nextRevision = existing.revision + 1
			sql.exec(
				"UPDATE workspaces SET status = 'active', revision = ?, updated_at = ?, archived_at = 0 WHERE id = ?",
				nextRevision,
				ts,
				id,
			)
			return {
				ok: true as const,
				workspace: {
					...existing,
					status: "active",
					revision: nextRevision,
					updated_at: ts,
					archived_at: 0,
				},
			}
		})

	const beginWorkspaceStop = (id: string, nowMs?: number): TenantWorkspaceMutationResult =>
		sql.transaction(() => {
			const existing =
				id === DEFAULT_WORKSPACE_ID_VALUE ? ensureDefaultWorkspace(nowMs) : getWorkspace(id)
			if (existing === null || existing.status === "erased") {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "erasing") {
				return { ok: false as const, error: "erasing" as const }
			}
			if (!existing.paused) {
				return { ok: false as const, error: "not_paused" as const }
			}
			if (existing.stop_requested_at !== 0 && existing.stop_completed_at === 0) {
				return { ok: true as const, workspace: existing }
			}
			const ts = Math.max(nowMs ?? now(), existing.stop_requested_at + 1)
			sql.exec(
				"UPDATE workspaces SET stop_requested_at = ?, stop_completed_at = 0, updated_at = ? WHERE id = ?",
				ts,
				ts,
				id,
			)
			return {
				ok: true as const,
				workspace: { ...existing, stop_requested_at: ts, stop_completed_at: 0, updated_at: ts },
			}
		})

	const completeWorkspaceStop = (id: string, requestedAt: number, nowMs?: number): boolean =>
		sqlAll(
			sql,
			"UPDATE workspaces SET stop_completed_at = ?, updated_at = ? WHERE id = ? AND stop_requested_at = ? AND stop_completed_at = 0 RETURNING 1",
			nowMs ?? now(),
			nowMs ?? now(),
			id,
			requestedAt,
		).length > 0

	const beginWorkspaceErasure = (
		id: string,
		allowDefault = false,
		nowMs?: number,
	): TenantWorkspaceMutationResult =>
		sql.transaction(() => {
			const existing =
				id === DEFAULT_WORKSPACE_ID_VALUE ? ensureDefaultWorkspace(nowMs) : getWorkspace(id)
			if (existing === null || existing.status === "erased") {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.is_default && !allowDefault) {
				return { ok: false as const, error: "default_protected" as const }
			}
			if (existing.status === "erasing") {
				return { ok: true as const, workspace: existing }
			}
			const ts = nowMs ?? now()
			const nextRevision = existing.revision + 1
			sql.exec(
				"UPDATE workspaces SET status = 'erasing', revision = ?, updated_at = ? WHERE id = ?",
				nextRevision,
				ts,
				id,
			)
			return {
				ok: true as const,
				workspace: {
					...existing,
					status: "erasing",
					revision: nextRevision,
					updated_at: ts,
				},
			}
		})

	const completeWorkspaceErasure = (id: string, nowMs?: number): TenantWorkspaceMutationResult =>
		sql.transaction(() => {
			const existing = getWorkspace(id)
			if (existing === null) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "erased") {
				return { ok: true as const, workspace: existing }
			}
			if (existing.status !== "erasing") {
				return { ok: false as const, error: "not_found" as const }
			}
			const ts = nowMs ?? now()
			const nextRevision = existing.revision + 1
			sql.exec(
				"UPDATE workspaces SET status = 'erased', name = '', name_search = '', description = '', metadata_json = '{}', revision = ?, updated_at = ? WHERE id = ?",
				nextRevision,
				ts,
				id,
			)
			return {
				ok: true as const,
				workspace: {
					...existing,
					status: "erased",
					name: "",
					description: "",
					metadata_json: "{}",
					revision: nextRevision,
					updated_at: ts,
				},
			}
		})

	const listWorkspaces = (options?: {
		readonly include_archived?: boolean
		readonly name_contains?: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
		readonly now_ms?: number
	}): TenantWorkspacePage => {
		ensureDefaultWorkspace(options?.now_ms)
		const order = options?.order ?? "desc"
		const limit = clampPageLimit(options?.limit)
		const cur = parsePositionCursor(options?.cursor)
		const clauses: Array<string> = [
			options?.include_archived === true
				? "status IN ('active', 'archived', 'erasing')"
				: "status IN ('active', 'erasing')",
		]
		const bindings: Array<SqlBinding> = []
		if (options?.name_contains !== undefined && options.name_contains.length > 0) {
			clauses.push("name_search LIKE ? ESCAPE '!'")
			bindings.push(escapeLike(normalizeSearchKey(options.name_contains)))
		}
		if (cur !== null) {
			const op = order === "asc" ? ">" : "<"
			clauses.push(`(created_at ${op} ? OR (created_at = ? AND id ${op} ?))`)
			bindings.push(cur.created_at, cur.created_at, cur.id)
		}
		const sqlOrder = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT id, status, name, description, metadata_json, is_default, admission, admission_reason, admission_changed_at, stop_requested_at, stop_completed_at, requests_per_minute, max_running_sessions, revision, created_at, updated_at, archived_at
			 FROM workspaces WHERE ${clauses.join(" AND ")}
			 ORDER BY created_at ${sqlOrder}, id ${sqlOrder} LIMIT ?`,
			...bindings,
		)
		const hasMore = rows.length > limit
		const data = rows.slice(0, limit).map(decodeWorkspace)
		const last = data.at(-1)
		return {
			data,
			next_cursor:
				hasMore && last !== undefined ? formatPositionCursor(last.created_at, last.id) : null,
		}
	}

	// =========================================================================
	// 2. Named API Keys (stored in directory TenantDO(ws_default))
	// =========================================================================
	const createNamedApiKey = (input: {
		readonly id: string
		readonly name: string
		readonly hint: string
		readonly secret_hash: string
		readonly workspace_id: string
		readonly now_ms?: number
	}): TenantNamedApiKeyRecord => {
		const ts = input.now_ms ?? now()
		sql.exec(
			`INSERT INTO named_api_keys (id, status, name, hint, secret_hash, workspace_id, created_at, archived_at)
			 VALUES (?, 'active', ?, ?, ?, ?, ?, 0)
			 ON CONFLICT(id) DO NOTHING`,
			input.id,
			input.name,
			input.hint,
			input.secret_hash,
			input.workspace_id,
			ts,
		)
		const created = getNamedApiKey(input.id)
		if (created === null) {
			throw new Error(`Named API key ${input.id} missing after insert`)
		}
		return created
	}

	const getNamedApiKey = (id: string): TenantNamedApiKeyRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, status, name, hint, secret_hash, workspace_id, created_at, archived_at FROM named_api_keys WHERE id = ?",
			id,
		)
		return row === undefined ? null : decodeNamedApiKey(row)
	}

	const getNamedApiKeyByHash = (secretHash: string): TenantNamedApiKeyRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, status, name, hint, secret_hash, workspace_id, created_at, archived_at FROM named_api_keys WHERE secret_hash = ?",
			secretHash,
		)
		return row === undefined ? null : decodeNamedApiKey(row)
	}

	const archiveNamedApiKey = (id: string, nowMs?: number): TenantNamedApiKeyRecord | null =>
		sql.transaction(() => {
			const existing = getNamedApiKey(id)
			if (existing === null) {
				return null
			}
			if (existing.status === "archived") {
				return existing
			}
			const ts = nowMs ?? now()
			sql.exec(
				"UPDATE named_api_keys SET status = 'archived', archived_at = ? WHERE id = ?",
				ts,
				id,
			)
			return { ...existing, status: "archived", archived_at: ts }
		})

	const listNamedApiKeys = (options?: {
		readonly include_archived?: boolean
		readonly workspace_id?: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}): TenantNamedApiKeyPage => {
		const order = options?.order ?? "desc"
		const limit = clampPageLimit(options?.limit)
		const cur = parsePositionCursor(options?.cursor)
		const clauses: Array<string> = []
		const bindings: Array<SqlBinding> = []
		if (options?.include_archived !== true) {
			clauses.push("status = 'active'")
		}
		if (options?.workspace_id !== undefined) {
			clauses.push("workspace_id = ?")
			bindings.push(options.workspace_id)
		}
		if (cur !== null) {
			const op = order === "asc" ? ">" : "<"
			clauses.push(`(created_at ${op} ? OR (created_at = ? AND id ${op} ?))`)
			bindings.push(cur.created_at, cur.created_at, cur.id)
		}
		const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`
		const sqlOrder = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT id, status, name, hint, secret_hash, workspace_id, created_at, archived_at
			 FROM named_api_keys ${where}
			 ORDER BY created_at ${sqlOrder}, id ${sqlOrder} LIMIT ?`,
			...bindings,
		)
		const hasMore = rows.length > limit
		const data = rows.slice(0, limit).map(decodeNamedApiKey)
		const last = data.at(-1)
		return {
			data,
			next_cursor:
				hasMore && last !== undefined ? formatPositionCursor(last.created_at, last.id) : null,
		}
	}

	// =========================================================================
	// 3. Tamper-Evident Audit Chain Head (co-located with audit_records)
	// =========================================================================
	const getAuditChainHead = (workspaceId: string): TenantAuditChainHeadRecord => {
		const row = sqlOne(
			sql,
			"SELECT workspace_id, sequence, head_hash, last_record_id, updated_at, pruned_through_sequence, pruned_head_hash FROM audit_chain_head WHERE workspace_id = ?",
			workspaceId,
		)
		if (row === undefined) {
			return {
				workspace_id: workspaceId,
				sequence: 0,
				head_hash: "",
				last_record_id: "",
				updated_at: 0,
				pruned_through_sequence: 0,
				pruned_head_hash: "",
			}
		}
		return {
			workspace_id: rowString(row, "workspace_id"),
			sequence: rowNumber(row, "sequence"),
			head_hash: rowString(row, "head_hash"),
			last_record_id: rowString(row, "last_record_id"),
			updated_at: rowNumber(row, "updated_at"),
			pruned_through_sequence: rowNumber(row, "pruned_through_sequence"),
			pruned_head_hash: rowString(row, "pruned_head_hash"),
		}
	}

	const appendAuditChainRecord = (
		input: TenantAuditChainAppendInput,
	): TenantAuditChainAppendResult =>
		sql.transaction(() => {
			const head = getAuditChainHead(input.workspace_id)
			if (head.sequence !== input.expected_sequence) {
				return { ok: false as const, actual_sequence: head.sequence }
			}
			const nextSequence = head.sequence + 1
			sql.exec(
				`INSERT INTO audit_records (
					id, workspace_id, sequence, action, actor_id, resource_id, detail_json,
					previous_head_hash, content_hash, head_hash,
					redaction_target_record_id, redaction_original_hash, redaction_replacement_hash,
					occurred_at_ms
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				input.id,
				input.workspace_id,
				nextSequence,
				input.action,
				input.actor_id,
				input.resource_id,
				input.detail_json,
				input.previous_head_hash,
				input.content_hash,
				input.head_hash,
				input.redaction_target_record_id,
				input.redaction_original_hash,
				input.redaction_replacement_hash,
				input.occurred_at_ms,
			)
			sql.exec(
				`INSERT INTO audit_chain_head (workspace_id, sequence, head_hash, last_record_id, updated_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(workspace_id) DO UPDATE SET
				   sequence = excluded.sequence,
				   head_hash = excluded.head_hash,
				   last_record_id = excluded.last_record_id,
				   updated_at = excluded.updated_at`,
				input.workspace_id,
				nextSequence,
				input.head_hash,
				input.id,
				input.occurred_at_ms,
			)
			return { ok: true as const, sequence: nextSequence, head_hash: input.head_hash }
		})

	// =========================================================================
	// 4. Workspace Budgets (per workspace TenantDO)
	// =========================================================================
	const getWorkspaceBudget = (id: string): TenantWorkspaceBudgetRecord | null => {
		const row = sqlOne(
			sql,
			`SELECT id, workspace_id, status, name, scope_kind, scope_resource_id, metric, window_kind,
			        soft_limit, hard_limit, action, period_key, period_order, spent_units, created_at, updated_at, archived_at
			 FROM workspace_budgets WHERE id = ?`,
			id,
		)
		return row === undefined ? null : decodeWorkspaceBudget(row)
	}

	const createWorkspaceBudget = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly scope_kind: TenantWorkspaceBudgetScopeKind
		readonly scope_resource_id: string
		readonly metric: TenantWorkspaceBudgetMetric
		readonly window_kind: TenantWorkspaceBudgetWindowKind
		readonly soft_limit: number
		readonly hard_limit: number
		readonly action: TenantWorkspaceBudgetAction
		readonly period_key: string
		readonly now_ms?: number
	}): TenantBudgetMutationResult =>
		sql.transaction(() => {
			if (getWorkspaceBudget(input.id) !== null) {
				return { ok: false as const, error: "already_exists" as const }
			}
			if (input.hard_limit < 1 || input.soft_limit < 0 || input.soft_limit > input.hard_limit) {
				return { ok: false as const, error: "invalid" as const }
			}
			const validScope =
				input.scope_kind === "workspace"
					? input.scope_resource_id === ""
					: input.scope_resource_id !== ""
			if (!validScope) {
				return { ok: false as const, error: "invalid" as const }
			}
			const ts = input.now_ms ?? now()
			const periodOrder = computeCalendarPeriodOrder(input.period_key)
			sql.exec(
				`INSERT INTO workspace_budgets (
					id, workspace_id, status, name, scope_kind, scope_resource_id, metric, window_kind,
					soft_limit, hard_limit, action, period_key, period_order, spent_units, created_at, updated_at, archived_at,
					active_since
				) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?)`,
				input.id,
				input.workspace_id,
				input.name,
				input.scope_kind,
				input.scope_resource_id,
				input.metric,
				input.window_kind,
				input.soft_limit,
				input.hard_limit,
				input.action,
				input.period_key,
				periodOrder,
				ts,
				ts,
				ts,
			)
			return {
				ok: true as const,
				budget: {
					id: input.id,
					workspace_id: input.workspace_id,
					status: "active",
					name: input.name,
					scope_kind: input.scope_kind,
					scope_resource_id: input.scope_resource_id,
					metric: input.metric,
					window_kind: input.window_kind,
					soft_limit: input.soft_limit,
					hard_limit: input.hard_limit,
					action: input.action,
					period_key: input.period_key,
					period_order: periodOrder,
					spent_units: 0,
					created_at: ts,
					updated_at: ts,
					archived_at: 0,
				},
			}
		})

	const updateWorkspaceBudget = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly soft_limit: number
		readonly hard_limit: number
		readonly action: TenantWorkspaceBudgetAction
		readonly now_ms?: number
	}): TenantBudgetMutationResult =>
		sql.transaction(() => {
			const existing = getWorkspaceBudget(input.id)
			if (existing === null || existing.workspace_id !== input.workspace_id) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { ok: false as const, error: "archived" as const }
			}
			if (input.hard_limit < 1 || input.soft_limit < 0 || input.soft_limit > input.hard_limit) {
				return { ok: false as const, error: "invalid" as const }
			}
			const ts = input.now_ms ?? now()
			sql.exec(
				"UPDATE workspace_budgets SET name = ?, soft_limit = ?, hard_limit = ?, action = ?, updated_at = ? WHERE id = ?",
				input.name,
				input.soft_limit,
				input.hard_limit,
				input.action,
				ts,
				input.id,
			)
			return {
				ok: true as const,
				budget: {
					...existing,
					name: input.name,
					soft_limit: input.soft_limit,
					hard_limit: input.hard_limit,
					action: input.action,
					updated_at: ts,
				},
			}
		})

	const pauseWorkspaceBudget = (
		id: string,
		workspaceId: string,
		nowMs?: number,
	): TenantBudgetMutationResult =>
		sql.transaction(() => {
			const existing = getWorkspaceBudget(id)
			if (existing === null || existing.workspace_id !== workspaceId) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { ok: false as const, error: "archived" as const }
			}
			if (existing.status === "paused") {
				return { ok: true as const, budget: existing }
			}
			const ts = nowMs ?? now()
			sql.exec(
				"UPDATE workspace_budgets SET status = 'paused', updated_at = ? WHERE id = ?",
				ts,
				id,
			)
			return { ok: true as const, budget: { ...existing, status: "paused", updated_at: ts } }
		})

	const resumeWorkspaceBudget = (
		id: string,
		workspaceId: string,
		nowMs?: number,
	): TenantBudgetMutationResult =>
		sql.transaction(() => {
			const existing = getWorkspaceBudget(id)
			if (existing === null || existing.workspace_id !== workspaceId) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { ok: false as const, error: "archived" as const }
			}
			if (existing.status === "active") {
				return { ok: true as const, budget: existing }
			}
			const ts = nowMs ?? now()
			sql.exec(
				"UPDATE workspace_budgets SET status = 'active', updated_at = ?, active_since = ? WHERE id = ?",
				ts,
				ts,
				id,
			)
			return { ok: true as const, budget: { ...existing, status: "active", updated_at: ts } }
		})

	const archiveWorkspaceBudget = (
		id: string,
		workspaceId: string,
		nowMs?: number,
	): TenantBudgetMutationResult =>
		sql.transaction(() => {
			const existing = getWorkspaceBudget(id)
			if (existing === null || existing.workspace_id !== workspaceId) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { ok: true as const, budget: existing }
			}
			const ts = nowMs ?? now()
			sql.exec(
				"UPDATE workspace_budgets SET status = 'archived', updated_at = ?, archived_at = ? WHERE id = ?",
				ts,
				ts,
				id,
			)
			sql.exec("DELETE FROM budget_spend_dedup WHERE budget_id = ?", id)
			sql.exec("DELETE FROM budget_alerts WHERE budget_id = ?", id)
			return {
				ok: true as const,
				budget: { ...existing, status: "archived", updated_at: ts, archived_at: ts },
			}
		})

	const listWorkspaceBudgets = (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}): TenantWorkspaceBudgetPage => {
		const order = options.order ?? "desc"
		const limit = clampPageLimit(options.limit)
		const cur = parsePositionCursor(options.cursor)
		const clauses: Array<string> = ["workspace_id = ?"]
		const bindings: Array<SqlBinding> = [options.workspace_id]
		if (options.include_archived !== true) {
			clauses.push("status IN ('active', 'paused')")
		}
		if (cur !== null) {
			const op = order === "asc" ? ">" : "<"
			clauses.push(`(created_at ${op} ? OR (created_at = ? AND id ${op} ?))`)
			bindings.push(cur.created_at, cur.created_at, cur.id)
		}
		const sqlOrder = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT id, workspace_id, status, name, scope_kind, scope_resource_id, metric, window_kind,
			        soft_limit, hard_limit, action, period_key, period_order, spent_units, created_at, updated_at, archived_at
			 FROM workspace_budgets WHERE ${clauses.join(" AND ")}
			 ORDER BY created_at ${sqlOrder}, id ${sqlOrder} LIMIT ?`,
			...bindings,
		)
		const hasMore = rows.length > limit
		const data = rows.slice(0, limit).map(decodeWorkspaceBudget)
		const last = data.at(-1)
		return {
			data,
			next_cursor:
				hasMore && last !== undefined ? formatPositionCursor(last.created_at, last.id) : null,
		}
	}

	const checkWorkspaceBudgetsThreshold = (
		input: {
			readonly workspace_id: string
			readonly agent_id: string
			readonly session_id: string
			readonly now_ms?: number
		},
		mode: "block" | "runaway",
	): WorkspaceBudgetAdmission => {
		const ts = input.now_ms ?? now()
		const rows = sqlAll(
			sql,
			`SELECT id, workspace_id, status, name, scope_kind, scope_resource_id, metric, window_kind,
			        soft_limit, hard_limit, action, period_key, period_order, spent_units, created_at, updated_at, archived_at
			 FROM workspace_budgets
			 WHERE workspace_id = ? AND status = 'active' AND action = 'block' ${APPLIES_TO_SCOPE}
			 ORDER BY created_at ASC, id ASC`,
			input.workspace_id,
			input.agent_id,
			input.session_id,
		)
		for (const row of rows) {
			const budget = decodeWorkspaceBudget(row)
			const currentPeriod = computeBudgetPeriodKey(budget.window_kind, ts)
			const effectiveSpent =
				budget.window_kind === "lifetime" || budget.period_key === currentPeriod
					? budget.spent_units
					: 0
			const hit =
				mode === "runaway"
					? shouldAbortRunaway(effectiveSpent, budget.hard_limit)
					: effectiveSpent >= budget.hard_limit
			if (hit) {
				return "blocked"
			}
		}
		return rows.length > 0 ? "guarded" : "open"
	}

	const settleWorkspaceBudgets = (
		input: TenantSettleWorkspaceBudgetsInput,
	): TenantSettleWorkspaceBudgetsResult => {
		if (!input.record_spend && !input.check_runaway) {
			return { recorded_budget_ids: [], runaway: false, alerts: [] }
		}
		const maxCount = clampPageLimit(input.max_count, 100, 200)
		const ts = input.now_ms
		return sql.transaction(() => {
			const rows = sqlAll(
				sql,
				`SELECT id, workspace_id, status, name, scope_kind, scope_resource_id, metric, window_kind,
				        soft_limit, hard_limit, action, period_key, period_order, spent_units, created_at, updated_at, archived_at,
				        active_since
				 FROM workspace_budgets
				 WHERE workspace_id = ? AND status = 'active' ${APPLIES_TO_SCOPE}
				 ORDER BY created_at ASC, id ASC LIMIT ?`,
				input.workspace_id,
				input.agent_id,
				input.session_id,
				maxCount,
			)
			const recordedIds: Array<string> = []
			let runaway = false
			for (const row of rows) {
				const budget = decodeWorkspaceBudget(row)
				const currentPeriod = computeBudgetPeriodKey(budget.window_kind, ts)
				let currentPeriodKey = budget.period_key
				let currentSpentUnits = budget.spent_units
				// A request settled before the budget was created or last resumed is not its spend.
				if (input.record_spend && rowNumber(row, "active_since") <= ts) {
					const delta = budget.metric === "total_tokens" ? input.total_tokens : input.cost_micro_usd
					if (delta > 0) {
						const already = sqlOne(
							sql,
							"SELECT 1 AS seen FROM budget_spend_dedup WHERE budget_id = ? AND request_id = ?",
							budget.id,
							input.request_id,
						)
						if (already === undefined) {
							const incomingOrder = computeCalendarPeriodOrder(currentPeriod)
							const currentOrder =
								budget.period_order > 0
									? budget.period_order
									: computeCalendarPeriodOrder(budget.period_key)
							const isStalePeriod =
								budget.window_kind !== "lifetime" &&
								incomingOrder > 0 &&
								incomingOrder < currentOrder
							if (!isStalePeriod) {
								const resetPeriod =
									budget.window_kind !== "lifetime" && currentPeriod !== budget.period_key
								const nextPeriodKey = resetPeriod ? currentPeriod : budget.period_key
								const nextPeriodOrder = incomingOrder > 0 ? incomingOrder : currentOrder
								const nextSpent = resetPeriod ? delta : budget.spent_units + delta
								sql.exec(
									"INSERT INTO budget_spend_dedup (budget_id, request_id, recorded_at) VALUES (?, ?, ?)",
									budget.id,
									input.request_id,
									ts,
								)
								sql.exec(
									"UPDATE workspace_budgets SET period_key = ?, period_order = ?, spent_units = ?, updated_at = ? WHERE id = ?",
									nextPeriodKey,
									nextPeriodOrder,
									nextSpent,
									ts,
									budget.id,
								)
								if (resetPeriod) {
									sql.exec(
										"DELETE FROM budget_alerts WHERE budget_id = ? AND period_key != ?",
										budget.id,
										nextPeriodKey,
									)
								}
								for (const [eventType, limit] of [
									["budget.threshold_reached", budget.soft_limit],
									["budget.exceeded", budget.hard_limit],
								] as const) {
									if (limit > 0 && nextSpent >= limit) {
										sql.exec(
											"INSERT INTO budget_alerts (budget_id, period_key, event_type, limit_units, request_id, occurred_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
											budget.id,
											nextPeriodKey,
											eventType,
											limit,
											input.request_id,
											ts,
										)
									}
								}
								recordedIds.push(budget.id)
								currentPeriodKey = nextPeriodKey
								currentSpentUnits = nextSpent
							}
						}
					}
				}
				if (input.check_runaway && !runaway && budget.action === "block") {
					const effectiveSpent =
						budget.window_kind === "lifetime" || currentPeriodKey === currentPeriod
							? currentSpentUnits
							: 0
					if (shouldAbortRunaway(effectiveSpent, budget.hard_limit)) {
						runaway = true
					}
				}
			}
			const alerts = input.record_spend
				? sqlAll(
						sql,
						"SELECT budget_id, event_type, period_key, limit_units, occurred_at FROM budget_alerts WHERE request_id = ? ORDER BY budget_id, event_type",
						input.request_id,
					).map(decodeBudgetAlert)
				: []
			return { recorded_budget_ids: recordedIds, runaway, alerts }
		})
	}

	// =========================================================================
	// 5. Erasure Jobs (per workspace TenantDO)
	// =========================================================================
	const getErasureJob = (id: string): TenantErasureJobRecord | null => {
		const row = sqlOne(
			sql,
			`SELECT id, workspace_id, scope_kind, target_session_id, status, objects_purged, storage_purged, index_purged,
			        blocked_reason, attempts, created_at, updated_at, completed_at
			 FROM erasure_jobs_v2 WHERE id = ?`,
			id,
		)
		return row === undefined ? null : decodeErasureJob(row)
	}

	const openErasureJob = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly scope_kind: TenantErasureScopeKind
		readonly target_session_id: string
		readonly now_ms?: number
	}): TenantErasureMutationResult =>
		sql.transaction(() => {
			if (getErasureJob(input.id) !== null) {
				return { ok: false as const, error: "already_exists" as const }
			}
			const validScope =
				input.scope_kind === "session"
					? input.target_session_id !== ""
					: input.target_session_id === ""
			if (!validScope) {
				return { ok: false as const, error: "invalid" as const }
			}
			const ts = input.now_ms ?? now()
			sql.exec(
				`INSERT INTO erasure_jobs_v2 (
					id, workspace_id, scope_kind, target_session_id, status,
					objects_purged, storage_purged, index_purged, blocked_reason, attempts, created_at, updated_at, completed_at
				) VALUES (?, ?, ?, ?, 'pending', 0, 0, 0, '', 1, ?, ?, 0)`,
				input.id,
				input.workspace_id,
				input.scope_kind,
				input.target_session_id,
				ts,
				ts,
			)
			return {
				ok: true as const,
				job: {
					id: input.id,
					workspace_id: input.workspace_id,
					scope_kind: input.scope_kind,
					target_session_id: input.target_session_id,
					status: "pending",
					objects_purged: 0,
					storage_purged: 0,
					index_purged: 0,
					blocked_reason: "",
					attempts: 1,
					created_at: ts,
					updated_at: ts,
					completed_at: 0,
				},
			}
		})

	const advanceErasureJobStage = (input: {
		readonly id: string
		readonly stage: TenantErasureStage
		readonly objects_purged: number
		readonly storage_purged: number
		readonly index_purged: number
		readonly now_ms?: number
	}): TenantErasureMutationResult =>
		sql.transaction(() => {
			const existing = getErasureJob(input.id)
			if (existing === null) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "completed") {
				return { ok: false as const, error: "completed" as const }
			}
			const ts = input.now_ms ?? now()
			const objectsPurged = Math.max(existing.objects_purged, input.objects_purged)
			const storagePurged = Math.max(existing.storage_purged, input.storage_purged)
			const indexPurged = Math.max(existing.index_purged, input.index_purged)
			sql.exec(
				`UPDATE erasure_jobs_v2
				 SET status = ?, objects_purged = ?, storage_purged = ?, index_purged = ?, blocked_reason = '', updated_at = ?
				 WHERE id = ?`,
				input.stage,
				objectsPurged,
				storagePurged,
				indexPurged,
				ts,
				input.id,
			)
			return {
				ok: true as const,
				job: {
					...existing,
					status: input.stage,
					objects_purged: objectsPurged,
					storage_purged: storagePurged,
					index_purged: indexPurged,
					blocked_reason: "",
					updated_at: ts,
				},
			}
		})

	const markErasureJobBlocked = (input: {
		readonly id: string
		readonly reason: string
		readonly now_ms?: number
	}): TenantErasureMutationResult =>
		sql.transaction(() => {
			const existing = getErasureJob(input.id)
			if (existing === null) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "completed") {
				return { ok: false as const, error: "completed" as const }
			}
			const ts = input.now_ms ?? now()
			sql.exec(
				"UPDATE erasure_jobs_v2 SET status = 'blocked', blocked_reason = ?, updated_at = ? WHERE id = ?",
				input.reason,
				ts,
				input.id,
			)
			return {
				ok: true as const,
				job: { ...existing, status: "blocked", blocked_reason: input.reason, updated_at: ts },
			}
		})

	const retryErasureJob = (
		id: string,
		workspaceId: string,
		nowMs?: number,
	): TenantErasureMutationResult =>
		sql.transaction(() => {
			const existing = getErasureJob(id)
			if (existing === null || existing.workspace_id !== workspaceId) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status !== "blocked") {
				return { ok: false as const, error: "not_retryable" as const }
			}
			const ts = nowMs ?? now()
			const attempts = existing.attempts + 1
			sql.exec(
				"UPDATE erasure_jobs_v2 SET status = 'pending', blocked_reason = '', attempts = ?, updated_at = ? WHERE id = ?",
				attempts,
				ts,
				id,
			)
			return {
				ok: true as const,
				job: { ...existing, status: "pending", blocked_reason: "", attempts, updated_at: ts },
			}
		})

	const completeErasureJob = (input: {
		readonly id: string
		readonly objects_purged: number
		readonly storage_purged: number
		readonly index_purged: number
		readonly now_ms?: number
	}): TenantErasureMutationResult =>
		sql.transaction(() => {
			const existing = getErasureJob(input.id)
			if (existing === null) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "completed") {
				return { ok: true as const, job: existing }
			}
			const ts = input.now_ms ?? now()
			const objectsPurged = Math.max(existing.objects_purged, input.objects_purged)
			const storagePurged = Math.max(existing.storage_purged, input.storage_purged)
			const indexPurged = Math.max(existing.index_purged, input.index_purged)
			sql.exec(
				`UPDATE erasure_jobs_v2
				 SET status = 'completed', objects_purged = ?, storage_purged = ?, index_purged = ?, blocked_reason = '', updated_at = ?, completed_at = ?
				 WHERE id = ?`,
				objectsPurged,
				storagePurged,
				indexPurged,
				ts,
				ts,
				input.id,
			)
			return {
				ok: true as const,
				job: {
					...existing,
					status: "completed",
					objects_purged: objectsPurged,
					storage_purged: storagePurged,
					index_purged: indexPurged,
					blocked_reason: "",
					updated_at: ts,
					completed_at: ts,
				},
			}
		})

	const listErasureJobs = (options: {
		readonly workspace_id: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}): TenantErasureJobPage => {
		const order = options.order ?? "desc"
		const limit = clampPageLimit(options.limit)
		const cur = parsePositionCursor(options.cursor)
		const clauses: Array<string> = ["workspace_id = ?"]
		const bindings: Array<SqlBinding> = [options.workspace_id]
		if (cur !== null) {
			const op = order === "asc" ? ">" : "<"
			clauses.push(`(created_at ${op} ? OR (created_at = ? AND id ${op} ?))`)
			bindings.push(cur.created_at, cur.created_at, cur.id)
		}
		const sqlOrder = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT id, workspace_id, scope_kind, target_session_id, status, objects_purged, storage_purged, index_purged,
			        blocked_reason, attempts, created_at, updated_at, completed_at
			 FROM erasure_jobs_v2 WHERE ${clauses.join(" AND ")}
			 ORDER BY created_at ${sqlOrder}, id ${sqlOrder} LIMIT ?`,
			...bindings,
		)
		const hasMore = rows.length > limit
		const data = rows.slice(0, limit).map(decodeErasureJob)
		const last = data.at(-1)
		return {
			data,
			next_cursor:
				hasMore && last !== undefined ? formatPositionCursor(last.created_at, last.id) : null,
		}
	}

	// =========================================================================
	// 6. Webhooks + Atomic Subscription History + Directory
	// =========================================================================
	const recordSubscriptionHistory = (
		webhookId: string,
		definitionRevision: number,
		occurredAt: number,
		active: boolean,
		eventTypes: string,
	) => {
		sql.exec(
			"INSERT INTO webhook_subscription_history (webhook_id, definition_revision, occurred_at, active, event_types) VALUES (?, ?, ?, ?, ?)",
			webhookId,
			definitionRevision,
			occurredAt,
			active ? 1 : 0,
			eventTypes,
		)
	}

	const getWebhookEndpointRaw = (id: string): TenantWebhookEndpointRecord | null => {
		const row = sqlOne(
			sql,
			`SELECT id, workspace_id, status, url, description, event_types, definition_revision, secret_revision,
			        secret_salt, previous_secret_revision, previous_secret_salt, previous_secret_expires_at,
			        failure_window_started_at, last_failure_at, consecutive_failures, created_at, updated_at
			 FROM webhook_endpoints WHERE id = ?`,
			id,
		)
		return row === undefined ? null : decodeWebhookEndpoint(row)
	}

	const applyLazySecretExpiry = (
		record: TenantWebhookEndpointRecord,
		ts: number,
	): TenantWebhookEndpointRecord => {
		if (
			record.status !== "deleted" &&
			record.previous_secret_revision !== 0 &&
			record.previous_secret_expires_at > 0 &&
			record.previous_secret_expires_at <= ts
		) {
			sql.exec(
				`UPDATE webhook_endpoints
				 SET previous_secret_revision = 0, previous_secret_salt = '', previous_secret_expires_at = 0, updated_at = ?
				 WHERE id = ?`,
				ts,
				record.id,
			)
			return {
				...record,
				previous_secret_revision: 0,
				previous_secret_salt: "",
				previous_secret_expires_at: 0,
				updated_at: ts,
			}
		}
		return record
	}

	const registerWebhookDirectory = (webhookId: string, workspaceId: string): void => {
		sql.exec(
			"INSERT INTO webhook_directory (webhook_id, workspace_id) VALUES (?, ?) ON CONFLICT(webhook_id) DO UPDATE SET workspace_id = excluded.workspace_id",
			webhookId,
			workspaceId,
		)
	}

	const lookupWebhookWorkspace = (webhookId: string): string | null => {
		const row = sqlOne(
			sql,
			"SELECT workspace_id FROM webhook_directory WHERE webhook_id = ?",
			webhookId,
		)
		return row === undefined ? null : rowString(row, "workspace_id")
	}

	const getWebhookEndpoint = (id: string, nowMs?: number): TenantWebhookEndpointRecord | null => {
		const raw = getWebhookEndpointRaw(id)
		if (raw === null) {
			return null
		}
		return applyLazySecretExpiry(raw, nowMs ?? now())
	}

	const createWebhookEndpoint = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly url: string
		readonly description: string
		readonly event_types: string
		readonly secret_salt: string
		readonly idempotency_key_hash?: string
		readonly fingerprint?: string
		readonly now_ms?: number
	}): TenantWebhookCreateResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			if (input.idempotency_key_hash !== undefined && input.fingerprint !== undefined) {
				const existingClaim = sqlOne(
					sql,
					"SELECT fingerprint, resource_id FROM idempotency_keys WHERE scope = 'webhook.create' AND key_hash = ?",
					input.idempotency_key_hash,
				)
				if (existingClaim !== undefined) {
					if (rowString(existingClaim, "fingerprint") !== input.fingerprint) {
						return { ok: false as const, error: "idempotency_reused" as const }
					}
					const found = getWebhookEndpoint(rowString(existingClaim, "resource_id"), ts)
					if (found === null) {
						return { ok: false as const, error: "idempotency_reused" as const }
					}
					return { ok: true as const, webhook: found, created: false }
				}
			}
			if (getWebhookEndpointRaw(input.id) !== null) {
				return { ok: false as const, error: "already_exists" as const }
			}
			if (!input.url.startsWith("https://")) {
				return { ok: false as const, error: "invalid_url" as const }
			}
			sql.exec(
				`INSERT INTO webhook_endpoints (
					id, workspace_id, status, url, description, event_types, definition_revision, secret_revision,
					secret_salt, previous_secret_revision, previous_secret_salt, previous_secret_expires_at,
					failure_window_started_at, last_failure_at, consecutive_failures, created_at, updated_at
				) VALUES (?, ?, 'active', ?, ?, ?, 1, 1, ?, 0, '', 0, 0, 0, 0, ?, ?)`,
				input.id,
				input.workspace_id,
				input.url,
				input.description,
				input.event_types,
				input.secret_salt,
				ts,
				ts,
			)
			recordSubscriptionHistory(input.id, 1, ts, true, input.event_types)
			if (input.idempotency_key_hash !== undefined && input.fingerprint !== undefined) {
				sql.exec(
					"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES ('webhook.create', ?, ?, ?, '{}', ?)",
					input.idempotency_key_hash,
					input.fingerprint,
					input.id,
					ts,
				)
			}
			return {
				ok: true as const,
				created: true,
				webhook: {
					id: input.id,
					workspace_id: input.workspace_id,
					status: "active",
					url: input.url,
					description: input.description,
					event_types: input.event_types,
					definition_revision: 1,
					secret_revision: 1,
					secret_salt: input.secret_salt,
					previous_secret_revision: 0,
					previous_secret_salt: "",
					previous_secret_expires_at: 0,
					failure_window_started_at: 0,
					last_failure_at: 0,
					consecutive_failures: 0,
					created_at: ts,
					updated_at: ts,
				},
			}
		})
	}

	const updateWebhookEndpoint = (input: {
		readonly id: string
		readonly workspace_id?: string
		readonly url: string | null
		readonly description: string | null
		readonly event_types: string | null
		readonly reactivate: boolean
		readonly now_ms?: number
	}): TenantWebhookMutationResult =>
		sql.transaction(() => {
			const ts = input.now_ms ?? now()
			const existing = getWebhookEndpoint(input.id, ts)
			if (
				existing === null ||
				(input.workspace_id !== undefined && existing.workspace_id !== input.workspace_id)
			) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "deleted") {
				return { ok: false as const, error: "deleted" as const }
			}
			if (input.url !== null && !input.url.startsWith("https://")) {
				return { ok: false as const, error: "invalid_url" as const }
			}
			const nextUrl = input.url ?? existing.url
			const nextDescription = input.description ?? existing.description
			const nextEventTypes = input.event_types ?? existing.event_types
			const reactivated = input.reactivate && existing.status !== "active"
			if (
				nextUrl === existing.url &&
				nextDescription === existing.description &&
				nextEventTypes === existing.event_types &&
				!reactivated
			) {
				return { ok: true as const, webhook: existing }
			}
			const nextStatus: TenantWebhookStatus = reactivated ? "active" : existing.status
			const nextDefRev = existing.definition_revision + 1
			sql.exec(
				`UPDATE webhook_endpoints
				 SET url = ?, description = ?, event_types = ?, status = ?, definition_revision = ?,
				     failure_window_started_at = 0, last_failure_at = 0, consecutive_failures = 0, updated_at = ?
				 WHERE id = ?`,
				nextUrl,
				nextDescription,
				nextEventTypes,
				nextStatus,
				nextDefRev,
				ts,
				input.id,
			)
			recordSubscriptionHistory(input.id, nextDefRev, ts, nextStatus === "active", nextEventTypes)
			return {
				ok: true as const,
				webhook: {
					...existing,
					url: nextUrl,
					description: nextDescription,
					event_types: nextEventTypes,
					status: nextStatus,
					definition_revision: nextDefRev,
					failure_window_started_at: 0,
					last_failure_at: 0,
					consecutive_failures: 0,
					updated_at: ts,
				},
			}
		})

	const pauseWebhookEndpoint = (
		id: string,
		workspaceId?: string,
		nowMs?: number,
	): TenantWebhookMutationResult =>
		sql.transaction(() => {
			const ts = nowMs ?? now()
			const existing = getWebhookEndpoint(id, ts)
			if (
				existing === null ||
				(workspaceId !== undefined && existing.workspace_id !== workspaceId)
			) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "deleted") {
				return { ok: false as const, error: "deleted" as const }
			}
			if (existing.status === "paused") {
				return { ok: true as const, webhook: existing }
			}
			sql.exec(
				"UPDATE webhook_endpoints SET status = 'paused', updated_at = ? WHERE id = ?",
				ts,
				id,
			)
			recordSubscriptionHistory(id, existing.definition_revision, ts, false, existing.event_types)
			return { ok: true as const, webhook: { ...existing, status: "paused", updated_at: ts } }
		})

	const resumeWebhookEndpoint = (
		id: string,
		workspaceId?: string,
		nowMs?: number,
	): TenantWebhookMutationResult =>
		sql.transaction(() => {
			const ts = nowMs ?? now()
			const existing = getWebhookEndpoint(id, ts)
			if (
				existing === null ||
				(workspaceId !== undefined && existing.workspace_id !== workspaceId)
			) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "deleted") {
				return { ok: false as const, error: "deleted" as const }
			}
			if (existing.status === "active") {
				return { ok: true as const, webhook: existing }
			}
			const nextDefRev = existing.definition_revision + 1
			sql.exec(
				`UPDATE webhook_endpoints
				 SET status = 'active', definition_revision = ?,
				     failure_window_started_at = 0, last_failure_at = 0, consecutive_failures = 0, updated_at = ?
				 WHERE id = ?`,
				nextDefRev,
				ts,
				id,
			)
			recordSubscriptionHistory(id, nextDefRev, ts, true, existing.event_types)
			return {
				ok: true as const,
				webhook: {
					...existing,
					status: "active",
					definition_revision: nextDefRev,
					failure_window_started_at: 0,
					last_failure_at: 0,
					consecutive_failures: 0,
					updated_at: ts,
				},
			}
		})

	const rotateWebhookSecret = (input: {
		readonly id: string
		readonly workspace_id?: string
		readonly next_secret_salt: string
		readonly rotated_at: number
		readonly idempotency_key_hash?: string
		readonly fingerprint?: string
	}): TenantWebhookRotateResult =>
		sql.transaction(() => {
			const existing = getWebhookEndpoint(input.id, input.rotated_at)
			if (
				existing === null ||
				(input.workspace_id !== undefined && existing.workspace_id !== input.workspace_id)
			) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "deleted") {
				return { ok: false as const, error: "deleted" as const }
			}
			if (input.idempotency_key_hash !== undefined && input.fingerprint !== undefined) {
				const existingClaim = sqlOne(
					sql,
					"SELECT fingerprint, result_json FROM idempotency_keys WHERE scope = 'webhook.rotate' AND key_hash = ?",
					input.idempotency_key_hash,
				)
				if (existingClaim !== undefined) {
					if (rowString(existingClaim, "fingerprint") !== input.fingerprint) {
						return { ok: false as const, error: "idempotency_reused" as const }
					}
					const saved = parseSavedRotation(rowString(existingClaim, "result_json"))
					if (saved === null) {
						return { ok: false as const, error: "idempotency_reused" as const }
					}
					return {
						ok: true as const,
						webhook: existing,
						rotated_revision: saved.rotated_revision,
						rotated_salt: saved.rotated_salt,
						rotated_previous_expires_at: saved.rotated_previous_expires_at,
					}
				}
			}
			if (
				existing.previous_secret_revision !== 0 &&
				existing.previous_secret_expires_at > input.rotated_at
			) {
				return {
					ok: false as const,
					error: "rotation_in_progress" as const,
					previous_secret_expires_at: existing.previous_secret_expires_at,
				}
			}
			const nextRev = existing.secret_revision + 1
			const expiresAt = input.rotated_at + WEBHOOK_SECRET_ROTATION_GRACE_MS
			sql.exec(
				`UPDATE webhook_endpoints
				 SET secret_revision = ?, secret_salt = ?,
				     previous_secret_revision = ?, previous_secret_salt = ?, previous_secret_expires_at = ?,
				     updated_at = ?
				 WHERE id = ?`,
				nextRev,
				input.next_secret_salt,
				existing.secret_revision,
				existing.secret_salt,
				expiresAt,
				input.rotated_at,
				input.id,
			)
			if (input.idempotency_key_hash !== undefined && input.fingerprint !== undefined) {
				sql.exec(
					"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES ('webhook.rotate', ?, ?, ?, ?, ?)",
					input.idempotency_key_hash,
					input.fingerprint,
					input.id,
					JSON.stringify({
						rotated_revision: nextRev,
						rotated_salt: input.next_secret_salt,
						rotated_previous_expires_at: expiresAt,
					}),
					input.rotated_at,
				)
			}
			const updated: TenantWebhookEndpointRecord = {
				...existing,
				secret_revision: nextRev,
				secret_salt: input.next_secret_salt,
				previous_secret_revision: existing.secret_revision,
				previous_secret_salt: existing.secret_salt,
				previous_secret_expires_at: expiresAt,
				updated_at: input.rotated_at,
			}
			return {
				ok: true as const,
				webhook: updated,
				rotated_revision: nextRev,
				rotated_salt: input.next_secret_salt,
				rotated_previous_expires_at: expiresAt,
			}
		})

	const expirePreviousWebhookSecret = (
		id: string,
		forRevision: number,
		nowMs?: number,
	): TenantWebhookEndpointRecord | null =>
		sql.transaction(() => {
			const existing = getWebhookEndpointRaw(id)
			if (
				existing === null ||
				existing.status === "deleted" ||
				existing.previous_secret_revision === 0 ||
				existing.secret_revision !== forRevision
			) {
				return existing
			}
			const ts = nowMs ?? now()
			sql.exec(
				`UPDATE webhook_endpoints
				 SET previous_secret_revision = 0, previous_secret_salt = '', previous_secret_expires_at = 0, updated_at = ?
				 WHERE id = ?`,
				ts,
				id,
			)
			return {
				...existing,
				previous_secret_revision: 0,
				previous_secret_salt: "",
				previous_secret_expires_at: 0,
				updated_at: ts,
			}
		})

	const pruneExpiredWebhookOutcomeDedup = (nowMs: number): void => {
		sql.exec(
			`DELETE FROM webhook_outcome_dedup
			 WHERE rowid IN (
				SELECT rowid FROM webhook_outcome_dedup
				WHERE recorded_at < ?
				ORDER BY recorded_at ASC
				LIMIT ?
			 )`,
			nowMs - WEBHOOK_OUTCOME_DEDUP_RETENTION_MS,
			WEBHOOK_OUTCOME_DEDUP_PRUNE_BATCH,
		)
	}

	const recordWebhookOutcome = (input: {
		readonly id: string
		readonly outcome_id: string
		readonly definition_revision: number
		readonly outcome: TenantWebhookOutcomeKind
		readonly observed_at: number
		readonly now_ms?: number
	}): TenantWebhookEndpointRecord | null =>
		sql.transaction(() => {
			const ts = input.now_ms ?? now()
			const existing = getWebhookEndpoint(input.id, ts)
			if (existing === null) {
				return null
			}
			if (
				existing.status !== "active" ||
				input.definition_revision !== existing.definition_revision
			) {
				return existing
			}
			const already = sqlOne(
				sql,
				"SELECT 1 AS seen FROM webhook_outcome_dedup WHERE webhook_id = ? AND outcome_id = ?",
				input.id,
				input.outcome_id,
			)
			if (already !== undefined) {
				return existing
			}
			pruneExpiredWebhookOutcomeDedup(ts)
			sql.exec(
				"INSERT INTO webhook_outcome_dedup (webhook_id, outcome_id, recorded_at) VALUES (?, ?, ?)",
				input.id,
				input.outcome_id,
				ts,
			)
			if (input.outcome === "redirect") {
				const existingStart =
					existing.failure_window_started_at === 0
						? input.observed_at
						: existing.failure_window_started_at
				const effectiveStart = Math.min(input.observed_at, existingStart)
				const latest =
					existing.failure_window_started_at === 0
						? input.observed_at
						: Math.max(input.observed_at, existing.last_failure_at)
				const nextLastFailure = Math.max(latest, effectiveStart)
				const nextConsecutive = existing.consecutive_failures + 1
				sql.exec(
					`UPDATE webhook_endpoints
					 SET status = 'disabled_redirect', failure_window_started_at = ?, last_failure_at = ?, consecutive_failures = ?, updated_at = ?
					 WHERE id = ?`,
					effectiveStart,
					nextLastFailure,
					nextConsecutive,
					ts,
					input.id,
				)
				recordSubscriptionHistory(
					input.id,
					existing.definition_revision,
					ts,
					false,
					existing.event_types,
				)
				return {
					...existing,
					status: "disabled_redirect",
					failure_window_started_at: effectiveStart,
					last_failure_at: nextLastFailure,
					consecutive_failures: nextConsecutive,
					updated_at: ts,
				}
			}
			if (input.outcome === "delivered") {
				if (
					existing.failure_window_started_at === 0 ||
					input.observed_at < existing.failure_window_started_at
				) {
					return existing
				}
				if (input.observed_at < existing.last_failure_at) {
					sql.exec(
						`UPDATE webhook_endpoints
						 SET failure_window_started_at = ?, last_failure_at = ?, consecutive_failures = 1, updated_at = ?
						 WHERE id = ?`,
						existing.last_failure_at,
						existing.last_failure_at,
						ts,
						input.id,
					)
					return {
						...existing,
						failure_window_started_at: existing.last_failure_at,
						last_failure_at: existing.last_failure_at,
						consecutive_failures: 1,
						updated_at: ts,
					}
				}
				sql.exec(
					`UPDATE webhook_endpoints
					 SET failure_window_started_at = 0, last_failure_at = 0, consecutive_failures = 0, updated_at = ?
					 WHERE id = ?`,
					ts,
					input.id,
				)
				return {
					...existing,
					failure_window_started_at: 0,
					last_failure_at: 0,
					consecutive_failures: 0,
					updated_at: ts,
				}
			}
			const existingStart =
				existing.failure_window_started_at === 0
					? input.observed_at
					: existing.failure_window_started_at
			const effectiveStart = Math.min(input.observed_at, existingStart)
			const latest =
				existing.failure_window_started_at === 0
					? input.observed_at
					: Math.max(input.observed_at, existing.last_failure_at)
			const nextLastFailure = Math.max(latest, effectiveStart)
			const nextConsecutive = existing.consecutive_failures + 1
			if (nextLastFailure - effectiveStart >= SUSTAINED_FAILURE_DISABLE_WINDOW_MS) {
				sql.exec(
					`UPDATE webhook_endpoints
					 SET status = 'disabled_sustained_failure', failure_window_started_at = ?, last_failure_at = ?, consecutive_failures = ?, updated_at = ?
					 WHERE id = ?`,
					effectiveStart,
					nextLastFailure,
					nextConsecutive,
					ts,
					input.id,
				)
				recordSubscriptionHistory(
					input.id,
					existing.definition_revision,
					ts,
					false,
					existing.event_types,
				)
				return {
					...existing,
					status: "disabled_sustained_failure",
					failure_window_started_at: effectiveStart,
					last_failure_at: nextLastFailure,
					consecutive_failures: nextConsecutive,
					updated_at: ts,
				}
			}
			sql.exec(
				`UPDATE webhook_endpoints
				 SET failure_window_started_at = ?, last_failure_at = ?, consecutive_failures = ?, updated_at = ?
				 WHERE id = ?`,
				effectiveStart,
				nextLastFailure,
				nextConsecutive,
				ts,
				input.id,
			)
			return {
				...existing,
				failure_window_started_at: effectiveStart,
				last_failure_at: nextLastFailure,
				consecutive_failures: nextConsecutive,
				updated_at: ts,
			}
		})

	const deleteWebhookEndpoint = (
		id: string,
		workspaceId?: string,
		nowMs?: number,
	): TenantWebhookMutationResult =>
		sql.transaction(() => {
			const ts = nowMs ?? now()
			const existing = getWebhookEndpointRaw(id)
			if (
				existing === null ||
				(workspaceId !== undefined && existing.workspace_id !== workspaceId)
			) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "deleted") {
				return { ok: true as const, webhook: existing }
			}
			sql.exec(
				`UPDATE webhook_endpoints
				 SET status = 'deleted', secret_salt = '', previous_secret_revision = 0,
				     previous_secret_salt = '', previous_secret_expires_at = 0, updated_at = ?
				 WHERE id = ?`,
				ts,
				id,
			)
			sql.exec("DELETE FROM webhook_outcome_dedup WHERE webhook_id = ?", id)
			recordSubscriptionHistory(id, existing.definition_revision, ts, false, existing.event_types)
			return {
				ok: true as const,
				webhook: {
					...existing,
					status: "deleted",
					secret_salt: "",
					previous_secret_revision: 0,
					previous_secret_salt: "",
					previous_secret_expires_at: 0,
					updated_at: ts,
				},
			}
		})

	const listWebhookEndpoints = (options: {
		readonly workspace_id: string
		readonly id?: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
		readonly now_ms?: number
	}): TenantWebhookPage => {
		const ts = options.now_ms ?? now()
		if (options.id !== undefined) {
			const found = getWebhookEndpoint(options.id, ts)
			if (
				found === null ||
				found.status === "deleted" ||
				found.workspace_id !== options.workspace_id
			) {
				return { data: [], next_cursor: null }
			}
			return { data: [found], next_cursor: null }
		}
		const order = options.order ?? "desc"
		const limit = clampPageLimit(options.limit)
		const cur = parsePositionCursor(options.cursor)
		const clauses: Array<string> = ["workspace_id = ?", "status <> 'deleted'"]
		const bindings: Array<SqlBinding> = [options.workspace_id]
		if (cur !== null) {
			const op = order === "asc" ? ">" : "<"
			clauses.push(`(created_at ${op} ? OR (created_at = ? AND id ${op} ?))`)
			bindings.push(cur.created_at, cur.created_at, cur.id)
		}
		const sqlOrder = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT id, workspace_id, status, url, description, event_types, definition_revision, secret_revision,
			        secret_salt, previous_secret_revision, previous_secret_salt, previous_secret_expires_at,
			        failure_window_started_at, last_failure_at, consecutive_failures, created_at, updated_at
			 FROM webhook_endpoints WHERE ${clauses.join(" AND ")}
			 ORDER BY created_at ${sqlOrder}, id ${sqlOrder} LIMIT ?`,
			...bindings,
		)
		const hasMore = rows.length > limit
		const data = rows
			.slice(0, limit)
			.map((row) => applyLazySecretExpiry(decodeWebhookEndpoint(row), ts))
		const last = data.at(-1)
		return {
			data,
			next_cursor:
				hasMore && last !== undefined ? formatPositionCursor(last.created_at, last.id) : null,
		}
	}

	const getWebhookSubscriptionAt = (
		webhookId: string,
		occurredAt: number,
	): TenantWebhookSubscriptionEntry | null => {
		const row = sqlOne(
			sql,
			`SELECT seq, webhook_id, definition_revision, occurred_at, active, event_types
			 FROM webhook_subscription_history
			 WHERE webhook_id = ? AND occurred_at <= ?
			 ORDER BY occurred_at DESC, seq DESC LIMIT 1`,
			webhookId,
			occurredAt,
		)
		return row === undefined ? null : decodeWebhookSubscriptionEntry(row)
	}

	const listWebhookSubscriptionHistory = (
		webhookId: string,
	): ReadonlyArray<TenantWebhookSubscriptionEntry> =>
		sqlAll(
			sql,
			`SELECT seq, webhook_id, definition_revision, occurred_at, active, event_types
			 FROM webhook_subscription_history
			 WHERE webhook_id = ?
			 ORDER BY seq ASC`,
			webhookId,
		).map(decodeWebhookSubscriptionEntry)

	return {
		getWorkspace,
		ensureDefaultWorkspace,
		createWorkspace,
		updateWorkspace,
		archiveWorkspace,
		restoreWorkspace,
		beginWorkspaceStop,
		completeWorkspaceStop,
		beginWorkspaceErasure,
		completeWorkspaceErasure,
		listWorkspaces,
		createNamedApiKey,
		getNamedApiKey,
		getNamedApiKeyByHash,
		archiveNamedApiKey,
		listNamedApiKeys,
		getAuditChainHead,
		appendAuditChainRecord,
		getWorkspaceBudget,
		createWorkspaceBudget,
		updateWorkspaceBudget,
		pauseWorkspaceBudget,
		resumeWorkspaceBudget,
		archiveWorkspaceBudget,
		listWorkspaceBudgets,
		workspaceBudgetAdmission: (input: {
			readonly workspace_id: string
			readonly agent_id: string
			readonly session_id: string
			readonly now_ms?: number
		}) => checkWorkspaceBudgetsThreshold(input, "block"),
		isRunawayOverWorkspaceBudget: (input: {
			readonly workspace_id: string
			readonly agent_id: string
			readonly session_id: string
			readonly now_ms?: number
		}) => checkWorkspaceBudgetsThreshold(input, "runaway") === "blocked",
		settleWorkspaceBudgets,
		getErasureJob,
		openErasureJob,
		advanceErasureJobStage,
		markErasureJobBlocked,
		retryErasureJob,
		completeErasureJob,
		listErasureJobs,
		registerWebhookDirectory,
		lookupWebhookWorkspace,
		getWebhookEndpoint,
		createWebhookEndpoint,
		updateWebhookEndpoint,
		pauseWebhookEndpoint,
		resumeWebhookEndpoint,
		rotateWebhookSecret,
		expirePreviousWebhookSecret,
		recordWebhookOutcome,
		deleteWebhookEndpoint,
		listWebhookEndpoints,
		getWebhookSubscriptionAt,
		listWebhookSubscriptionHistory,
	}
}

/** Return type of `makeTenantControlPlaneStore` exposing control-plane table operations. */
export type TenantControlPlaneStore = ReturnType<typeof makeTenantControlPlaneStore>
