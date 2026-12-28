import { listingSearchKey } from "@checkfu/domain/Listing"
import {
	DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS,
	DEFAULT_WORKSPACE_REQUESTS_PER_MINUTE,
	WORKSPACE_REQUESTS_PER_MINUTE,
} from "@checkfu/sdk/Limits"
import { auditHashesAfter } from "../Audit/AuditHash.ts"
import { makeDashboardStore } from "./TenantDashboard.ts"
import { makeMembership } from "./TenantMembers.ts"
import {
	addAfterPosition,
	clampPageLimit,
	parsePositionCursor,
	positionPage,
} from "./TenantPages.ts"
import type { WorkspaceRequestsPerMinute } from "@checkfu/sdk/Limits"
import { WorkspaceModel } from "@checkfu/sdk/WorkspaceModel"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import {
	containsText,
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlBinding, SqlRow } from "../Sqlite/SqlStorage.ts"

const WORKSPACE_COLUMNS =
	"id, status, name, description, metadata_json, is_default, admission, admission_reason, admission_changed_at, stop_requested_at, stop_completed_at, requests_per_minute, max_running_sessions, queue_when_full, event_archive_after_turns, default_model, default_fast_model, records_erased, revision, created_at, updated_at, archived_at"
const API_KEY_COLUMNS =
	"id, status, name, hint, secret_hash, workspace_id, created_at, archived_at, last_used_at, expires_at, scopes, member_id, created_by_member"
const BUDGET_COLUMNS =
	"id, workspace_id, status, name, scope_kind, scope_resource_id, metric, window_kind, soft_limit, hard_limit, action, period_key, period_order, spent_units, created_at, updated_at, archived_at, unpriced_period_key"
const WEBHOOK_COLUMNS =
	"id, workspace_id, status, url, description, event_types, filters, definition_revision, secret_revision, secret_salt, previous_secret_revision, previous_secret_salt, previous_secret_expires_at, failure_window_started_at, last_failure_at, consecutive_failures, created_at, updated_at"
/** The columns of an audit record, in the order they are written. */
export const AUDIT_RECORD_COLUMNS =
	"id, workspace_id, sequence, action, actor_id, resource_id, detail_json, previous_head_hash, content_hash, head_hash, redaction_target_record_id, redaction_original_hash, redaction_replacement_hash, occurred_at_ms"

/** Default workspace identifier used as the directory `TenantDO` key. */
const DEFAULT_WORKSPACE_ID_VALUE = "ws_default"
/** Display name assigned to the auto-provisioned default workspace. */
const DEFAULT_WORKSPACE_NAME_VALUE = "Default"
/** Grace window in milliseconds during which a rotated webhook secret remains valid. */
const WEBHOOK_SECRET_ROTATION_GRACE_MS = 86_400_000
/** Failure duration window in milliseconds before a failing webhook is automatically disabled. */
const SUSTAINED_FAILURE_DISABLE_WINDOW_MS = 86_400_000
/** A failure this long after the last one starts a new failure window. Longer than any wait between two attempts of one delivery. */
const FAILURE_WINDOW_MAX_GAP_MS = 6 * 60 * 60 * 1000
/** Retention window in milliseconds for `webhook_outcome_dedup` rows, matching the 14-day delivery retention window. */
export const WEBHOOK_OUTCOME_DEDUP_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const WEBHOOK_OUTCOME_DEDUP_PRUNE_BATCH = 500
/** Settled-spend multiplier over hard limit that triggers runaway budget abort. */
const RUNAWAY_BUDGET_ABORT_MULTIPLIER = 2

/** Lifecycle status of a tenant workspace. */
type WorkspaceStatusValue = "active" | "archived" | "erasing" | "erased"

/**
 * Whether blocking budgets let a model request start: none priced in money applies (`open`), one
 * priced in money applies and has room (`guarded`, so a request of unknown price stops the session),
 * one of any metric is spent (`blocked`), or one priced in money covered a request of unknown price
 * in its current period (`unpriced`).
 */
export type WorkspaceBudgetAdmission = "open" | "guarded" | "blocked" | "unpriced"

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
	/** Whether a message that does not say waits for a slot while that many run. */
	readonly queue_when_full: boolean
	/** Settled turns a session keeps inline before older ones move to the archive; null keeps all. */
	readonly event_archive_after_turns: number | null
	readonly default_model: WorkspaceModel | null
	readonly default_fast_model: WorkspaceModel | null
	/** True once a deletion has erased every record the workspace had. */
	readonly records_erased: boolean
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
	| "metadata_changed"

/** Outcome of mutating a workspace record. */
export type TenantWorkspaceMutationResult =
	| { readonly ok: true; readonly workspace: TenantWorkspaceRecord }
	| { readonly ok: false; readonly error: TenantWorkspaceMutationError }

/** Persisted named API key record scoped to a workspace. */
export type TenantNamedApiKeyRecord = {
	readonly member_id?: string | null
	readonly created_by_member?: string | null
	readonly id: string
	readonly status: "active" | "archived"
	readonly name: string
	readonly hint: string
	readonly secret_hash: string
	readonly workspace_id: string
	readonly created_at: number
	readonly archived_at: number
	/** Written at most once an hour, so it trails the latest use by up to that long. */
	readonly last_used_at: number | null
	readonly expires_at: number | null
	/** The scopes the key may use, such as sessions:read; null for a key that may use every one. */
	readonly scopes: ReadonlyArray<string> | null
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

/**
 * Result of appending a row to the workspace audit hash chain, at `sequence`, which is a later one than
 * the caller expected when other rows came first. `repeated` says that the chain already held a record
 * with this ID, and that nothing was written. Only an object of an earlier release answers that the head has moved.
 */
export type TenantAuditChainAppendResult =
	| {
			readonly ok: true
			readonly sequence: number
			readonly head_hash: string
			readonly repeated?: true
	  }
	| { readonly ok: false; readonly actual_sequence: number }

/** Resource granularity at which a workspace budget is scoped. */
export type TenantWorkspaceBudgetScopeKind = "workspace" | "agent" | "session"
/** Usage metric measured by a workspace budget. */
export type TenantWorkspaceBudgetMetric =
	| "total_spend_micro_usd"
	| "total_tokens"
	| "machine_ms"
	| "agent_ms"
	| "storage_bytes"
/** Reset cadence for a workspace budget accounting window. */
export type TenantWorkspaceBudgetWindowKind = "daily" | "monthly" | "lifetime"
/** Enforcement action taken when a workspace budget reaches its limit. */
export type TenantWorkspaceBudgetAction = "alert" | "block"
/** Lifecycle status of a workspace budget. */
type TenantWorkspaceBudgetStatus = "active" | "paused" | "archived"

/** Input for atomically debiting matching active workspace budgets and checking runaway thresholds. */
export interface TenantSettleWorkspaceBudgetsInput {
	readonly workspace_id: string
	readonly agent_id: string
	readonly session_id: string
	readonly request_id: string
	readonly total_tokens: number
	readonly cost_micro_usd: number
	/** Milliseconds a session's machine ran one tool call; left out for a model request. */
	readonly machine_ms?: number
	/** Milliseconds one turn spent running until it stopped; left out for a model request. */
	readonly agent_ms?: number
	readonly record_spend: boolean
	readonly check_runaway: boolean
	/** False when the request's price is unknown; left out by callers that only debit spend. */
	readonly priced?: boolean
	readonly max_count: number
	readonly now_ms: number
}

/**
 * The request id of an alert the daily storage count raised and no settlement has carried out yet. The next
 * settlement in the workspace takes the pending alerts under its own request id, so the callers that publish
 * a settlement's alerts publish these too, and an outbox that delivers the settlement again delivers them again.
 */
const STORAGE_ALERT_PENDING = "storage_count"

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
	/** The window a request of unknown price stopped the budget for; empty when none did. */
	readonly unpriced_period_key: string
	readonly created_at: number
	readonly updated_at: number
	readonly archived_at: number
}

/** The blocking budget that stops a session's next model request, and why. */
export interface TenantBudgetStop {
	readonly budget: TenantWorkspaceBudgetRecord
	readonly reason: "limit_reached" | "unpriced_request"
}

interface BlockingBudgetScan {
	readonly stop: TenantBudgetStop | null
	/** A blocking budget priced in money applies, so a request of unknown price is guarded. */
	readonly priced: boolean
}

/** Cursor-paginated page of workspace budget records. */
export type TenantWorkspaceBudgetPage = {
	readonly data: ReadonlyArray<TenantWorkspaceBudgetRecord>
	readonly next_cursor: string | null
}

/** Outcome of creating, updating, or archiving a workspace budget. */
export type TenantBudgetMutationResult =
	| { readonly ok: true; readonly budget: TenantWorkspaceBudgetRecord }
	| { readonly ok: false; readonly error: "not_found" | "archived" | "already_exists" }

/** An update can also find a concurrent edit or require confirmation of a newly blocking limit. */
export type TenantBudgetUpdateResult =
	| TenantBudgetMutationResult
	| { readonly ok: false; readonly error: "changed" }
	| {
			readonly ok: false
			readonly error: "confirmation_required"
			readonly proposed: TenantWorkspaceBudgetRecord
	  }

/** Outcome of creating a workspace budget; `created` is false when the same key made it before. */
export type TenantBudgetCreateResult =
	| { readonly ok: true; readonly budget: TenantWorkspaceBudgetRecord; readonly created: boolean }
	| { readonly ok: false; readonly error: "already_exists" | "idempotency_reused" }

/** Operational status of a workspace webhook endpoint. */
type TenantWebhookStatus =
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
	/** The agents, sessions and automations the endpoint is limited to, as JSON; empty for none. */
	readonly filters: string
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
	readonly filters: string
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
	| {
			readonly ok: true
			readonly webhook: TenantWebhookEndpointRecord
			/** The webhook the change found, read with the write. A tenant object on v0.0.9 leaves it out. */
			readonly previous?: TenantWebhookEndpointRecord
	  }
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
const computeCalendarPeriodOrder = (key: string): number => {
	if (!/^[0-9]{4}-[0-9]{2}(?:-[0-9]{2})?$/u.test(key)) {
		return 0
	}
	const digits = key.replaceAll("-", "")
	return Number(digits.length === 6 ? `${digits}00` : digits)
}

const decodeRequestsPerMinute = (value: number): WorkspaceRequestsPerMinute =>
	WORKSPACE_REQUESTS_PER_MINUTE.find((tier) => tier === value) ??
	DEFAULT_WORKSPACE_REQUESTS_PER_MINUTE

const decodeWorkspaceModel = Schema.decodeUnknownSync(Schema.fromJsonString(WorkspaceModel))
const readWorkspaceModel = (text: string | null) =>
	text === null ? null : decodeWorkspaceModel(text)
/** Whether two default models are the same model with the same saved credential. */
export const sameWorkspaceModel = (a: WorkspaceModel | null, b: WorkspaceModel | null) =>
	a?.id === b?.id && a?.provider_credential_id === b?.provider_credential_id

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
		queue_when_full: rowNumber(row, "queue_when_full") !== 0,
		event_archive_after_turns: rowNullableNumber(row, "event_archive_after_turns"),
		default_model: readWorkspaceModel(rowNullableString(row, "default_model")),
		default_fast_model: readWorkspaceModel(rowNullableString(row, "default_fast_model")),
		records_erased: rowNumber(row, "records_erased") !== 0,
		revision: rowNumber(row, "revision"),
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
		archived_at: rowNumber(row, "archived_at"),
	}
}

const decodeScopes = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

// a stored list that does not read as one grants nothing rather than everything
const storedScopes = (text: string | null): ReadonlyArray<string> | null =>
	text === null ? null : Option.getOrElse(decodeScopes(text), () => [])

const decodeNamedApiKey = (row: SqlRow): TenantNamedApiKeyRecord => ({
	member_id: rowNullableString(row, "member_id"),
	created_by_member: rowNullableString(row, "created_by_member"),
	id: rowString(row, "id"),
	status: rowString(row, "status") === "archived" ? "archived" : "active",
	name: rowString(row, "name"),
	hint: rowString(row, "hint"),
	secret_hash: rowString(row, "secret_hash"),
	workspace_id: rowString(row, "workspace_id"),
	created_at: rowNumber(row, "created_at"),
	archived_at: rowNumber(row, "archived_at"),
	last_used_at: rowNullableNumber(row, "last_used_at"),
	expires_at: rowNullableNumber(row, "expires_at"),
	scopes: storedScopes(rowNullableString(row, "scopes")),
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

/** The budget window named by a stored value. Anything but `daily` or `lifetime` is `monthly`. */
export const decodeWindowKind = (raw: string): TenantWorkspaceBudgetWindowKind =>
	raw === "daily" || raw === "lifetime" ? raw : "monthly"

/** What one settled request, tool call or turn adds to a budget of each metric. */
const budgetDelta = (
	metric: TenantWorkspaceBudgetMetric,
	input: Pick<
		TenantSettleWorkspaceBudgetsInput,
		"total_tokens" | "cost_micro_usd" | "machine_ms" | "agent_ms"
	>,
): number => {
	switch (metric) {
		case "total_tokens":
			return input.total_tokens
		case "total_spend_micro_usd":
			return input.cost_micro_usd
		case "machine_ms":
			return input.machine_ms ?? 0
		case "agent_ms":
			return input.agent_ms ?? 0
		case "storage_bytes":
			return 0
	}
}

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
		metric:
			rawMetric === "total_tokens" ||
			rawMetric === "machine_ms" ||
			rawMetric === "agent_ms" ||
			rawMetric === "storage_bytes"
				? rawMetric
				: "total_spend_micro_usd",
		window_kind: decodeWindowKind(rawWindow),
		soft_limit: rowNumber(row, "soft_limit"),
		hard_limit: rowNumber(row, "hard_limit"),
		action: rawAction === "block" ? "block" : "alert",
		period_key: rowString(row, "period_key"),
		period_order: rowNumber(row, "period_order"),
		spent_units: rowNumber(row, "spent_units"),
		unpriced_period_key: rowString(row, "unpriced_period_key"),
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
		archived_at: rowNumber(row, "archived_at"),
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
	filters: rowString(row, "filters"),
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
	filters: rowString(row, "filters"),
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

/** SQL condition for the budgets of the workspace, one agent and one session. Binds the agent id, then the session id. */
export const APPLIES_TO_SCOPE =
	"AND (scope_kind = 'workspace' OR (scope_kind = 'agent' AND scope_resource_id = ?) OR (scope_kind = 'session' AND scope_resource_id = ?))"

const shouldAbortRunaway = (settled: number, limit: number): boolean =>
	limit <= 0 ? settled > 0 : settled >= limit * RUNAWAY_BUDGET_ABORT_MULTIPLIER

/** Creates the SQLite store for workspaces, named API keys, audit heads, budgets, and webhooks. */
export const makeTenantControlPlaneStore = (sql: DoSql, now: () => number = Date.now) => {
	// =========================================================================
	// 1. Workspaces (stored in directory TenantDO(ws_default))
	// =========================================================================
	const getWorkspace = (id: string): TenantWorkspaceRecord | null => {
		const row = sqlOne(sql, `SELECT ${WORKSPACE_COLUMNS} FROM workspaces WHERE id = ?`, id)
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
			listingSearchKey(DEFAULT_WORKSPACE_NAME_VALUE),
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
				listingSearchKey(input.name),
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
					queue_when_full: false,
					event_archive_after_turns: null,
					default_model: null,
					default_fast_model: null,
					records_erased: false,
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
		/** Refuses the update when the metadata is no longer this, the text the new one was merged from. */
		readonly expected_metadata_json?: string
		readonly admission?: { readonly paused: boolean; readonly reason: string }
		readonly limits?: {
			readonly requests_per_minute?: WorkspaceRequestsPerMinute
			readonly max_running_sessions?: number
			readonly when_full?: "reject" | "queue"
		}
		/** Undefined keeps the setting; null turns the archive off. */
		readonly event_archive_after_turns?: number | null
		/** Undefined keeps the model; null clears it. */
		readonly default_model?: WorkspaceModel | null
		readonly default_fast_model?: WorkspaceModel | null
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
			if ((input.expected_metadata_json ?? existing.metadata_json) !== existing.metadata_json) {
				return { ok: false as const, error: "metadata_changed" as const }
			}
			const nextName = input.name ?? existing.name
			const nextDescription = input.description ?? existing.description
			const nextMetadata = input.metadata_json ?? existing.metadata_json
			const paused = input.admission?.paused ?? existing.paused
			const reason = input.admission?.reason ?? existing.admission_reason
			const admitted = paused === existing.paused && reason === existing.admission_reason
			const requestsPerMinute = input.limits?.requests_per_minute ?? existing.requests_per_minute
			const maxRunningSessions = input.limits?.max_running_sessions ?? existing.max_running_sessions
			const queueWhenFull =
				input.limits?.when_full === undefined
					? existing.queue_when_full
					: input.limits.when_full === "queue"
			const archiveAfterTurns =
				input.event_archive_after_turns === undefined
					? existing.event_archive_after_turns
					: input.event_archive_after_turns
			const defaultModel =
				input.default_model === undefined ? existing.default_model : input.default_model
			const defaultFastModel =
				input.default_fast_model === undefined
					? existing.default_fast_model
					: input.default_fast_model
			if (
				nextName === existing.name &&
				nextDescription === existing.description &&
				nextMetadata === existing.metadata_json &&
				admitted &&
				requestsPerMinute === existing.requests_per_minute &&
				maxRunningSessions === existing.max_running_sessions &&
				queueWhenFull === existing.queue_when_full &&
				archiveAfterTurns === existing.event_archive_after_turns &&
				sameWorkspaceModel(defaultModel, existing.default_model) &&
				sameWorkspaceModel(defaultFastModel, existing.default_fast_model)
			) {
				return { ok: true as const, workspace: existing }
			}
			const ts = input.now_ms ?? now()
			const admissionChangedAt = admitted ? existing.admission_changed_at : ts
			const stopRequestedAt = paused ? existing.stop_requested_at : 0
			const stopCompletedAt = paused ? existing.stop_completed_at : 0
			const nextRevision = existing.revision + 1
			sql.exec(
				"UPDATE workspaces SET name = ?, name_search = ?, description = ?, metadata_json = ?, admission = ?, admission_reason = ?, admission_changed_at = ?, stop_requested_at = ?, stop_completed_at = ?, requests_per_minute = ?, max_running_sessions = ?, queue_when_full = ?, event_archive_after_turns = ?, default_model = ?, default_fast_model = ?, revision = ?, updated_at = ? WHERE id = ?",
				nextName,
				listingSearchKey(nextName),
				nextDescription,
				nextMetadata,
				paused ? "paused" : "",
				reason,
				admissionChangedAt,
				stopRequestedAt,
				stopCompletedAt,
				requestsPerMinute,
				maxRunningSessions,
				queueWhenFull ? 1 : 0,
				archiveAfterTurns,
				defaultModel === null ? null : JSON.stringify(defaultModel),
				defaultFastModel === null ? null : JSON.stringify(defaultFastModel),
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
					queue_when_full: queueWhenFull,
					event_archive_after_turns: archiveAfterTurns,
					default_model: defaultModel,
					default_fast_model: defaultFastModel,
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

	const completeWorkspaceErasure = (
		id: string,
		done?: { readonly recordsErased: boolean },
		nowMs?: number,
	): TenantWorkspaceMutationResult =>
		sql.transaction(() => {
			const recordsErased = done?.recordsErased === true
			const existing = getWorkspace(id)
			if (existing === null) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "erased") {
				if (!recordsErased) {
					return { ok: true as const, workspace: existing }
				}
				sql.exec("UPDATE workspaces SET records_erased = 1, admission_reason = '' WHERE id = ?", id)
				return {
					ok: true as const,
					workspace: { ...existing, admission_reason: "", records_erased: true },
				}
			}
			if (existing.status !== "erasing") {
				return { ok: false as const, error: "not_found" as const }
			}
			const ts = nowMs ?? now()
			const nextRevision = existing.revision + 1
			sql.exec("DELETE FROM dashboard_sessions WHERE workspace_id=?", id)
			sql.exec("DELETE FROM workspace_invites WHERE workspace_id=?", id)
			sql.exec("DELETE FROM workspace_members WHERE workspace_id=?", id)
			sql.exec(
				"UPDATE workspaces SET status = 'erased', name = '', name_search = '', description = '', metadata_json = '{}', admission_reason = '', records_erased = ?, revision = ?, updated_at = ? WHERE id = ?",
				recordsErased ? 1 : 0,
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
					admission_reason: "",
					records_erased: recordsErased,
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
		const clauses: Array<string> = [
			options?.include_archived === true
				? "status IN ('active', 'archived', 'erasing')"
				: "status IN ('active', 'erasing')",
		]
		const bindings: Array<SqlBinding> = []
		if (options?.name_contains !== undefined && options.name_contains.length > 0) {
			clauses.push(containsText("name_search"))
			bindings.push(listingSearchKey(options.name_contains))
		}
		addAfterPosition(clauses, bindings, order, parsePositionCursor(options?.cursor))
		const sqlOrder = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT ${WORKSPACE_COLUMNS} FROM workspaces WHERE ${clauses.join(" AND ")}
			 ORDER BY created_at ${sqlOrder}, id ${sqlOrder} LIMIT ?`,
			...bindings,
		)
		return positionPage(rows, limit, decodeWorkspace)
	}

	// =========================================================================
	// 2. Named API Keys (stored in directory TenantDO(ws_default))
	// =========================================================================
	const createNamedApiKey = (input: {
		readonly member_id?: string | null
		readonly created_by_member?: string | null
		readonly id: string
		readonly name: string
		readonly hint: string
		readonly secret_hash: string
		readonly workspace_id: string
		readonly expires_at?: number | null
		readonly scopes?: ReadonlyArray<string> | null
		readonly now_ms?: number
	}): TenantNamedApiKeyRecord => {
		const ts = input.now_ms ?? now()
		sql.exec(
			`INSERT INTO named_api_keys (id, status, name, hint, secret_hash, workspace_id, created_at, archived_at, expires_at, scopes,member_id,created_by_member)
 VALUES (?, 'active', ?, ?, ?, ?, ?, 0, ?, ?,?,?)
			 ON CONFLICT(id) DO NOTHING`,
			input.id,
			input.name,
			input.hint,
			input.secret_hash,
			input.workspace_id,
			ts,
			input.expires_at ?? null,
			input.scopes === undefined || input.scopes === null ? null : JSON.stringify(input.scopes),
			input.member_id ?? null,
			input.created_by_member ?? null,
		)
		const created = getNamedApiKey(input.id)
		if (created === null) {
			throw new Error(`Named API key ${input.id} missing after insert`)
		}
		return created
	}

	const getNamedApiKey = (id: string): TenantNamedApiKeyRecord | null => {
		const row = sqlOne(sql, `SELECT ${API_KEY_COLUMNS} FROM named_api_keys WHERE id = ?`, id)
		return row === undefined ? null : decodeNamedApiKey(row)
	}

	const getNamedApiKeyByHash = (secretHash: string): TenantNamedApiKeyRecord | null => {
		const row = sqlOne(
			sql,
			`SELECT ${API_KEY_COLUMNS} FROM named_api_keys WHERE secret_hash = ?`,
			secretHash,
		)
		return row === undefined ? null : decodeNamedApiKey(row)
	}

	const recordNamedApiKeyUse = (id: string, nowMs: number): void => {
		sql.exec("UPDATE named_api_keys SET last_used_at = ? WHERE id = ?", nowMs, id)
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

	const archiveKeysOf = (workspace: string, memberId: string): void => {
		sql.exec(
			"UPDATE named_api_keys SET status = 'archived', archived_at = ? WHERE workspace_id = ? AND member_id = ? AND status = 'active'",
			now(),
			workspace,
			memberId,
		)
	}

	const listNamedApiKeys = (options?: {
		readonly include_archived?: boolean
		readonly workspace_id?: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}): TenantNamedApiKeyPage => {
		const order = options?.order ?? "desc"
		const limit = clampPageLimit(options?.limit)
		const clauses: Array<string> = []
		const bindings: Array<SqlBinding> = []
		if (options?.include_archived !== true) {
			clauses.push("status = 'active'")
		}
		if (options?.workspace_id !== undefined) {
			clauses.push("workspace_id = ?")
			bindings.push(options.workspace_id)
		}
		addAfterPosition(clauses, bindings, order, parsePositionCursor(options?.cursor))
		const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`
		const sqlOrder = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT ${API_KEY_COLUMNS} FROM named_api_keys ${where}
			 ORDER BY created_at ${sqlOrder}, id ${sqlOrder} LIMIT ?`,
			...bindings,
		)
		return positionPage(rows, limit, decodeNamedApiKey)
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
			const held = sqlOne(
				sql,
				"SELECT sequence, head_hash FROM audit_records WHERE id = ? AND workspace_id = ?",
				input.id,
				input.workspace_id,
			)
			if (held !== undefined) {
				return {
					ok: true as const,
					sequence: rowNumber(held, "sequence"),
					head_hash: rowString(held, "head_hash"),
					repeated: true as const,
				}
			}
			const head = getAuditChainHead(input.workspace_id)
			const nextSequence = head.sequence + 1
			// Another entry came first since the caller read the head, so this one follows it instead.
			const hashes =
				head.sequence === input.expected_sequence
					? input
					: auditHashesAfter(head.head_hash, { ...input, sequence: nextSequence })
			sql.exec(
				`INSERT INTO audit_records (${AUDIT_RECORD_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				input.id,
				input.workspace_id,
				nextSequence,
				input.action,
				input.actor_id,
				input.resource_id,
				input.detail_json,
				hashes.previous_head_hash,
				hashes.content_hash,
				hashes.head_hash,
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
				hashes.head_hash,
				input.id,
				input.occurred_at_ms,
			)
			return { ok: true as const, sequence: nextSequence, head_hash: hashes.head_hash }
		})

	// =========================================================================
	// 4. Workspace Budgets (per workspace TenantDO)
	// =========================================================================
	const getWorkspaceBudget = (id: string): TenantWorkspaceBudgetRecord | null => {
		const row = sqlOne(sql, `SELECT ${BUDGET_COLUMNS} FROM workspace_budgets WHERE id = ?`, id)
		return row === undefined ? null : decodeWorkspaceBudget(row)
	}

	// What the workspace stored as of the last daily count: files, artifacts and memories.
	const latestStoredBytes = (workspaceId: string): number =>
		rowNumber(
			sqlOne(
				sql,
				`SELECT files_bytes + artifacts_bytes + memories_bytes AS bytes FROM storage_usage
				 WHERE workspace_id = ? ORDER BY day_start_ms DESC LIMIT 1`,
				workspaceId,
			) ?? { bytes: 0 },
			"bytes",
		)

	// A storage budget's spend is the stored bytes as of the last count, not a sum: each count sets it and
	// raises the alerts for the limits it is at or past, once for each window and limit.
	const recordStorageBudgets = (input: {
		readonly workspace_id: string
		readonly bytes: number
		readonly now_ms: number
	}): void => {
		sql.transaction(() => {
			const rows = sqlAll(
				sql,
				`SELECT ${BUDGET_COLUMNS} FROM workspace_budgets
				 WHERE workspace_id = ? AND status = 'active' AND scope_kind = 'workspace' AND metric = 'storage_bytes'
				 ORDER BY created_at ASC, id ASC`,
				input.workspace_id,
			)
			for (const row of rows) {
				const budget = decodeWorkspaceBudget(row)
				const periodKey = computeBudgetPeriodKey(budget.window_kind, input.now_ms)
				if (periodKey !== budget.period_key) {
					sql.exec(
						"DELETE FROM budget_alerts WHERE budget_id = ? AND period_key != ? AND request_id != ?",
						budget.id,
						periodKey,
						STORAGE_ALERT_PENDING,
					)
				}
				sql.exec(
					"UPDATE workspace_budgets SET period_key = ?, period_order = ?, spent_units = ?, updated_at = ? WHERE id = ?",
					periodKey,
					computeCalendarPeriodOrder(periodKey),
					input.bytes,
					input.now_ms,
					budget.id,
				)
				for (const [eventType, limit] of [
					["budget.threshold_reached", budget.soft_limit],
					["budget.exceeded", budget.hard_limit],
				] as const) {
					if (limit > 0 && input.bytes >= limit) {
						sql.exec(
							"INSERT INTO budget_alerts (budget_id, period_key, event_type, limit_units, request_id, occurred_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
							budget.id,
							periodKey,
							eventType,
							limit,
							STORAGE_ALERT_PENDING,
							input.now_ms,
						)
					}
				}
			}
		})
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
		readonly idempotency_key_hash?: string
		readonly fingerprint?: string
		readonly now_ms?: number
	}): TenantBudgetCreateResult =>
		sql.transaction(() => {
			if (input.idempotency_key_hash !== undefined && input.fingerprint !== undefined) {
				const claim = sqlOne(
					sql,
					"SELECT fingerprint, resource_id FROM idempotency_keys WHERE scope = 'budget.create' AND key_hash = ?",
					input.idempotency_key_hash,
				)
				if (claim !== undefined) {
					const found = getWorkspaceBudget(rowString(claim, "resource_id"))
					return rowString(claim, "fingerprint") !== input.fingerprint || found === null
						? { ok: false as const, error: "idempotency_reused" as const }
						: { ok: true as const, budget: found, created: false }
				}
			}
			if (getWorkspaceBudget(input.id) !== null) {
				return { ok: false as const, error: "already_exists" as const }
			}
			const ts = input.now_ms ?? now()
			const periodOrder = computeCalendarPeriodOrder(input.period_key)
			const startingSpent =
				input.metric === "storage_bytes" ? latestStoredBytes(input.workspace_id) : 0
			sql.exec(
				`INSERT INTO workspace_budgets (
					id, workspace_id, status, name, scope_kind, scope_resource_id, metric, window_kind,
					soft_limit, hard_limit, action, period_key, period_order, spent_units, created_at, updated_at, archived_at,
					active_since
				) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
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
				startingSpent,
				ts,
				ts,
				ts,
			)
			if (input.idempotency_key_hash !== undefined && input.fingerprint !== undefined) {
				sql.exec(
					"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES ('budget.create', ?, ?, ?, '{}', ?)",
					input.idempotency_key_hash,
					input.fingerprint,
					input.id,
					ts,
				)
			}
			return {
				ok: true as const,
				created: true,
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
					spent_units: startingSpent,
					unpriced_period_key: "",
					created_at: ts,
					updated_at: ts,
					archived_at: 0,
				},
			}
		})

	const updateWorkspaceBudget = (input: {
		readonly confirmed?: boolean
		readonly expected?: Pick<
			TenantWorkspaceBudgetRecord,
			"name" | "action" | "hard_limit" | "soft_limit"
		>
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly soft_limit: number
		readonly hard_limit: number
		readonly action: TenantWorkspaceBudgetAction
		readonly now_ms?: number
	}): TenantBudgetUpdateResult =>
		sql.transaction(() => {
			const existing = getWorkspaceBudget(input.id)
			if (existing === null || existing.workspace_id !== input.workspace_id) {
				return { ok: false as const, error: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { ok: false as const, error: "archived" as const }
			}
			const { expected } = input
			if (
				expected !== undefined &&
				(expected.name !== existing.name ||
					expected.action !== existing.action ||
					expected.hard_limit !== existing.hard_limit ||
					expected.soft_limit !== existing.soft_limit)
			) {
				return { ok: false as const, error: "changed" as const }
			}
			const ts = input.now_ms ?? now()
			const proposed = {
				...existing,
				name: input.name,
				soft_limit: input.soft_limit,
				hard_limit: input.hard_limit,
				action: input.action,
				...(input.hard_limit > existing.hard_limit ? { unpriced_period_key: "" } : {}),
				updated_at: ts,
			}
			if (!input.confirmed && proposed.status === "active" && proposed.action === "block") {
				const period = computeBudgetPeriodKey(existing.window_kind, ts)
				const spent =
					existing.window_kind === "lifetime" || existing.period_key === period
						? existing.spent_units
						: 0
				const blocks = (budget: TenantWorkspaceBudgetRecord) =>
					budget.action === "block" &&
					(spent >= budget.hard_limit || budget.unpriced_period_key === period)
				if (!blocks(existing) && blocks(proposed)) {
					return { ok: false as const, error: "confirmation_required" as const, proposed }
				}
			}
			sql.exec(
				`UPDATE workspace_budgets SET name = ?, soft_limit = ?, hard_limit = ?, action = ?, updated_at = ?${
					input.hard_limit > existing.hard_limit
						? ", unpriced_period_key = '', unpriced_since = ?"
						: ""
				} WHERE id = ?`,
				input.name,
				input.soft_limit,
				input.hard_limit,
				input.action,
				ts,
				...(input.hard_limit > existing.hard_limit ? [ts] : []),
				input.id,
			)
			return { ok: true as const, budget: proposed }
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
				"UPDATE workspace_budgets SET status = 'paused', updated_at = ?, unpriced_period_key = '' WHERE id = ?",
				ts,
				id,
			)
			return {
				ok: true as const,
				budget: { ...existing, status: "paused", unpriced_period_key: "", updated_at: ts },
			}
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
				"UPDATE workspace_budgets SET status = 'active', updated_at = ?, active_since = ?, unpriced_period_key = '' WHERE id = ?",
				ts,
				ts,
				id,
			)
			return {
				ok: true as const,
				budget: { ...existing, status: "active", unpriced_period_key: "", updated_at: ts },
			}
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
		const clauses: Array<string> = ["workspace_id = ?"]
		const bindings: Array<SqlBinding> = [options.workspace_id]
		if (options.include_archived !== true) {
			clauses.push("status IN ('active', 'paused')")
		}
		addAfterPosition(clauses, bindings, order, parsePositionCursor(options.cursor))
		const sqlOrder = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT ${BUDGET_COLUMNS} FROM workspace_budgets WHERE ${clauses.join(" AND ")}
			 ORDER BY created_at ${sqlOrder}, id ${sqlOrder} LIMIT ?`,
			...bindings,
		)
		return positionPage(rows, limit, decodeWorkspaceBudget)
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
		const { stop, priced } = scanBlockingBudgets(input, mode)
		return stop === null
			? priced
				? "guarded"
				: "open"
			: stop.reason === "limit_reached"
				? "blocked"
				: "unpriced"
	}

	// The first blocking budget spent past its limit stops the request; else the first one a request
	// of unknown price stopped for this window, which a runaway check does not count.
	const scanBlockingBudgets = (
		input: {
			readonly workspace_id: string
			readonly agent_id: string
			readonly session_id: string
			readonly now_ms?: number
		},
		mode: "block" | "runaway",
	): BlockingBudgetScan => {
		const ts = input.now_ms ?? now()
		const rows = sqlAll(
			sql,
			`SELECT ${BUDGET_COLUMNS} FROM workspace_budgets
			 WHERE workspace_id = ? AND status = 'active' AND action = 'block' ${APPLIES_TO_SCOPE}
			 ORDER BY created_at ASC, id ASC`,
			input.workspace_id,
			input.agent_id,
			input.session_id,
		)
		let unpriced: TenantWorkspaceBudgetRecord | undefined
		let priced = false
		for (const row of rows) {
			const budget = decodeWorkspaceBudget(row)
			priced ||= budget.metric === "total_spend_micro_usd"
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
				return { stop: { budget, reason: "limit_reached" }, priced }
			}
			if (unpriced === undefined && budget.unpriced_period_key === currentPeriod) {
				unpriced = budget
			}
		}
		return {
			stop:
				mode === "block" && unpriced !== undefined
					? { budget: unpriced, reason: "unpriced_request" }
					: null,
			priced,
		}
	}

	function* matchingBudgets(input: TenantSettleWorkspaceBudgetsInput) {
		const maxCount = clampPageLimit(input.max_count, 100, 200)
		let cursor: { createdAt: number; id: string } | undefined
		for (;;) {
			const rows: Array<SqlRow> = sqlAll(
				sql,
				`SELECT ${BUDGET_COLUMNS}, active_since, unpriced_since FROM workspace_budgets
				 WHERE workspace_id = ? AND status = 'active' ${APPLIES_TO_SCOPE}
				 ${cursor === undefined ? "" : "AND (created_at, id) > (?, ?)"}
				 ORDER BY created_at ASC, id ASC LIMIT ?`,
				input.workspace_id,
				input.agent_id,
				input.session_id,
				...(cursor === undefined ? [] : [cursor.createdAt, cursor.id]),
				maxCount,
			)
			yield* rows
			const last = rows.at(-1)
			if (rows.length < maxCount || last === undefined) {
				return
			}
			cursor = { createdAt: rowNumber(last, "created_at"), id: rowString(last, "id") }
		}
	}

	const settleWorkspaceBudgets = (
		input: TenantSettleWorkspaceBudgetsInput,
	): TenantSettleWorkspaceBudgetsResult => {
		if (input.priced !== false && !input.record_spend && !input.check_runaway) {
			return { recorded_budget_ids: [], runaway: false, alerts: [] }
		}
		const ts = input.now_ms
		return sql.transaction(() => {
			const recordedIds: Array<string> = []
			let runaway = false
			for (const row of matchingBudgets(input)) {
				const budget = decodeWorkspaceBudget(row)
				const currentPeriod = computeBudgetPeriodKey(budget.window_kind, ts)
				// Unknown prices have no debit on this USD budget. Token budgets keep their own receipts.
				if (
					input.priced === false &&
					budget.action === "block" &&
					budget.metric === "total_spend_micro_usd" &&
					ts >= rowNumber(row, "active_since") &&
					ts >= rowNumber(row, "unpriced_since") &&
					computeCalendarPeriodOrder(currentPeriod) >=
						computeCalendarPeriodOrder(budget.unpriced_period_key) &&
					sqlOne(
						sql,
						"INSERT OR IGNORE INTO budget_spend_dedup (budget_id, request_id, recorded_at) VALUES (?, ?, ?) RETURNING 1",
						budget.id,
						input.request_id,
						ts,
					) !== undefined
				) {
					sql.exec(
						"UPDATE workspace_budgets SET unpriced_period_key = ? WHERE id = ?",
						currentPeriod,
						budget.id,
					)
				}
				let currentPeriodKey = budget.period_key
				let currentSpentUnits = budget.spent_units
				// A request settled before the budget was created or last resumed is not its spend.
				if (input.record_spend && rowNumber(row, "active_since") <= ts) {
					const delta = budgetDelta(budget.metric, input)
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
			if (input.record_spend) {
				sql.exec(
					`UPDATE budget_alerts SET request_id = ?
					 WHERE request_id = ? AND budget_id IN (SELECT id FROM workspace_budgets WHERE workspace_id = ?)`,
					input.request_id,
					STORAGE_ALERT_PENDING,
					input.workspace_id,
				)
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
	// =========================================================================
	// 6. Webhooks + Atomic Subscription History + Directory
	// =========================================================================
	const recordSubscriptionHistory = (
		webhookId: string,
		definitionRevision: number,
		occurredAt: number,
		active: boolean,
		eventTypes: string,
		filters: string,
	) => {
		sql.exec(
			"INSERT INTO webhook_subscription_history (webhook_id, definition_revision, occurred_at, active, event_types, filters) VALUES (?, ?, ?, ?, ?, ?)",
			webhookId,
			definitionRevision,
			occurredAt,
			active ? 1 : 0,
			eventTypes,
			filters,
		)
	}

	const getWebhookEndpointRaw = (id: string): TenantWebhookEndpointRecord | null => {
		const row = sqlOne(sql, `SELECT ${WEBHOOK_COLUMNS} FROM webhook_endpoints WHERE id = ?`, id)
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
		readonly filters?: string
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
				`INSERT INTO webhook_endpoints (${WEBHOOK_COLUMNS}) VALUES (?, ?, 'active', ?, ?, ?, ?, 1, 1, ?, 0, '', 0, 0, 0, 0, ?, ?)`,
				input.id,
				input.workspace_id,
				input.url,
				input.description,
				input.event_types,
				input.filters ?? "",
				input.secret_salt,
				ts,
				ts,
			)
			recordSubscriptionHistory(input.id, 1, ts, true, input.event_types, input.filters ?? "")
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
					filters: input.filters ?? "",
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
		readonly filters?: string | null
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
			const nextFilters = input.filters ?? existing.filters
			const reactivated = input.reactivate && existing.status !== "active"
			if (
				nextUrl === existing.url &&
				nextDescription === existing.description &&
				nextEventTypes === existing.event_types &&
				nextFilters === existing.filters &&
				!reactivated
			) {
				return { ok: true as const, webhook: existing, previous: existing }
			}
			const nextStatus: TenantWebhookStatus = reactivated ? "active" : existing.status
			const nextDefRev = existing.definition_revision + 1
			sql.exec(
				`UPDATE webhook_endpoints
				 SET url = ?, description = ?, event_types = ?, filters = ?, status = ?, definition_revision = ?,
				     failure_window_started_at = 0, last_failure_at = 0, consecutive_failures = 0, updated_at = ?
				 WHERE id = ?`,
				nextUrl,
				nextDescription,
				nextEventTypes,
				nextFilters,
				nextStatus,
				nextDefRev,
				ts,
				input.id,
			)
			recordSubscriptionHistory(
				input.id,
				nextDefRev,
				ts,
				nextStatus === "active",
				nextEventTypes,
				nextFilters,
			)
			return {
				ok: true as const,
				previous: existing,
				webhook: {
					...existing,
					url: nextUrl,
					description: nextDescription,
					event_types: nextEventTypes,
					filters: nextFilters,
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
				return { ok: true as const, webhook: existing, previous: existing }
			}
			sql.exec(
				"UPDATE webhook_endpoints SET status = 'paused', updated_at = ? WHERE id = ?",
				ts,
				id,
			)
			recordSubscriptionHistory(
				id,
				existing.definition_revision,
				ts,
				false,
				existing.event_types,
				existing.filters,
			)
			return {
				ok: true as const,
				webhook: { ...existing, status: "paused", updated_at: ts },
				previous: existing,
			}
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
				return { ok: true as const, webhook: existing, previous: existing }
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
			recordSubscriptionHistory(id, nextDefRev, ts, true, existing.event_types, existing.filters)
			return {
				ok: true as const,
				previous: existing,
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
					existing.filters,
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
			const startsWindow =
				existing.failure_window_started_at === 0 ||
				input.observed_at - existing.last_failure_at > FAILURE_WINDOW_MAX_GAP_MS
			const effectiveStart = startsWindow
				? input.observed_at
				: Math.min(input.observed_at, existing.failure_window_started_at)
			const latest = startsWindow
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
					existing.filters,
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
			recordSubscriptionHistory(
				id,
				existing.definition_revision,
				ts,
				false,
				existing.event_types,
				existing.filters,
			)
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
		const clauses: Array<string> = ["workspace_id = ?", "status <> 'deleted'"]
		const bindings: Array<SqlBinding> = [options.workspace_id]
		addAfterPosition(clauses, bindings, order, parsePositionCursor(options.cursor))
		const sqlOrder = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT ${WEBHOOK_COLUMNS} FROM webhook_endpoints WHERE ${clauses.join(" AND ")}
			 ORDER BY created_at ${sqlOrder}, id ${sqlOrder} LIMIT ?`,
			...bindings,
		)
		return positionPage(rows, limit, (row) => applyLazySecretExpiry(decodeWebhookEndpoint(row), ts))
	}

	const getWebhookSubscriptionAt = (
		webhookId: string,
		occurredAt: number,
	): TenantWebhookSubscriptionEntry | null => {
		const row = sqlOne(
			sql,
			`SELECT seq, webhook_id, definition_revision, occurred_at, active, event_types, filters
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
			`SELECT seq, webhook_id, definition_revision, occurred_at, active, event_types, filters
			 FROM webhook_subscription_history
			 WHERE webhook_id = ?
			 ORDER BY seq ASC`,
			webhookId,
		).map(decodeWebhookSubscriptionEntry)

	const members = makeMembership(sql, now, createNamedApiKey, archiveKeysOf)

	return {
		getWorkspace,
		...members,
		...makeDashboardStore(sql, now, getNamedApiKey, members.activeMember),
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
		recordNamedApiKeyUse,
		archiveNamedApiKey,
		listNamedApiKeys,
		getAuditChainHead,
		appendAuditChainRecord,
		getWorkspaceBudget,
		createWorkspaceBudget,
		recordStorageBudgets,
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
		blockingWorkspaceBudget: (input: {
			readonly workspace_id: string
			readonly agent_id: string
			readonly session_id: string
			readonly now_ms?: number
		}) => scanBlockingBudgets(input, "block").stop,
		isRunawayOverWorkspaceBudget: (input: {
			readonly workspace_id: string
			readonly agent_id: string
			readonly session_id: string
			readonly now_ms?: number
		}) => checkWorkspaceBudgetsThreshold(input, "runaway") === "blocked",
		settleWorkspaceBudgets,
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
