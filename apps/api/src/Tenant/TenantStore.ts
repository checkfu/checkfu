import { makeExporters } from "./TenantExporters.ts"
import { makeAgentProfiles } from "./TenantAgentProfiles.ts"
import { makeExperiments } from "./TenantExperiments.ts"
import { makeTenantGoals } from "./TenantGoals.ts"
import { makeTenantHistoryStores } from "./TenantHistoryStores.ts"
import type { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { applyMigrations } from "../Sqlite/Migrations.ts"
import {
	containsText,
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import { DELETED } from "@checkfu/domain/Listing"
import { MAX_SETTLEMENT_BUDGETS } from "@checkfu/domain/Usage"
import { DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS } from "@checkfu/sdk/Limits"
import type { DoSql, SqlBinding, SqlRow } from "../Sqlite/SqlStorage.ts"
import {
	AUDIT_RECORD_COLUMNS,
	WEBHOOK_OUTCOME_DEDUP_RETENTION_MS,
	makeTenantControlPlaneStore,
} from "./TenantControlPlaneStore.ts"
import { makeTenantEvalStore } from "./TenantEvalStore.ts"
import type {
	TenantSettleWorkspaceBudgetsResult,
	TenantWebhookPage,
} from "./TenantControlPlaneStore.ts"
import { TENANT_MIGRATIONS } from "./TenantMigrations.ts"
import { FILE_EXPIRY_JOB_KIND, makeTenantResourceStore } from "./TenantResourceStore.ts"
import type {
	ByteKind,
	TenantAgentVersionRecord,
	TenantEnvironmentRecord,
	TenantFileRecord,
} from "./TenantResourceStore.ts"
import { makeTenantFailureIssues } from "./TenantFailureIssues.ts"
import { makeTenantRunIndex } from "./TenantRunIndex.ts"
import type { TenantRunIndexRecord } from "./TenantRunIndex.ts"
import { addAfterPosition } from "./TenantPages.ts"
import { makeTenantVaultStore } from "./TenantVaultStore.ts"

export * from "./TenantControlPlaneStore.ts"
export type { EvalRunRow, EvalSetRow, EvalSetSummaryRow } from "./TenantEvalStore.ts"
export * from "./TenantResourceStore.ts"
export * from "./TenantVaultStore.ts"

/** Prefix prepended to tenant-routed API keys (`cfk_<tenantId>.<secret>`). */
const TENANT_KEY_PREFIX = "cfk_"
/** Retention window in milliseconds for workspace audit hash-chain records (30 days). */
export const AUDIT_RECORD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** Retention window in milliseconds for tenant control-plane idempotency keys (24 hours). */
export const IDEMPOTENCY_KEY_RETENTION_MS = 24 * 60 * 60 * 1000
/** Retention window in milliseconds for workspace budget settlement deduplication rows (35 days). */
export const BUDGET_SPEND_DEDUP_RETENTION_MS = 35 * 24 * 60 * 60 * 1000
/** Days of raw `usage_ledger` rows kept; older usage is read from the daily rollup. */
export const USAGE_LEDGER_RETENTION_DAYS = 35
/** Days of `usage_day_totals` rollup rows kept. */
export const USAGE_DAILY_RETENTION_DAYS = 400
/** Most groups one grouped usage read returns. */
export const MAX_USAGE_GROUPS = 100
/** Most sessions one usage read names; each read walks the workspace's usage of the whole range. */
export const MAX_USAGE_SESSIONS = 1000

/** Keeps the first `limit` groups, and says when that leaves some out. */
export const limitUsageGroups = <A>(groups: ReadonlyArray<A>, limit: number) => ({
	groups: groups.slice(0, limit),
	...(groups.length > limit ? { groups_truncated: true as const } : {}),
})
/** Grace window in milliseconds before soft-deleted `listing` tombstones are pruned (30 days). */
export const LISTING_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** Retention window in milliseconds for superseded or deleted webhook subscription history rows (30 days). */
export const WEBHOOK_SUBSCRIPTION_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** Maximum rows pruned per table in a single retention maintenance tick. */
export const TENANT_RETENTION_PRUNE_BATCH = 500
/** Recurring interval in milliseconds between scheduled `TenantDO` retention maintenance ticks (24 hours). */
export const TENANT_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000
/** Shortest wait in milliseconds before the next tick, so an expired idempotency key outlives its 24 hours by at most this. */
const TENANT_RETENTION_MIN_INTERVAL_MS = 60 * 60 * 1000
/** Follow-up delay in milliseconds when a retention batch hits its limit and more backlog remains. */
export const TENANT_RETENTION_CONTINUATION_DELAY_MS = 5000
/** Alarm job kind used by `TenantDO` to expire rotated previous webhook secrets. */
export const TENANT_WEBHOOK_EXPIRE_SECRET_JOB_KIND = "webhook_expire_secret"
/** Workspaces whose storage one pass of the daily storage count measures. */
const TENANT_STORAGE_COUNT_BATCH = 20
/** Alarm job kind used by `TenantDO` for the daily count of each workspace's stored bytes. */
export const TENANT_STORAGE_COUNT_JOB_KIND = "tenant_storage_count"
/**
 * What an erased workspace's own object keeps: its schema, the marks that refuse a late write, and
 * the ids of deleted files, artifacts, sessions and tokens. None holds anything a person wrote.
 */
const KEPT_AFTER_ERASURE = new Set([
	"schema_meta",
	"schema_compat",
	"tenant_meta",
	"workspace_byte_erasure",
	"files_v2",
	"artifacts_v2",
	"retired_sessions",
	"session_token_cutoffs",
])

/** Singleton `alarm_jobs` identifier for the daily storage count. */
const TENANT_STORAGE_COUNT_JOB_ID = "tenant:storage-count"
/** Alarm job kind used by `TenantDO` for recurring retention pruning. */
const TENANT_RETENTION_PRUNE_JOB_KIND = "tenant_retention_prune"
/** Singleton `alarm_jobs` identifier for recurring `TenantDO` retention maintenance. */
const TENANT_RETENTION_PRUNE_JOB_ID = "tenant:retention-prune"

/** The listing row that marks a file as deleted, so that lists leave it out. */
export const fileDeletedListingRow = (
	id: string,
	workspaceId: string,
	deletedAt: number,
): TenantListingUpsertRow => ({
	kind: "file",
	id,
	workspace_id: workspaceId,
	created_at: deletedAt,
	agent_id: null,
	status: DELETED,
	resource_created_at: null,
	resource_name_search: null,
	resource_name_version: null,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: null,
	file_session_id: null,
	deployment_id: null,
	run_trigger: null,
	run_has_error: null,
	run_status: null,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
})

/** Parsed routing components extracted from a tenant-scoped API key. */
export interface ParsedTenantApiKey {
	readonly tenantId: string
	readonly secret: string
	readonly prefix: string
}

/**
 * Parses tenant-routed API keys of the form `cfk_<tenantId>.<secret>` so edge ingress can route
 * straight to `TenantDO(tenantId)` without a central lookup table.
 */
export const parseTenantApiKey = (rawKey: string): ParsedTenantApiKey | null => {
	if (!rawKey.startsWith(TENANT_KEY_PREFIX)) {
		return null
	}
	const body = rawKey.slice(TENANT_KEY_PREFIX.length)
	const dot = body.indexOf(".")
	if (dot <= 0 || dot === body.length - 1) {
		return null
	}
	const tenantId = body.slice(0, dot)
	const secret = body.slice(dot + 1)
	if (!/^[a-zA-Z0-9_-]{2,64}$/.test(tenantId) || secret.length < 16) {
		return null
	}
	return {
		tenantId,
		secret,
		prefix: `${TENANT_KEY_PREFIX}${tenantId}.${secret.slice(0, 8)}`,
	}
}

/** Denormalized index row upserted into `TenantDO` for cross-resource listing queries. */
export interface TenantListingUpsertRow {
	readonly kind: string
	readonly id: string
	readonly workspace_id: string
	readonly created_at: number
	readonly agent_id: string | null
	readonly status: number
	readonly resource_created_at: number | null
	readonly resource_name_search: string | null
	readonly resource_name_version: number | null
	readonly session_agent_version: number | null
	readonly session_title_search: string | null
	readonly file_name_search: string | null
	readonly file_session_id: string | null
	readonly deployment_id: string | null
	readonly run_trigger: string | null
	readonly run_has_error: number | null
	readonly run_status: string | null
	readonly session_status: string | null
	readonly session_status_seq: number | null
	readonly session_requires_action: number | null
}

/** Association linking a session to a mounted memory store or one of its vaults, for listing filters. */
export type TenantListingSessionLink =
	| { readonly session_id: string; readonly memory_store_id: string }
	| { readonly session_id: string; readonly vault_id: string }

/** Filter and ordering parameters for paginating `TenantDO` listing index rows. */
export interface TenantListingFilter {
	readonly kind: string
	readonly workspace_id?: string
	readonly include_archived: boolean
	readonly agent_id: string | null
	readonly agent_version?: number
	readonly name_contains?: string
	readonly title_contains?: string
	readonly filename_contains?: string
	readonly deployment_id?: string
	readonly session_id?: string
	readonly trigger_type?: string
	readonly has_error?: boolean
	readonly run_status?: string
	readonly run_statuses?: ReadonlyArray<string>
	readonly statuses?: ReadonlyArray<string>
	readonly requires_action?: boolean
	readonly memory_store_id?: string
	readonly vault_id?: string
	readonly created_from?: number
	readonly created_through?: number
	readonly order: "asc" | "desc"
}

/** Keyset entry returned from a paginated `TenantDO` listing query. */
export interface TenantListingEntry {
	readonly id: string
	readonly created_at: number
}

/** Persisted row in a workspace's tamper-evident audit hash chain. */
export interface TenantAuditChainRow {
	readonly id: string
	readonly workspace_id: string
	readonly sequence: number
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
 * Settled model usage ledger row recorded per request inside `TenantDO`. A request made by an
 * Automation run names the run and has an empty session and agent.
 */
export interface TenantUsageLedgerRow {
	readonly actor?: string | null
	readonly id: string
	readonly workspace_id: string
	readonly session_id: string
	readonly agent_id: string
	readonly automation_id?: string
	readonly automation_run_id?: string
	readonly model: string
	readonly input_tokens: number
	readonly output_tokens: number
	readonly total_tokens: number
	/** The request's known cost; 0 for an unpriced one. */
	readonly cost_micro_usd: number
	/** No price was known for the request, so its cost is not in `cost_micro_usd`. Absent means priced. */
	readonly unpriced?: boolean
	readonly occurred_at_ms: number
}

/** Time a session's machine spent running one tool call, recorded once per call. */
/** What a time usage row measured: a session's machine running a tool call, or its agent running a turn. */
type TenantTimeMeter = "machine" | "agent"

const TIME_USAGE_TABLE = {
	machine: "machine_usage",
	agent: "agent_usage",
} as const satisfies Record<TenantTimeMeter, string>

/** One tool call's machine time, or one running stretch of a turn, keyed by the event that ended it. */
export interface TenantTimeUsageRow {
	readonly id: string
	readonly workspace_id: string
	readonly session_id: string
	readonly agent_id: string
	readonly automation_id?: string
	readonly meter: TenantTimeMeter
	readonly duration_ms: number
	readonly occurred_at_ms: number
}

/** Time-range and resource scope filters for querying tenant usage ledger rows. */
export interface TenantUsageLedgerFilter {
	readonly workspace_id: string
	readonly from_ms?: number
	readonly to_ms?: number
	readonly agent_id?: string
	readonly session_id?: string
	/** Only these sessions, at most `MAX_USAGE_SESSIONS`. A read grouped by session answers every one of them. */
	readonly session_ids?: ReadonlyArray<string>
	readonly automation_id?: string
}

/** Paging and grouping options of a usage ledger read. */
export interface TenantUsageListOptions {
	readonly limit?: number
	readonly page?: Pick<TenantUsageLedgerRow, "occurred_at_ms" | "id">
	readonly group_by?: TenantUsageGroupBy
}

/** Dimension a usage read can be grouped by. */
type TenantUsageGroupBy = "agent" | "model" | "session" | "actor"

/** Totals of one group of a grouped usage read; an empty key is a request with no such resource. */
interface TenantUsageGroup extends TenantUsageTotals {
	readonly key: string
}

/** Aggregated request, token, and micro-USD cost totals for a usage ledger query. */
export interface TenantUsageTotals {
	readonly requests: number
	/** Requests with no known price, whose cost `cost_micro_usd` leaves out. */
	readonly unpriced_requests: number
	readonly input_tokens: number
	readonly output_tokens: number
	readonly total_tokens: number
	readonly cost_micro_usd: number
}

/** Input for folding turn-start workspace admission, agent version, environment, and webhook page reads. */
export interface TenantTurnContextInput {
	readonly workspace_id: string
	readonly agent_id: string
	readonly agent_version: number
	readonly environment_id: string
	readonly include_workspace_paused: boolean
	readonly webhook_limit: number | null
	/** Counts this session as running unless the workspace already runs its limit of sessions. */
	readonly claim_running?: TenantRunningClaimInput
	readonly now_ms?: number
}

/**
 * How long a claim counts a session as running before its own status sync must have
 * arrived. Status syncs are delivered within seconds; an expired claim stops counting.
 */
const RUNNING_CLAIM_TTL_MS = 60_000

interface RunningClaimOutcome {
	readonly ok: boolean
	readonly seq: number | null
	readonly at_limit: boolean
}

interface PendingRunningClaim {
	readonly session_id: string
	readonly workspace_id: string
	readonly seq: number
	readonly expires_at: number
}

/** A session asking to be counted as running before its turn starts. */
export interface TenantRunningClaimInput {
	readonly session_id: string
	/** Status sequence of the claim, on the same clock as the session's later status syncs. */
	readonly seq: number
	/** The workspace's running-session limit, or null to read it from this object's workspace row. */
	readonly limit: number | null
	/** A refused claim waits in the workspace's admission queue until this time instead of being refused. */
	readonly queue_until?: number
	/** The same, for a claim that waits only when this object's workspace row says so. */
	readonly queue_until_by_default?: number
}

/** Where a session waits in its workspace's admission queue, 1 for the head. */
export interface TenantAdmissionPlace {
	readonly position: number
	readonly queued_at: number
	readonly expires_at: number
}

/** Combined turn-start metadata returned by `TenantDO.readTurnContext`. */
export interface TenantTurnContextResult {
	readonly workspace_paused: boolean
	readonly agent_version: TenantAgentVersionRecord | null
	readonly environment: TenantEnvironmentRecord | null
	readonly webhooks: TenantWebhookPage | null
	/** The running-session limit when the claim was refused because the workspace runs that many, else null. */
	readonly concurrency_limited: number | null
	/** Status sequence the session was counted running at, or null when it already was or no claim was made. */
	readonly running_claim_seq: number | null
	/** True when this turn takes the workspace's last running-session slot. */
	readonly running_at_limit: boolean
	/** The workspace's archive setting when this read loaded the workspace, else null. */
	readonly event_archive_after_turns: number | null
	/** Where the refused claim waits when it asked to queue, else null. */
	readonly admission?: TenantAdmissionPlace | null
}

/** Cursor-paginated page of workspace audit hash chain rows. */
export interface TenantAuditChainPage {
	readonly records: ReadonlyArray<TenantAuditChainRow>
	readonly next_page: string | null
}

/** Keyset-paginated chronological page of workspace audit hash chain rows. */
export interface TenantAuditChainChronologicalPage {
	readonly records: ReadonlyArray<TenantAuditChainRow>
	readonly next_after_sequence: number | null
}

/** Which records of a workspace to read; `to_ms` is exclusive. */
export interface AuditFilter {
	readonly action?: string
	readonly actor_id?: string
	readonly resource_id?: string
	readonly from_ms?: number
	readonly to_ms?: number
}

/** Options for keyset-paginated chronological audit chain reads inside `TenantDO`. */
export interface TenantAuditChainChronologicalOptions extends AuditFilter {
	readonly after_sequence?: number
	readonly limit?: number
}

/** Bucket granularity for `TenantDO` usage time-series aggregation. */
export type TenantUsageSeriesGranularity = "hour" | "day"

/** Aggregated usage totals for a single time bucket returned by `TenantDO`. */
export interface TenantUsageSeriesBucket {
	readonly bucket_start_ms: number
	readonly requests: number
	readonly unpriced_requests: number
	readonly input_tokens: number
	readonly output_tokens: number
	readonly total_tokens: number
	readonly cost_micro_usd: number
	readonly machine_ms: number
	readonly agent_ms: number
	/** The workspace's stored bytes as counted on the day this bucket holds the start of, if it was counted. */
	readonly storage: TenantStorageCount | null
}

/** A workspace's stored bytes by kind, as counted once on one UTC day. */
export interface TenantStorageCount {
	readonly day_start_ms: number
	readonly files_bytes: number
	readonly artifacts_bytes: number
	readonly memories_bytes: number
}

/** What one pass of `TenantStore.countStorage` did. */
export interface TenantStorageCountReport {
	readonly counted: number
	/** Workspaces are left to count today: the pass stopped at its limit. */
	readonly has_more: boolean
	/** Some workspace stores bytes, so tomorrow's count is worth taking. */
	readonly has_storage: boolean
}

/** Aggregated time-series buckets and overall totals returned by `TenantDO`. */
export interface TenantUsageSeriesResult {
	readonly totals: TenantUsageTotals
	readonly machine_ms: number
	readonly agent_ms: number
	readonly buckets: ReadonlyArray<TenantUsageSeriesBucket>
}

/** Per-table deletion counts and continuation flags returned by `TenantStore.pruneExpiredRetentionData`. */
export interface TenantRetentionPruneReport {
	readonly audit_records_pruned: number
	readonly idempotency_keys_pruned: number
	readonly budget_spend_dedup_pruned: number
	readonly listing_tombstones_pruned: number
	readonly session_listing_memory_pruned: number
	readonly webhook_subscription_history_pruned: number
	readonly webhook_outcome_dedup_pruned: number
	readonly usage_ledger_pruned: number
	readonly usage_daily_pruned: number
	readonly usage_actor_daily_pruned: number
	readonly has_more: boolean
	readonly has_retained_data: boolean
	/** When the oldest idempotency key still held was stored. */
	readonly oldest_idempotency_key_at: number | null
}

/** Paginated usage ledger entries paired with aggregate totals across the matching filter. */
export interface TenantUsageListResult {
	readonly totals: TenantUsageTotals
	/** Milliseconds the sessions' machines ran tool calls, under the same filter. */
	readonly machine_ms: number
	/** Milliseconds the sessions' turns spent running, under the same filter. */
	readonly agent_ms: number
	/** The workspace's latest storage count at or before the filter's end; null for a filter narrower than the workspace. */
	readonly storage: TenantStorageCount | null
	readonly entries: ReadonlyArray<TenantUsageLedgerRow>
	readonly groups?: ReadonlyArray<TenantUsageGroup>
	/** The workspace has groups that `groups` leaves out. */
	readonly groups_truncated?: true
	readonly next_page: string | null
}

const formatUsageLedgerCursor = (row: TenantUsageLedgerRow): string =>
	`${row.occurred_at_ms}:${row.id}`

const decodeAuditChainRow = (row: SqlRow): TenantAuditChainRow => ({
	id: rowString(row, "id"),
	workspace_id: rowString(row, "workspace_id"),
	sequence: rowNumber(row, "sequence"),
	action: rowString(row, "action"),
	actor_id: rowString(row, "actor_id"),
	resource_id: rowString(row, "resource_id"),
	detail_json: rowString(row, "detail_json"),
	previous_head_hash: rowString(row, "previous_head_hash"),
	content_hash: rowString(row, "content_hash"),
	head_hash: rowString(row, "head_hash"),
	redaction_target_record_id: rowString(row, "redaction_target_record_id"),
	redaction_original_hash: rowString(row, "redaction_original_hash"),
	redaction_replacement_hash: rowString(row, "redaction_replacement_hash"),
	occurred_at_ms: rowNumber(row, "occurred_at_ms"),
})

const decodeUsageLedgerRow = (row: SqlRow): TenantUsageLedgerRow => ({
	id: rowString(row, "id"),
	workspace_id: rowString(row, "workspace_id"),
	session_id: rowString(row, "session_id"),
	agent_id: rowString(row, "agent_id"),
	automation_id: rowString(row, "automation_id"),
	automation_run_id: rowString(row, "automation_run_id"),
	model: rowString(row, "model"),
	input_tokens: rowNumber(row, "input_tokens"),
	output_tokens: rowNumber(row, "output_tokens"),
	total_tokens: rowNumber(row, "total_tokens"),
	cost_micro_usd: rowNumber(row, "cost_micro_usd"),
	unpriced: rowNumber(row, "unpriced") === 1,
	occurred_at_ms: rowNumber(row, "occurred_at_ms"),
})

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

const floorDay = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS

const STORAGE_COLUMNS = "day_start_ms, files_bytes, artifacts_bytes, memories_bytes"

const decodeStorageCount = (row: SqlRow): TenantStorageCount => ({
	day_start_ms: rowNumber(row, "day_start_ms"),
	files_bytes: rowNumber(row, "files_bytes"),
	artifacts_bytes: rowNumber(row, "artifacts_bytes"),
	memories_bytes: rowNumber(row, "memories_bytes"),
})

/** The stored bytes of one workspace by kind: ready files, each artifact's current version, present memories. */
const STORAGE_SUMS = {
	files_bytes:
		"SELECT COALESCE(SUM(size), 0) AS bytes FROM files_v2 WHERE workspace_id = ? AND status = 'ready'",
	artifacts_bytes:
		"SELECT COALESCE(SUM(total_bytes), 0) AS bytes FROM artifacts_v2 WHERE workspace_id = ? AND status = 'active'",
	memories_bytes: `SELECT COALESCE(SUM(m.content_size_bytes), 0) AS bytes
		FROM memory_stores_v2 s JOIN memories_v2 m ON m.memory_store_id = s.id AND m.status = 'present'
		WHERE s.workspace_id = ? AND s.status = 'active'`,
} as const satisfies Record<Exclude<keyof TenantStorageCount, "day_start_ms">, string>

/** A usage filter narrower than the workspace has no storage of its own. */
const isWholeWorkspace = (filter: TenantUsageLedgerFilter): boolean =>
	filter.agent_id === undefined &&
	filter.session_id === undefined &&
	filter.session_ids === undefined &&
	filter.automation_id === undefined

const bucketStartSql = (sizeMs: number): string =>
	`CASE
		WHEN CAST(occurred_at_ms AS INTEGER) >= 0 OR (CAST(occurred_at_ms AS INTEGER) % ${sizeMs}) = 0
			THEN (CAST(occurred_at_ms AS INTEGER) / ${sizeMs}) * ${sizeMs}
		ELSE ((CAST(occurred_at_ms AS INTEGER) / ${sizeMs}) - 1) * ${sizeMs}
	END`

const usageScopePredicates = (filter: TenantUsageLedgerFilter) => {
	const clauses: Array<string> = ["workspace_id = ?"]
	const bindings: Array<SqlBinding> = [filter.workspace_id]
	if (filter.agent_id !== undefined) {
		clauses.push("agent_id = ?")
		bindings.push(filter.agent_id)
	}
	if (filter.session_id !== undefined) {
		clauses.push("session_id = ?")
		bindings.push(filter.session_id)
	}
	if (filter.session_ids !== undefined) {
		clauses.push("session_id IN (SELECT value FROM json_each(?))")
		bindings.push(JSON.stringify(filter.session_ids))
	}
	if (filter.automation_id !== undefined) {
		clauses.push("automation_id = ?")
		bindings.push(filter.automation_id)
	}
	return { clauses, bindings }
}

const usageLedgerPredicates = (filter: TenantUsageLedgerFilter) => {
	const { clauses, bindings } = usageScopePredicates(filter)
	if (filter.from_ms !== undefined) {
		clauses.push("occurred_at_ms >= ?")
		bindings.push(filter.from_ms)
	}
	if (filter.to_ms !== undefined) {
		clauses.push("occurred_at_ms <= ?")
		bindings.push(filter.to_ms)
	}
	return { clauses, bindings }
}

const USAGE_SOURCE_COLUMNS = "agent_id, session_id, model"
const USAGE_SUM_COLUMNS = `COALESCE(SUM(requests), 0) AS requests,
	COALESCE(SUM(unpriced_requests), 0) AS unpriced_requests,
	COALESCE(SUM(input_tokens), 0) AS input_tokens,
	COALESCE(SUM(output_tokens), 0) AS output_tokens,
	COALESCE(SUM(total_tokens), 0) AS total_tokens,
	COALESCE(SUM(cost_micro_usd), 0) AS cost_micro_usd`

const usageLedgerSource = (
	clauses: ReadonlyArray<string>,
	bindings: ReadonlyArray<SqlBinding>,
	bucketMs: number,
) => ({
	sql: `SELECT ${bucketStartSql(bucketMs)} AS bucket_start_ms, ${USAGE_SOURCE_COLUMNS}, COALESCE(actor, '') AS actor,
		1 AS requests, unpriced AS unpriced_requests, input_tokens, output_tokens, total_tokens, cost_micro_usd
		FROM usage_ledger WHERE ${clauses.join(" AND ")}`,
	bindings,
})

/**
 * How a day-resolution read splits its range: `daily` selects the whole days of `usage_day_totals`, and
 * `edges` the raw rows of the partial days at either end, null when there are none. A partial day whose
 * raw rows are past retention is read whole from the rollup. A range without a whole day has no `daily`.
 */
const usageDayRange = (filter: TenantUsageLedgerFilter, nowMs: number) => {
	const horizon = floorDay(nowMs) - USAGE_LEDGER_RETENTION_DAYS * DAY_MS
	const { from_ms: from, to_ms: to } = filter
	const fromDay =
		from === undefined
			? undefined
			: floorDay(from) < horizon
				? floorDay(from)
				: floorDay(from + DAY_MS - 1)
	const toDayExclusive =
		to === undefined ? undefined : floorDay(to) < horizon ? floorDay(to) + DAY_MS : floorDay(to + 1)
	const scope = usageScopePredicates(filter)
	const raw = usageLedgerPredicates(filter)
	if (fromDay !== undefined && toDayExclusive !== undefined && fromDay >= toDayExclusive) {
		return { daily: null, edges: raw }
	}
	const dailyClauses = [...scope.clauses]
	const dailyBindings = [...scope.bindings]
	const covered: Array<string> = []
	const coveredBindings: Array<SqlBinding> = []
	if (fromDay !== undefined) {
		dailyClauses.push("day_start_ms >= ?")
		dailyBindings.push(fromDay)
		covered.push("occurred_at_ms >= ?")
		coveredBindings.push(fromDay)
	}
	if (toDayExclusive !== undefined) {
		dailyClauses.push("day_start_ms < ?")
		dailyBindings.push(toDayExclusive)
		covered.push("occurred_at_ms < ?")
		coveredBindings.push(toDayExclusive)
	}
	return {
		daily: { clauses: dailyClauses, bindings: dailyBindings },
		edges:
			covered.length === 0
				? null
				: {
						clauses: [...raw.clauses, `NOT (${covered.join(" AND ")})`],
						bindings: [...raw.bindings, ...coveredBindings],
					},
	}
}

/** The ledger rows of one person. The other usage tables name no person. */
const ofActor = (
	{
		clauses,
		bindings,
	}: { readonly clauses: ReadonlyArray<string>; readonly bindings: ReadonlyArray<SqlBinding> },
	actor: string | undefined,
) =>
	actor === undefined
		? { clauses, bindings }
		: { clauses: [...clauses, "actor = ?"], bindings: [...bindings, actor] }

/** One person's usage by day, from the same split as `usageDailySource`. Whole days name no model. */
const actorDailySource = (filter: TenantUsageLedgerFilter, nowMs: number, actor: string) => {
	const { daily, edges } = usageDayRange(filter, nowMs)
	const parts = []
	if (daily !== null) {
		const { clauses, bindings } = ofActor(daily, actor)
		parts.push({
			sql: `SELECT day_start_ms AS bucket_start_ms, agent_id, session_id, '' AS model, actor,
				requests, unpriced_requests, input_tokens, output_tokens, total_tokens, cost_micro_usd
				FROM usage_actor_day_totals WHERE ${clauses.join(" AND ")}`,
			bindings,
		})
	}
	if (edges !== null) {
		const { clauses, bindings } = ofActor(edges, actor)
		parts.push(usageLedgerSource(clauses, bindings, DAY_MS))
	}
	return {
		sql: parts.map((part) => part.sql).join(" UNION ALL "),
		bindings: parts.flatMap((part) => part.bindings),
	}
}

const usageDailySource = (filter: TenantUsageLedgerFilter, nowMs: number, byActor = false) => {
	const range = usageDayRange(filter, nowMs)
	if (range.daily === null) {
		return usageLedgerSource(range.edges.clauses, range.edges.bindings, DAY_MS)
	}
	const edges =
		range.edges === null
			? null
			: usageLedgerSource(range.edges.clauses, range.edges.bindings, DAY_MS)
	const where = range.daily.clauses.join(" AND ")
	// Named actors are a subset of the original totals. Subtract that subset from the
	// unnamed group so historical days and writes from older servers still reconcile.
	const daily =
		`SELECT day_start_ms AS bucket_start_ms, ${USAGE_SOURCE_COLUMNS}, '' AS actor,
		requests, unpriced_requests, input_tokens, output_tokens, total_tokens, cost_micro_usd
		FROM usage_day_totals WHERE ${where}` +
		(byActor
			? `
        UNION ALL SELECT day_start_ms, agent_id, session_id, '', CASE WHEN sign = 1 THEN actor ELSE '' END,
            sign * requests, sign * unpriced_requests, sign * input_tokens, sign * output_tokens,
            sign * total_tokens, sign * cost_micro_usd
        FROM usage_actor_day_totals CROSS JOIN (SELECT 1 AS sign UNION ALL SELECT -1)
        WHERE ${where}`
			: "")
	const dailyBindings = byActor
		? [...range.daily.bindings, ...range.daily.bindings]
		: range.daily.bindings
	return edges === null
		? { sql: daily, bindings: dailyBindings }
		: {
				sql: `${daily} UNION ALL ${edges.sql}`,
				bindings: [...dailyBindings, ...edges.bindings],
			}
}

const timeUsageSource = (
	clauses: ReadonlyArray<string>,
	bindings: ReadonlyArray<SqlBinding>,
	bucketMs: number,
) => {
	const where = clauses.join(" AND ")
	return {
		sql: `SELECT ${bucketStartSql(bucketMs)} AS bucket_start_ms, duration_ms AS machine_ms, 0 AS agent_ms
			FROM machine_usage WHERE ${where}
			UNION ALL
			SELECT ${bucketStartSql(bucketMs)} AS bucket_start_ms, 0 AS machine_ms, duration_ms AS agent_ms
			FROM agent_usage WHERE ${where}`,
		bindings: [...bindings, ...bindings],
	}
}

/** Machine and agent time by day, from the same split as `usageDailySource`. */
const timeDailySource = (filter: TenantUsageLedgerFilter, nowMs: number) => {
	const { daily, edges } = usageDayRange(filter, nowMs)
	const parts = [
		...(daily === null
			? []
			: [
					{
						sql: `SELECT day_start_ms AS bucket_start_ms, machine_ms, agent_ms
							FROM usage_day_totals WHERE ${daily.clauses.join(" AND ")} AND model = ''`,
						bindings: daily.bindings,
					},
				]),
		...(edges === null ? [] : [timeUsageSource(edges.clauses, edges.bindings, DAY_MS)]),
	]
	return {
		sql: parts.map((part) => part.sql).join(" UNION ALL "),
		bindings: parts.flatMap((part) => part.bindings),
	}
}

const USAGE_GROUP_COLUMN = {
	actor: "actor",
	agent: "agent_id",
	model: "model",
	session: "session_id",
} as const satisfies Record<TenantUsageGroupBy, string>

const decodeUsageTotals = (row: SqlRow | undefined): TenantUsageTotals =>
	row === undefined
		? {
				requests: 0,
				unpriced_requests: 0,
				input_tokens: 0,
				output_tokens: 0,
				total_tokens: 0,
				cost_micro_usd: 0,
			}
		: {
				requests: rowNumber(row, "requests"),
				unpriced_requests: rowNumber(row, "unpriced_requests"),
				input_tokens: rowNumber(row, "input_tokens"),
				output_tokens: rowNumber(row, "output_tokens"),
				total_tokens: rowNumber(row, "total_tokens"),
				cost_micro_usd: rowNumber(row, "cost_micro_usd"),
			}

/** Persisted tenant API key metadata record (excluding raw secret material). */
export interface ApiKeyRecord {
	readonly id: string
	readonly prefix: string
	readonly name: string
	readonly scopesJson: string
	readonly expiresAt: number | null
	readonly revokedAt: number | null
	readonly lastUsedAt: number | null
	readonly createdAt: number
}

const decodeApiKey = (row: SqlRow): ApiKeyRecord => ({
	id: rowString(row, "id"),
	prefix: rowString(row, "prefix"),
	name: rowString(row, "name"),
	scopesJson: rowString(row, "scopes_json"),
	expiresAt: rowNullableNumber(row, "expires_at"),
	revokedAt: rowNullableNumber(row, "revoked_at"),
	lastUsedAt: rowNullableNumber(row, "last_used_at"),
	createdAt: rowNumber(row, "created_at"),
})

const auditWhere = (workspaceId: string, filter: AuditFilter = {}) => {
	const clauses: Array<string> = []
	const bindings: Array<SqlBinding> = []
	const where = (clause: string, value: SqlBinding | undefined): void => {
		if (value !== undefined) {
			clauses.push(clause)
			bindings.push(value)
		}
	}
	where("workspace_id = ?", workspaceId)
	where("action = ?", filter.action)
	where("actor_id = ?", filter.actor_id)
	where("resource_id = ?", filter.resource_id)
	where("occurred_at_ms >= ?", filter.from_ms)
	where("occurred_at_ms < ?", filter.to_ms)
	return { clauses, bindings }
}

/** Creates the composite SQLite store powering a single `TenantDO` instance. */
export const makeTenantStore = (sql: DoSql, now: () => number = Date.now) => {
	const migrationReport = applyMigrations(sql, TENANT_MIGRATIONS, now())

	// --- API Keys ---
	const createApiKey = (input: {
		readonly id: string
		readonly prefix: string
		readonly keyHash: string
		readonly name: string
		readonly scopesJson?: string
		readonly expiresAt?: number | null
	}): ApiKeyRecord => {
		const ts = now()
		sql.exec(
			"INSERT INTO api_keys (id, prefix, key_hash, name, scopes_json, expires_at, revoked_at, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)",
			input.id,
			input.prefix,
			input.keyHash,
			input.name,
			input.scopesJson ?? "[]",
			input.expiresAt ?? null,
			ts,
		)
		return {
			id: input.id,
			prefix: input.prefix,
			name: input.name,
			scopesJson: input.scopesJson ?? "[]",
			expiresAt: input.expiresAt ?? null,
			revokedAt: null,
			lastUsedAt: null,
			createdAt: ts,
		}
	}

	const verifyApiKeyHash = (keyHash: string): ApiKeyRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, prefix, name, scopes_json, expires_at, revoked_at, last_used_at, created_at FROM api_keys WHERE key_hash = ?",
			keyHash,
		)
		if (row === undefined) {
			return null
		}
		const key = decodeApiKey(row)
		const ts = now()
		if (key.revokedAt !== null) {
			return null
		}
		if (key.expiresAt !== null && key.expiresAt <= ts) {
			return null
		}
		return key
	}

	const revokeApiKey = (id: string): boolean => {
		const existing = sqlOne(sql, "SELECT id, revoked_at FROM api_keys WHERE id = ?", id)
		if (existing === undefined) {
			return false
		}
		if (rowNullableNumber(existing, "revoked_at") === null) {
			sql.exec("UPDATE api_keys SET revoked_at = ? WHERE id = ?", now(), id)
		}
		return true
	}

	/** The issue time, in seconds, a session's tokens need from now on: every one issued before it is refused. */
	const cutSessionTokens = (sessionId: string, notBefore: number): number => {
		sql.exec(
			"INSERT INTO session_token_cutoffs (session_id, not_before) VALUES (?, ?) ON CONFLICT (session_id) DO UPDATE SET not_before = MAX(not_before, excluded.not_before)",
			sessionId,
			notBefore,
		)
		return sessionTokensNotBefore(sessionId) ?? notBefore
	}

	/** The issue time, in seconds, before which a session's tokens are refused; null when none was ever cut. */
	const sessionTokensNotBefore = (sessionId: string): number | null => {
		const row = sqlOne(
			sql,
			"SELECT not_before FROM session_token_cutoffs WHERE session_id = ?",
			sessionId,
		)
		return row === undefined ? null : rowNullableNumber(row, "not_before")
	}

	// While a change crosses the object boundary every event must reconsider this target.
	const editingPlatform = (id: string, workspace: string) => {
		const row = sqlOne(
			sql,
			"UPDATE listing SET platform_known=0,platform_epoch=platform_epoch+1 WHERE kind='automation' AND id=? AND workspace_id=? RETURNING platform_epoch",
			id,
			workspace,
		)
		return row === undefined ? 0 : rowNumber(row, "platform_epoch")
	}
	const indexPlatform = (input: {
		readonly id: string
		readonly workspace: string
		readonly events: ReadonlyArray<string>
		readonly epoch: number
	}) =>
		sql.transaction(() => {
			const { id, workspace, epoch } = input

			if (
				!sqlOne(
					sql,
					"UPDATE listing SET platform_known=1 WHERE kind='automation' AND id=? AND workspace_id=? AND platform_epoch=? AND platform_known=0 RETURNING id",
					id,
					workspace,
					epoch,
				)
			) {
				return
			}
			sql.exec("DELETE FROM platform_targets WHERE id=?", id)
			for (const event of new Set(input.events)) {
				sql.exec("INSERT INTO platform_targets VALUES(?,?,?)", workspace, event, id)
			}
		})
	const platformPage = (workspace: string, event: string, after: string, take: number) =>
		sqlAll(
			sql,
			`
SELECT id,platform_epoch FROM listing WHERE workspace_id=? AND kind='automation' AND status=0 AND platform_known=0 AND id>?
UNION ALL
SELECT t.id,NULL FROM platform_targets t JOIN listing l ON l.id=t.id AND l.kind='automation'
WHERE t.workspace=? AND t.event=? AND t.id>? AND l.workspace_id=t.workspace AND l.status=0 AND l.platform_known=1
ORDER BY 1 LIMIT ?`,
			workspace,
			after,
			workspace,
			event,
			after,
			take,
		).map((row) => ({ id: rowString(row, "id"), epoch: rowNullableNumber(row, "platform_epoch") }))

	const usageErased = (workspace: string) =>
		sqlOne(
			sql,
			"SELECT 1 FROM workspace_byte_erasure WHERE workspace_id=? AND usage_erased=1",
			workspace,
		) !== undefined

	// A deleted listing owns the pending identity until retention transfers it to retired_sessions.
	const pendingSessionCleanup = (workspace: string) =>
		sqlAll(
			sql,
			`SELECT id FROM listing WHERE workspace_id=? AND kind='session' AND status=2 AND cleanup_done=0 UNION ALL SELECT id FROM retired_sessions WHERE workspace_id=? LIMIT 25`,
			workspace,
			workspace,
		).map((row) => rowString(row, "id"))
	const confirmSessionCleanup = (workspace: string, id: string): void => {
		sql.exec(
			"UPDATE listing SET cleanup_done=1 WHERE workspace_id=? AND kind='session' AND status=2 AND id=?",
			workspace,
			id,
		)
		sql.exec("DELETE FROM retired_sessions WHERE workspace_id=? AND id=?", workspace, id)
	}

	/**
	 * Lists the rows; false when the workspace is being deleted and refused a session. From the start
	 * of a deletion no new session is listed, and once the records are erased nothing is. With
	 * `allMemoryStores` the links name every memory store of the listed sessions, and any other is unlinked.
	 */
	const recordListingRows = (
		rows: ReadonlyArray<TenantListingUpsertRow>,
		links: ReadonlyArray<TenantListingSessionLink>,
		allMemoryStores = false,
	): boolean => {
		if (rows.length === 0 && links.length === 0) {
			return true
		}
		const ts = now()
		return sql.transaction(() => {
			let listed = true
			for (const { id } of allMemoryStores ? rows : []) {
				const kept = new Set(
					links.flatMap((link) =>
						link.session_id === id && "memory_store_id" in link ? [link.memory_store_id] : [],
					),
				)
				for (const row of sqlAll(
					sql,
					"SELECT memory_store_id FROM session_listing_memory WHERE session_id = ?",
					id,
				)) {
					const store = rowString(row, "memory_store_id")
					if (!kept.has(store)) {
						sql.exec(
							"DELETE FROM session_listing_memory WHERE memory_store_id = ? AND session_id = ?",
							store,
							id,
						)
					}
				}
			}
			for (const link of links) {
				if ("memory_store_id" in link) {
					sql.exec(
						"INSERT INTO session_listing_memory (session_id, memory_store_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
						link.session_id,
						link.memory_store_id,
					)
				} else {
					sql.exec(
						"INSERT INTO session_listing_vaults (session_id, vault_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
						link.session_id,
						link.vault_id,
					)
				}
			}
			for (const row of rows) {
				if (row.kind === "session" && row.status === 2) {
					sql.exec("DELETE FROM admission_queue WHERE session_id = ?", row.id)
				}
				if (
					row.kind === "session" &&
					row.status === 2 &&
					sqlOne(
						sql,
						"SELECT 1 FROM retired_sessions WHERE workspace_id=? AND id=?",
						row.workspace_id,
						row.id,
					)
				) {
					continue
				}
				const live = (row.kind === "session" || row.kind === "automation") && row.status !== 2
				const written = sqlOne(
					sql,
					`INSERT INTO listing (
						kind, id, workspace_id, created_at, agent_id, status,
						resource_created_at, resource_name_search, resource_name_version,
						session_agent_version, session_title_search, file_name_search,
						file_session_id, deployment_id, run_trigger, run_has_error,
						run_status, session_status, session_status_seq, session_requires_action, updated_at
					) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
					WHERE NOT EXISTS (
						SELECT 1 FROM workspace_byte_erasure e WHERE e.workspace_id = ? AND (
							e.usage_erased = 1
							OR (? AND NOT EXISTS (SELECT 1 FROM listing l WHERE l.kind = ? AND l.id = ?))
						)
					)
					ON CONFLICT (kind, id) DO UPDATE SET
						workspace_id = CASE
							WHEN excluded.workspace_id <> 'ws_default' THEN excluded.workspace_id
							ELSE listing.workspace_id
						END,
						created_at = CASE
							WHEN excluded.resource_created_at IS NOT NULL THEN excluded.resource_created_at
							WHEN excluded.session_agent_version IS NOT NULL THEN excluded.created_at
							ELSE listing.created_at
						END,
						status = CASE WHEN excluded.status > listing.status THEN excluded.status ELSE listing.status END,
						agent_id = CASE
							WHEN excluded.kind = 'automation' AND excluded.resource_name_version IS NOT NULL THEN CASE
								WHEN excluded.resource_name_version > COALESCE(listing.resource_name_version, 0) THEN excluded.agent_id
								ELSE listing.agent_id
							END
							ELSE COALESCE(excluded.agent_id, listing.agent_id)
						END,
						resource_created_at = COALESCE(excluded.resource_created_at, listing.resource_created_at),
						resource_name_search = CASE
							WHEN excluded.resource_name_version > COALESCE(listing.resource_name_version, 0)
								THEN excluded.resource_name_search
							ELSE listing.resource_name_search
						END,
						resource_name_version = CASE
							WHEN excluded.resource_name_version > COALESCE(listing.resource_name_version, 0)
								THEN excluded.resource_name_version
							ELSE listing.resource_name_version
						END,
						session_agent_version = COALESCE(excluded.session_agent_version, listing.session_agent_version),
						session_title_search = COALESCE(excluded.session_title_search, listing.session_title_search),
						file_name_search = COALESCE(excluded.file_name_search, listing.file_name_search),
						file_session_id = COALESCE(excluded.file_session_id, listing.file_session_id),
						deployment_id = COALESCE(excluded.deployment_id, listing.deployment_id),
						run_trigger = COALESCE(excluded.run_trigger, listing.run_trigger),
						run_has_error = COALESCE(excluded.run_has_error, listing.run_has_error),
						run_status = CASE
							WHEN excluded.run_status = 'queued' THEN COALESCE(listing.run_status, excluded.run_status)
							WHEN excluded.run_status IN ('waiting', 'running') AND listing.run_status NOT IN ('queued', 'waiting', 'running') THEN listing.run_status
							ELSE COALESCE(excluded.run_status, listing.run_status)
						END,
						session_status = CASE WHEN excluded.session_status_seq > COALESCE(listing.session_status_seq, 0) THEN excluded.session_status ELSE listing.session_status END,
						session_requires_action = CASE
							WHEN excluded.session_status_seq > COALESCE(listing.session_status_seq, 0)
								THEN excluded.session_requires_action
							WHEN excluded.session_status_seq = listing.session_status_seq
								THEN COALESCE(listing.session_requires_action, excluded.session_requires_action)
							ELSE listing.session_requires_action
						END,
						session_status_seq = CASE WHEN excluded.session_status_seq > COALESCE(listing.session_status_seq, 0) THEN excluded.session_status_seq ELSE listing.session_status_seq END,
						updated_at = CASE
							WHEN excluded.status = 2 AND listing.status < 2 THEN excluded.updated_at
							WHEN listing.status = 2 THEN listing.updated_at
							ELSE excluded.updated_at
						END${live ? " RETURNING 1" : ""}`,
					row.kind,
					row.id,
					row.workspace_id,
					row.created_at,
					row.agent_id,
					row.status,
					row.resource_created_at,
					row.resource_name_search,
					row.resource_name_version,
					row.session_agent_version,
					row.session_title_search,
					row.file_name_search,
					row.file_session_id,
					row.deployment_id,
					row.run_trigger,
					row.run_has_error,
					row.run_status,
					row.session_status,
					row.session_status_seq,
					row.session_requires_action,
					ts,
					row.workspace_id,
					live ? 1 : 0,
					row.kind,
					row.id,
				)
				listed &&= !live || written !== undefined
			}
			return listed
		})
	}

	const pageListingRows = (
		filter: TenantListingFilter,
		after: TenantListingEntry | undefined,
		limit: number,
	): ReadonlyArray<TenantListingEntry> => {
		const clauses: Array<string> = ["kind = ?"]
		const bindings: Array<SqlBinding> = [filter.kind]
		if (filter.workspace_id !== undefined) {
			clauses.push("workspace_id = ?")
			bindings.push(filter.workspace_id)
		}
		clauses.push(filter.include_archived ? "status <= 1" : "status = 0")
		if (filter.agent_id !== null) {
			clauses.push("agent_id = ?")
			bindings.push(filter.agent_id)
		}
		if (filter.agent_version !== undefined) {
			clauses.push("session_agent_version = ?")
			bindings.push(filter.agent_version)
		}
		if (filter.name_contains !== undefined) {
			clauses.push(containsText("resource_name_search"))
			bindings.push(filter.name_contains)
		}
		if (filter.title_contains !== undefined) {
			clauses.push(containsText("session_title_search"))
			bindings.push(filter.title_contains)
		}
		if (filter.filename_contains !== undefined) {
			clauses.push(containsText("file_name_search"))
			bindings.push(filter.filename_contains)
		}
		if (filter.deployment_id !== undefined) {
			clauses.push("deployment_id = ?")
			bindings.push(filter.deployment_id)
		}
		if (filter.session_id !== undefined) {
			clauses.push("file_session_id = ?")
			bindings.push(filter.session_id)
		}
		if (filter.trigger_type !== undefined) {
			clauses.push("run_trigger = ?")
			bindings.push(filter.trigger_type)
		}
		if (filter.has_error !== undefined) {
			clauses.push("COALESCE(run_has_error, 0) = ?")
			bindings.push(filter.has_error ? 1 : 0)
		}
		if (filter.run_status !== undefined) {
			clauses.push(
				"COALESCE(run_status, CASE run_has_error WHEN 1 THEN 'failed' WHEN 0 THEN 'started' END) = ?",
			)
			bindings.push(filter.run_status)
		}
		if (filter.run_statuses !== undefined) {
			if (filter.run_statuses.length === 0) {
				return []
			}
			clauses.push(`run_status IN (${filter.run_statuses.map(() => "?").join(", ")})`)
			for (const status of filter.run_statuses) {
				bindings.push(status)
			}
		}
		if (filter.statuses !== undefined) {
			if (filter.statuses.length === 0) {
				return []
			}
			clauses.push(`session_status IN (${filter.statuses.map(() => "?").join(", ")})`)
			for (const status of filter.statuses) {
				bindings.push(status)
			}
		}
		if (filter.requires_action !== undefined) {
			clauses.push("session_requires_action = ?")
			bindings.push(filter.requires_action ? 1 : 0)
		}
		if (filter.memory_store_id !== undefined) {
			clauses.push(
				"EXISTS (SELECT 1 FROM session_listing_memory WHERE memory_store_id = ? AND session_id = listing.id)",
			)
			bindings.push(filter.memory_store_id)
		}
		if (filter.vault_id !== undefined) {
			clauses.push(
				"EXISTS (SELECT 1 FROM session_listing_vaults WHERE vault_id = ? AND session_id = listing.id)",
			)
			bindings.push(filter.vault_id)
		}
		if (filter.created_from !== undefined) {
			clauses.push("created_at >= ?")
			bindings.push(filter.created_from)
		}
		if (filter.created_through !== undefined) {
			clauses.push("created_at <= ?")
			bindings.push(filter.created_through)
		}
		addAfterPosition(clauses, bindings, filter.order, after)
		const order = filter.order === "asc" ? "ASC" : "DESC"
		bindings.push(limit)
		return sqlAll(
			sql,
			`SELECT id, created_at FROM listing WHERE ${clauses.join(" AND ")} ORDER BY created_at ${order}, id ${order} LIMIT ?`,
			...bindings,
		).map((row) => ({
			id: rowString(row, "id"),
			created_at: rowNumber(row, "created_at"),
		}))
	}

	const getListingRow = (
		kind: string,
		id: string,
		workspaceId?: string,
	): TenantListingEntry | null => {
		const row =
			workspaceId === undefined
				? sqlOne(
						sql,
						"SELECT id, created_at FROM listing WHERE kind = ? AND id = ? AND status = 0 LIMIT 1",
						kind,
						id,
					)
				: sqlOne(
						sql,
						"SELECT id, created_at FROM listing WHERE kind = ? AND id = ? AND status = 0 AND workspace_id = ? LIMIT 1",
						kind,
						id,
						workspaceId,
					)
		return row === undefined
			? null
			: { id: rowString(row, "id"), created_at: rowNumber(row, "created_at") }
	}

	// A session's agent as the listing holds it, whether or not the session is archived.
	const getListingAgentId = (id: string, workspaceId: string): string | null => {
		const row = sqlOne(
			sql,
			"SELECT agent_id FROM listing WHERE kind = 'session' AND id = ? AND workspace_id = ? LIMIT 1",
			id,
			workspaceId,
		)
		return row === undefined ? null : rowNullableString(row, "agent_id")
	}

	const insertAuditChainRow = (row: TenantAuditChainRow): void => {
		sql.exec(
			`INSERT INTO audit_records (${AUDIT_RECORD_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (workspace_id, sequence) DO NOTHING`,
			row.id,
			row.workspace_id,
			row.sequence,
			row.action,
			row.actor_id,
			row.resource_id,
			row.detail_json,
			row.previous_head_hash,
			row.content_hash,
			row.head_hash,
			row.redaction_target_record_id,
			row.redaction_original_hash,
			row.redaction_replacement_hash,
			row.occurred_at_ms,
		)
	}

	const listAuditChainRows = (
		workspaceId: string,
		options?: AuditFilter & { readonly limit?: number; readonly page?: number },
	): TenantAuditChainPage => {
		const cursorSeq = options?.page
		const limit = Math.max(1, Math.min(options?.limit ?? 50, 100))
		const { clauses, bindings } = auditWhere(workspaceId, options)
		if (cursorSeq !== undefined) {
			clauses.push("sequence < ?")
			bindings.push(cursorSeq)
		}
		bindings.push(limit + 1)
		const fetched = sqlAll(
			sql,
			`SELECT ${AUDIT_RECORD_COLUMNS} FROM audit_records WHERE ${clauses.join(" AND ")} ORDER BY sequence DESC LIMIT ?`,
			...bindings,
		)
		const hasMore = fetched.length > limit
		const records = fetched.slice(0, limit).map(decodeAuditChainRow)
		const last = records.at(-1)
		return {
			records,
			next_page: hasMore && last !== undefined ? String(last.sequence) : null,
		}
	}

	const listAuditChainRowsChronological = (
		workspaceId: string,
		options?: TenantAuditChainChronologicalOptions,
	): TenantAuditChainChronologicalPage => {
		const limit = Math.max(1, Math.min(Math.floor(options?.limit ?? 250), 500))
		const { clauses, bindings } = auditWhere(workspaceId, options)
		if (options?.after_sequence !== undefined && Number.isSafeInteger(options.after_sequence)) {
			clauses.push("sequence > ?")
			bindings.push(options.after_sequence)
		}
		bindings.push(limit + 1)
		const fetched = sqlAll(
			sql,
			`SELECT ${AUDIT_RECORD_COLUMNS} FROM audit_records WHERE ${clauses.join(" AND ")} ORDER BY sequence ASC LIMIT ?`,
			...bindings,
		)
		const hasMore = fetched.length > limit
		const records = fetched.slice(0, limit).map(decodeAuditChainRow)
		const last = records.at(-1)
		return {
			records,
			next_after_sequence: hasMore && last !== undefined ? last.sequence : null,
		}
	}

	const recordUsageSettlement = (
		entry: TenantUsageLedgerRow,
	): TenantSettleWorkspaceBudgetsResult => {
		if (usageErased(entry.workspace_id)) {
			return { alerts: [], runaway: false, recorded_budget_ids: [] }
		}
		const automationId = entry.automation_id ?? ""
		sql.transaction(() => {
			const inserted = sqlAll(
				sql,
				`INSERT INTO usage_ledger (
					id, workspace_id, session_id, agent_id, automation_id, automation_run_id, model,
					input_tokens, output_tokens, total_tokens, cost_micro_usd, unpriced, occurred_at_ms, actor
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (id) DO NOTHING
				RETURNING 1`,
				entry.id,
				entry.workspace_id,
				entry.session_id,
				entry.agent_id,
				automationId,
				entry.automation_run_id ?? "",
				entry.model,
				entry.input_tokens,
				entry.output_tokens,
				entry.total_tokens,
				entry.cost_micro_usd,
				entry.unpriced === true ? 1 : 0,
				entry.occurred_at_ms,
				entry.actor ?? null,
			)
			if (inserted.length === 0) {
				return
			}
			const rollup = (table: "usage_day_totals" | "usage_actor_day_totals", value: string) => {
				const dimension = table === "usage_day_totals" ? "model" : "actor"
				sql.exec(
					`INSERT INTO ${table} (
					workspace_id, day_start_ms, agent_id, session_id, automation_id, ${dimension},
					requests, unpriced_requests, input_tokens, output_tokens, total_tokens, cost_micro_usd
				) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
				ON CONFLICT (workspace_id, day_start_ms, agent_id, session_id, automation_id, ${dimension})
				DO UPDATE SET
					requests = requests + 1,
					unpriced_requests = unpriced_requests + excluded.unpriced_requests,
					input_tokens = input_tokens + excluded.input_tokens,
					output_tokens = output_tokens + excluded.output_tokens,
					total_tokens = total_tokens + excluded.total_tokens,
					cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd`,
					entry.workspace_id,
					floorDay(entry.occurred_at_ms),
					entry.agent_id,
					entry.session_id,
					automationId,
					value,
					entry.unpriced === true ? 1 : 0,
					entry.input_tokens,
					entry.output_tokens,
					entry.total_tokens,
					entry.cost_micro_usd,
				)
			}
			rollup("usage_day_totals", entry.model)
			if (entry.actor) {
				rollup("usage_actor_day_totals", entry.actor)
			}
		})
		return controlPlane.settleWorkspaceBudgets({
			workspace_id: entry.workspace_id,
			agent_id: entry.agent_id,
			session_id: entry.session_id,
			request_id: entry.id,
			total_tokens: entry.total_tokens,
			cost_micro_usd: entry.cost_micro_usd,
			priced: entry.unpriced !== true,
			record_spend: true,
			check_runaway: false,
			max_count: MAX_SETTLEMENT_BUDGETS,
			now_ms: entry.occurred_at_ms,
		})
	}

	const runIndex = makeTenantRunIndex(sql)
	const failureIssues = makeTenantFailureIssues(sql)

	const recordTimeUsage = (entry: TenantTimeUsageRow): TenantSettleWorkspaceBudgetsResult => {
		if (usageErased(entry.workspace_id)) {
			return { alerts: [], runaway: false, recorded_budget_ids: [] }
		}
		sql.exec(
			`INSERT INTO ${TIME_USAGE_TABLE[entry.meter]} (id, workspace_id, session_id, agent_id, automation_id, duration_ms, occurred_at_ms)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO NOTHING`,
			entry.id,
			entry.workspace_id,
			entry.session_id,
			entry.agent_id,
			entry.automation_id ?? "",
			entry.duration_ms,
			entry.occurred_at_ms,
		)
		return controlPlane.settleWorkspaceBudgets({
			workspace_id: entry.workspace_id,
			agent_id: entry.agent_id,
			session_id: entry.session_id,
			request_id: entry.id,
			total_tokens: 0,
			cost_micro_usd: 0,
			...(entry.meter === "machine"
				? { machine_ms: entry.duration_ms }
				: { agent_ms: entry.duration_ms }),
			record_spend: true,
			check_runaway: false,
			max_count: MAX_SETTLEMENT_BUDGETS,
			now_ms: entry.occurred_at_ms,
		})
	}

	const readUsage = (
		filter: TenantUsageLedgerFilter,
		options: TenantUsageListOptions | undefined,
		actor?: string,
	): TenantUsageListResult => {
		const base = ofActor(usageLedgerPredicates(filter), actor)
		const at = now()
		const time = actor === undefined ? timeDailySource(filter, at) : undefined
		const timeRow =
			time === undefined
				? undefined
				: sqlOne(
						sql,
						`SELECT COALESCE(SUM(machine_ms), 0) AS machine_ms, COALESCE(SUM(agent_ms), 0) AS agent_ms
						FROM (${time.sql})`,
						...time.bindings,
					)
		const source =
			actor === undefined ? usageDailySource(filter, at) : actorDailySource(filter, at, actor)
		const totals = decodeUsageTotals(
			sqlOne(sql, `SELECT ${USAGE_SUM_COLUMNS} FROM (${source.sql})`, ...source.bindings),
		)
		const groupColumn =
			options?.group_by === undefined ? undefined : USAGE_GROUP_COLUMN[options.group_by]
		const groupSource =
			actor === undefined && options?.group_by === "actor"
				? usageDailySource(filter, at, true)
				: source
		const groupLimit = filter.session_ids?.length ?? MAX_USAGE_GROUPS
		const groups =
			groupColumn === undefined
				? undefined
				: sqlAll(
						sql,
						`SELECT ${groupColumn} AS group_key, ${USAGE_SUM_COLUMNS} FROM (${groupSource.sql})
						GROUP BY ${groupColumn} HAVING SUM(requests) > 0
						ORDER BY cost_micro_usd DESC, total_tokens DESC, group_key ASC LIMIT ?`,
						...groupSource.bindings,
						groupLimit + 1,
					).map((row) => ({ key: rowString(row, "group_key"), ...decodeUsageTotals(row) }))
		const cursor = options?.page
		const limit = Math.max(1, Math.min(options?.limit ?? 50, 100))
		const pageClauses = [...base.clauses]
		const pageBindings = [...base.bindings]
		if (cursor !== undefined) {
			pageClauses.push("(occurred_at_ms < ? OR (occurred_at_ms = ? AND id < ?))")
			pageBindings.push(cursor.occurred_at_ms, cursor.occurred_at_ms, cursor.id)
		}
		pageBindings.push(limit + 1)
		const fetched = sqlAll(
			sql,
			`SELECT id, workspace_id, session_id, agent_id, automation_id, automation_run_id, model,
				input_tokens, output_tokens, total_tokens, cost_micro_usd, unpriced, occurred_at_ms
			FROM usage_ledger WHERE ${pageClauses.join(" AND ")}
			ORDER BY occurred_at_ms DESC, id DESC LIMIT ?`,
			...pageBindings,
		)
		const hasMore = fetched.length > limit
		const entries = fetched.slice(0, limit).map(decodeUsageLedgerRow)
		const last = entries.at(-1)
		const storageRow =
			actor === undefined && isWholeWorkspace(filter)
				? sqlOne(
						sql,
						`SELECT ${STORAGE_COLUMNS} FROM storage_usage
					WHERE workspace_id = ? AND day_start_ms <= ?
					ORDER BY day_start_ms DESC LIMIT 1`,
						filter.workspace_id,
						filter.to_ms ?? now(),
					)
				: undefined
		return {
			totals,
			machine_ms: timeRow === undefined ? 0 : rowNumber(timeRow, "machine_ms"),
			agent_ms: timeRow === undefined ? 0 : rowNumber(timeRow, "agent_ms"),
			storage: storageRow === undefined ? null : decodeStorageCount(storageRow),
			entries,
			...(groups === undefined ? {} : limitUsageGroups(groups, groupLimit)),
			next_page: hasMore && last !== undefined ? formatUsageLedgerCursor(last) : null,
		}
	}

	const listUsageLedgerRows = (filter: TenantUsageLedgerFilter, options?: TenantUsageListOptions) =>
		readUsage(filter, options)

	/**
	 * The usage of one person's turns. Machine and agent time are not kept per person and answer 0.
	 * A method of its own: an object still on older code would drop the person and answer for everyone.
	 */
	const listActorUsageRows = (
		actor: string,
		filter: TenantUsageLedgerFilter,
		options?: TenantUsageListOptions,
	) => readUsage(filter, options, actor)

	const aggregateUsageLedgerSeries = (
		filter: TenantUsageLedgerFilter,
		granularity: TenantUsageSeriesGranularity,
	): TenantUsageSeriesResult => {
		const hourly = usageLedgerPredicates(filter)
		const source =
			granularity === "hour"
				? usageLedgerSource(hourly.clauses, hourly.bindings, HOUR_MS)
				: usageDailySource(filter, now())
		const rows = sqlAll(
			sql,
			`SELECT bucket_start_ms, ${USAGE_SUM_COLUMNS} FROM (${source.sql})
			GROUP BY bucket_start_ms
			ORDER BY bucket_start_ms ASC`,
			...source.bindings,
		)
		const bucketMs = granularity === "hour" ? HOUR_MS : DAY_MS
		const time =
			granularity === "hour"
				? timeUsageSource(hourly.clauses, hourly.bindings, HOUR_MS)
				: timeDailySource(filter, now())
		const times = new Map(
			sqlAll(
				sql,
				`SELECT bucket_start_ms, SUM(machine_ms) AS machine_ms, SUM(agent_ms) AS agent_ms
				FROM (${time.sql}) GROUP BY bucket_start_ms`,
				...time.bindings,
			).map((row) => [
				rowNumber(row, "bucket_start_ms"),
				{ machine_ms: rowNumber(row, "machine_ms"), agent_ms: rowNumber(row, "agent_ms") },
			]),
		)
		const storage = new Map(
			isWholeWorkspace(filter)
				? sqlAll(
						sql,
						`SELECT ${STORAGE_COLUMNS} FROM storage_usage
						WHERE workspace_id = ? AND day_start_ms >= ? AND day_start_ms <= ?`,
						filter.workspace_id,
						Math.floor((filter.from_ms ?? 0) / bucketMs) * bucketMs,
						filter.to_ms ?? now(),
					).map((row) => [rowNumber(row, "day_start_ms"), decodeStorageCount(row)])
				: [],
		)
		const models = new Map(
			rows.map((row) => [rowNumber(row, "bucket_start_ms"), decodeUsageTotals(row)]),
		)
		const buckets: ReadonlyArray<TenantUsageSeriesBucket> = [
			...new Set([...models.keys(), ...times.keys(), ...storage.keys()]),
		]
			.toSorted((a, b) => a - b)
			.map((start) => ({
				bucket_start_ms: start,
				...(models.get(start) ?? decodeUsageTotals(undefined)),
				...(times.get(start) ?? { machine_ms: 0, agent_ms: 0 }),
				storage: storage.get(start) ?? null,
			}))
		const sum = (pick: (bucket: TenantUsageSeriesBucket) => number): number =>
			buckets.reduce((total, bucket) => total + pick(bucket), 0)
		return {
			totals: {
				requests: sum((bucket) => bucket.requests),
				unpriced_requests: sum((bucket) => bucket.unpriced_requests),
				input_tokens: sum((bucket) => bucket.input_tokens),
				output_tokens: sum((bucket) => bucket.output_tokens),
				total_tokens: sum((bucket) => bucket.total_tokens),
				cost_micro_usd: sum((bucket) => bucket.cost_micro_usd),
			},
			machine_ms: sum((bucket) => bucket.machine_ms),
			agent_ms: sum((bucket) => bucket.agent_ms),
			buckets,
		}
	}

	const countStorage = (
		nowMs: number = now(),
		limit: number = TENANT_STORAGE_COUNT_BATCH,
	): TenantStorageCountReport => {
		const day = floorDay(nowMs)
		const pending = sqlAll(
			sql,
			`SELECT id FROM workspaces w
			WHERE status IN ('active', 'archived')
			  AND NOT EXISTS (SELECT 1 FROM storage_usage u WHERE u.workspace_id = w.id AND u.day_start_ms = ?)
			ORDER BY id LIMIT ?`,
			day,
			limit + 1,
		).map((row) => rowString(row, "id"))
		for (const workspaceId of pending.slice(0, limit)) {
			const bytes = (query: string) =>
				rowNumber(sqlOne(sql, query, workspaceId) ?? { bytes: 0 }, "bytes")
			const files = bytes(STORAGE_SUMS.files_bytes)
			const artifacts = bytes(STORAGE_SUMS.artifacts_bytes)
			const memories = bytes(STORAGE_SUMS.memories_bytes)
			sql.exec(
				`INSERT INTO storage_usage (workspace_id, ${STORAGE_COLUMNS}) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT DO NOTHING`,
				workspaceId,
				day,
				files,
				artifacts,
				memories,
			)
			controlPlane.recordStorageBudgets({
				workspace_id: workspaceId,
				bytes: files + artifacts + memories,
				now_ms: nowMs,
			})
		}
		sql.exec(
			`DELETE FROM storage_usage
			WHERE rowid IN (SELECT rowid FROM storage_usage WHERE day_start_ms < ? LIMIT ?)`,
			day - USAGE_DAILY_RETENTION_DAYS * DAY_MS,
			TENANT_RETENTION_PRUNE_BATCH,
		)
		return {
			counted: Math.min(pending.length, limit),
			has_more: pending.length > limit,
			has_storage:
				sqlOne(
					sql,
					`SELECT 1 AS present FROM storage_usage
					WHERE day_start_ms = ? AND files_bytes + artifacts_bytes + memories_bytes > 0 LIMIT 1`,
					day,
				) !== undefined,
		}
	}

	const pruneExpiredRetentionData = (
		nowMs: number = now(),
		batchLimit: number = TENANT_RETENTION_PRUNE_BATCH,
	): TenantRetentionPruneReport => {
		const limit = Math.max(1, Math.min(TENANT_RETENTION_PRUNE_BATCH, Math.floor(batchLimit)))
		const pruneBefore = (table: string, column: string, before: number): number =>
			sqlAll(
				sql,
				`DELETE FROM ${table} WHERE rowid IN (
					SELECT rowid FROM ${table} WHERE ${column} < ? ORDER BY ${column} LIMIT ?
				) RETURNING 1`,
				before,
				limit,
			).length
		const auditCutoff = nowMs - AUDIT_RECORD_RETENTION_MS

		// 1. Prune expired audit_records in ascending sequence order, checkpointing pruned_head_hash atomically.
		let auditPruned = 0
		const skippedAuditWorkspaces = new Set<string>()
		while (auditPruned < limit && skippedAuditWorkspaces.size < 16) {
			const remaining = limit - auditPruned
			const candidateRow =
				skippedAuditWorkspaces.size === 0
					? sqlOne(
							sql,
							"SELECT workspace_id FROM audit_records WHERE occurred_at_ms < ? ORDER BY occurred_at_ms ASC LIMIT 1",
							auditCutoff,
						)
					: sqlOne(
							sql,
							`SELECT workspace_id FROM audit_records
							 WHERE occurred_at_ms < ?
							   AND workspace_id NOT IN (${Array.from(skippedAuditWorkspaces, () => "?").join(", ")})
							 ORDER BY occurred_at_ms ASC
							 LIMIT 1`,
							auditCutoff,
							...skippedAuditWorkspaces,
						)
			if (candidateRow === undefined) {
				break
			}
			const workspaceId = rowString(candidateRow, "workspace_id")
			const deletedForWs = sql.transaction(() => {
				const headRow = sqlOne(
					sql,
					"SELECT pruned_through_sequence FROM audit_chain_head WHERE workspace_id = ?",
					workspaceId,
				)
				const existingPruned =
					headRow === undefined ? 0 : rowNumber(headRow, "pruned_through_sequence")
				const candidates = sqlAll(
					sql,
					`SELECT id, sequence, head_hash, occurred_at_ms
					 FROM audit_records
					 WHERE workspace_id = ?
					 ORDER BY sequence ASC
					 LIMIT ?`,
					workspaceId,
					remaining,
				)
				let expectedSeq = existingPruned + 1
				let lastPruned:
					| {
							readonly id: string
							readonly sequence: number
							readonly head_hash: string
							readonly occurred_at_ms: number
					  }
					| undefined
				let count = 0
				for (const row of candidates) {
					const seq = rowNumber(row, "sequence")
					const occurredAt = rowNumber(row, "occurred_at_ms")
					if (seq !== expectedSeq || occurredAt >= auditCutoff) {
						break
					}
					lastPruned = {
						id: rowString(row, "id"),
						sequence: seq,
						head_hash: rowString(row, "head_hash"),
						occurred_at_ms: occurredAt,
					}
					expectedSeq += 1
					count += 1
				}
				if (lastPruned === undefined || count === 0) {
					return 0
				}
				if (headRow !== undefined) {
					sql.exec(
						"UPDATE audit_chain_head SET pruned_through_sequence = ?, pruned_head_hash = ? WHERE workspace_id = ?",
						lastPruned.sequence,
						lastPruned.head_hash,
						workspaceId,
					)
				} else {
					const latestRow = sqlOne(
						sql,
						"SELECT id, sequence, head_hash, occurred_at_ms FROM audit_records WHERE workspace_id = ? ORDER BY sequence DESC LIMIT 1",
						workspaceId,
					)
					const headSeq =
						latestRow === undefined ? lastPruned.sequence : rowNumber(latestRow, "sequence")
					const headHash =
						latestRow === undefined ? lastPruned.head_hash : rowString(latestRow, "head_hash")
					const lastId = latestRow === undefined ? lastPruned.id : rowString(latestRow, "id")
					const updatedAt =
						latestRow === undefined
							? lastPruned.occurred_at_ms
							: rowNumber(latestRow, "occurred_at_ms")
					sql.exec(
						`INSERT INTO audit_chain_head (
							workspace_id, sequence, head_hash, last_record_id, updated_at,
							pruned_through_sequence, pruned_head_hash
						) VALUES (?, ?, ?, ?, ?, ?, ?)`,
						workspaceId,
						headSeq,
						headHash,
						lastId,
						updatedAt,
						lastPruned.sequence,
						lastPruned.head_hash,
					)
				}
				sql.exec(
					"DELETE FROM audit_records WHERE workspace_id = ? AND sequence <= ?",
					workspaceId,
					lastPruned.sequence,
				)
				return count
			})
			if (deletedForWs === 0) {
				skippedAuditWorkspaces.add(workspaceId)
			} else {
				auditPruned += deletedForWs
			}
		}

		// 2. Prune expired idempotency_keys (> 24h) in a bounded batch.
		const idempotencyPruned = pruneBefore(
			"idempotency_keys",
			"created_at",
			nowMs - IDEMPOTENCY_KEY_RETENTION_MS,
		)

		// 3. Prune aged budget_spend_dedup rows (> 35d) in a bounded batch.
		const budgetDedupPruned = pruneBefore(
			"budget_spend_dedup",
			"recorded_at",
			nowMs - BUDGET_SPEND_DEDUP_RETENTION_MS,
		)

		// 4. Prune aged soft-deleted listing tombstones (status = 2, > 30d) and orphaned session listing links.
		const { listingTombstonesPruned, sessionListingMemoryPruned, sessionListingVaultsPruned } =
			sql.transaction(() => {
				const expiredTombstones = sqlAll(
					sql,
					`SELECT kind, id FROM listing
					 WHERE status = 2 AND updated_at < ?
					 ORDER BY updated_at ASC
					 LIMIT ?`,
					nowMs - LISTING_TOMBSTONE_RETENTION_MS,
					limit,
				)
				let memoryPruned = 0
				let vaultsPruned = 0
				for (const row of expiredTombstones) {
					const kind = rowString(row, "kind")
					const id = rowString(row, "id")
					if (kind === "session") {
						memoryPruned += sqlAll(
							sql,
							"DELETE FROM session_listing_memory WHERE session_id = ? RETURNING 1",
							id,
						).length
						vaultsPruned += sqlAll(
							sql,
							"DELETE FROM session_listing_vaults WHERE session_id = ? RETURNING 1",
							id,
						).length
					}
					sql.exec("DELETE FROM listing WHERE kind = ? AND id = ?", kind, id)
				}
				const remainingMemoryLimit = Math.max(0, limit - memoryPruned)
				if (remainingMemoryLimit > 0) {
					memoryPruned += sqlAll(
						sql,
						`DELETE FROM session_listing_memory
						 WHERE rowid IN (
							SELECT m.rowid FROM session_listing_memory m
							WHERE NOT EXISTS (
								SELECT 1 FROM listing l
								WHERE l.kind = 'session' AND l.id = m.session_id AND l.status <= 1
							)
							LIMIT ?
						 )
						 RETURNING 1`,
						remainingMemoryLimit,
					).length
				}
				const remainingVaultsLimit = Math.max(0, limit - vaultsPruned)
				if (remainingVaultsLimit > 0) {
					vaultsPruned += sqlAll(
						sql,
						`DELETE FROM session_listing_vaults
						 WHERE rowid IN (
							SELECT v.rowid FROM session_listing_vaults v
							WHERE NOT EXISTS (
								SELECT 1 FROM listing l
								WHERE l.kind = 'session' AND l.id = v.session_id AND l.status <= 1
							)
							LIMIT ?
						 )
						 RETURNING 1`,
						remainingVaultsLimit,
					).length
				}
				return {
					listingTombstonesPruned: expiredTombstones.length,
					sessionListingMemoryPruned: memoryPruned,
					sessionListingVaultsPruned: vaultsPruned,
				}
			})

		// 5. Prune superseded (> 30d) or deleted-webhook (> 30d) webhook_subscription_history rows, preserving the live baseline row.
		const historyCutoff = nowMs - WEBHOOK_SUBSCRIPTION_HISTORY_RETENTION_MS
		const webhookHistoryPruned = sqlAll(
			sql,
			`DELETE FROM webhook_subscription_history
			 WHERE seq IN (
				SELECT h.seq FROM webhook_subscription_history h
				WHERE h.occurred_at < ?
				  AND (
					NOT EXISTS (
						SELECT 1 FROM webhook_endpoints w
						WHERE w.id = h.webhook_id AND w.status <> 'deleted'
					)
					OR EXISTS (
						SELECT 1 FROM webhook_subscription_history h2
						WHERE h2.webhook_id = h.webhook_id
						  AND h2.occurred_at <= ?
						  AND (
							h2.occurred_at > h.occurred_at
							OR (h2.occurred_at = h.occurred_at AND h2.seq > h.seq)
						  )
					)
				  )
				ORDER BY h.occurred_at ASC, h.seq ASC
				LIMIT ?
			 )
			 RETURNING 1`,
			historyCutoff,
			historyCutoff,
			limit,
		).length

		// 6. Prune aged webhook_outcome_dedup rows (> 14d) for quiet tenants.
		const webhookDedupPruned = pruneBefore(
			"webhook_outcome_dedup",
			"recorded_at",
			nowMs - WEBHOOK_OUTCOME_DEDUP_RETENTION_MS,
		)

		const usageDay = floorDay(nowMs)
		const rawBefore = usageDay - USAGE_LEDGER_RETENTION_DAYS * DAY_MS
		const usageLedgerPruned = pruneBefore("usage_ledger", "occurred_at_ms", rawBefore)
		for (const table of Object.values(TIME_USAGE_TABLE)) {
			pruneBefore(table, "occurred_at_ms", rawBefore)
		}
		runIndex.pruneRunIndex(nowMs, limit)
		const daysBefore = usageDay - USAGE_DAILY_RETENTION_DAYS * DAY_MS
		const usageDailyPruned = pruneBefore("usage_day_totals", "day_start_ms", daysBefore)
		const usageActorDailyPruned = pruneBefore("usage_actor_day_totals", "day_start_ms", daysBefore)
		const hasMore =
			usageLedgerPruned >= limit ||
			usageDailyPruned >= limit ||
			usageActorDailyPruned >= limit ||
			auditPruned >= limit ||
			idempotencyPruned >= limit ||
			budgetDedupPruned >= limit ||
			listingTombstonesPruned >= limit ||
			sessionListingMemoryPruned >= limit ||
			sessionListingVaultsPruned >= limit ||
			webhookHistoryPruned >= limit ||
			webhookDedupPruned >= limit

		const oldestKey = sqlOne(sql, "SELECT MIN(created_at) AS oldest FROM idempotency_keys")
		const oldestKeyAt = oldestKey === undefined ? null : rowNullableNumber(oldestKey, "oldest")
		const hasRetainedData =
			hasMore ||
			sqlOne(sql, "SELECT 1 AS present FROM usage_day_totals LIMIT 1") !== undefined ||
			sqlOne(sql, "SELECT 1 AS present FROM audit_records LIMIT 1") !== undefined ||
			oldestKeyAt !== null ||
			sqlOne(sql, "SELECT 1 AS present FROM budget_spend_dedup LIMIT 1") !== undefined ||
			sqlOne(sql, "SELECT 1 AS present FROM listing WHERE status = 2 LIMIT 1") !== undefined ||
			sqlOne(sql, "SELECT 1 AS present FROM webhook_outcome_dedup LIMIT 1") !== undefined ||
			sqlOne(
				sql,
				`SELECT 1 AS present FROM webhook_subscription_history h
				 WHERE NOT EXISTS (
					SELECT 1 FROM webhook_endpoints w
					WHERE w.id = h.webhook_id AND w.status <> 'deleted'
				 )
				 OR EXISTS (
					SELECT 1 FROM webhook_subscription_history h2
					WHERE h2.webhook_id = h.webhook_id
					  AND (
						h2.occurred_at > h.occurred_at
						OR (h2.occurred_at = h.occurred_at AND h2.seq > h.seq)
					  )
				 )
				 LIMIT 1`,
			) !== undefined

		return {
			audit_records_pruned: auditPruned,
			idempotency_keys_pruned: idempotencyPruned,
			budget_spend_dedup_pruned: budgetDedupPruned,
			listing_tombstones_pruned: listingTombstonesPruned,
			session_listing_memory_pruned: sessionListingMemoryPruned,
			webhook_subscription_history_pruned: webhookHistoryPruned,
			webhook_outcome_dedup_pruned: webhookDedupPruned,
			usage_ledger_pruned: usageLedgerPruned,
			usage_daily_pruned: usageDailyPruned,
			usage_actor_daily_pruned: usageActorDailyPruned,
			has_more: hasMore,
			has_retained_data: hasRetainedData,
			oldest_idempotency_key_at: oldestKeyAt,
		}
	}

	/** Erases every record in this object, which must be the workspace's own and never the directory. */
	const eraseWorkspaceRecords = (workspaceId: string): void =>
		sql.transaction(() => {
			if (pendingSessionCleanup(workspaceId).length) {
				throw new Error("Session cleanup pending")
			}
			sql.exec(
				"INSERT INTO workspace_byte_erasure(workspace_id,usage_erased) VALUES(?,1) ON CONFLICT(workspace_id) DO UPDATE SET usage_erased=1",
				workspaceId,
			)
			const tables = sqlAll(
				sql,
				String.raw`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\_cf\_%' ESCAPE '\' AND name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE 'alchemy\_%' ESCAPE '\'`,
			).map((row) => rowString(row, "name"))
			for (const table of tables) {
				if (!KEPT_AFTER_ERASURE.has(table)) {
					sql.exec(`DELETE FROM "${table}"`)
				}
			}
			sql.exec(
				"UPDATE files_v2 SET filename = '', filename_search = '', origin_path = '', sha256 = ''",
			)
			sql.exec(
				"UPDATE artifacts_v2 SET name = '', name_search = '', manifest = '', capabilities = '', made_from = '', creation_request = '', version_request = ''",
			)
		})

	const controlPlane = makeTenantControlPlaneStore(sql, now)
	const vaults = makeTenantVaultStore(sql, now)
	const resources = makeTenantResourceStore(sql, now)
	const evals = makeTenantEvalStore(sql, now)

	const runningClaims = new Map<string, PendingRunningClaim>()

	/** Places past their hour count for nobody: their session drops the message when it next looks. */
	const admissionAhead = (workspaceId: string, sessionId: string, nowMs: number): number => {
		const row = sqlOne(
			sql,
			`SELECT COUNT(*) AS n FROM admission_queue WHERE workspace_id = ? AND expires_at > ?
			AND seq < COALESCE((SELECT seq FROM admission_queue WHERE session_id = ?), 9223372036854775807)`,
			workspaceId,
			nowMs,
			sessionId,
		)
		return row === undefined ? 0 : rowNumber(row, "n")
	}

	/** Where a session waits for a running slot; null when it does not. */
	const admissionPlace = (sessionId: string, nowMs: number): TenantAdmissionPlace | null => {
		const row = sqlOne(
			sql,
			"SELECT workspace_id, queued_at, expires_at FROM admission_queue WHERE session_id = ?",
			sessionId,
		)
		if (row === undefined) {
			return null
		}
		return {
			position: admissionAhead(rowString(row, "workspace_id"), sessionId, nowMs) + 1,
			queued_at: rowNumber(row, "queued_at"),
			expires_at: rowNumber(row, "expires_at"),
		}
	}

	/** A session has one place, which lasts until its last message has waited its hour. */
	const joinAdmissionQueue = (
		workspaceId: string,
		sessionId: string,
		nowMs: number,
		expiresAt: number,
	): TenantAdmissionPlace => {
		sql.exec(
			"INSERT INTO admission_queue (workspace_id, session_id, queued_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)",
			workspaceId,
			sessionId,
			nowMs,
			expiresAt,
		)
		return (
			admissionPlace(sessionId, nowMs) ?? { position: 1, queued_at: nowMs, expires_at: expiresAt }
		)
	}

	/** Leaves the admission queue; true when the session was waiting in it. */
	const leaveAdmissionQueue = (sessionId: string): boolean =>
		sqlOne(sql, "DELETE FROM admission_queue WHERE session_id = ? RETURNING seq", sessionId) !==
		undefined

	const claimRunning = (
		workspaceId: string,
		claim: TenantRunningClaimInput,
		limit: number,
		nowMs: number,
	): RunningClaimOutcome => {
		runningClaims.delete(claim.session_id)
		const pending = [...runningClaims.values()].filter(
			(entry) => entry.workspace_id === workspaceId && entry.expires_at > nowMs,
		)
		const rows = sqlAll(
			sql,
			`SELECT id, session_status, session_status_seq FROM listing INDEXED BY listing_sessions_by_status WHERE kind = 'session' AND status <= 1 AND session_status = 'running' AND workspace_id = ?
			UNION ALL SELECT id, session_status, session_status_seq FROM listing WHERE kind = 'session' AND status <= 1 AND id = ?
			UNION ALL SELECT id, session_status, session_status_seq FROM listing WHERE kind = 'session' AND status <= 1 AND id IN (SELECT value FROM json_each(?))`,
			workspaceId,
			claim.session_id,
			JSON.stringify(pending.map((entry) => entry.session_id)),
		)
		const listed = new Map(
			rows.map((row) => [
				rowString(row, "id"),
				{
					running: rowNullableString(row, "session_status") === "running",
					seq: rowNullableNumber(row, "session_status_seq") ?? 0,
				},
			]),
		)
		for (const [id, entry] of runningClaims) {
			const row = listed.get(id)
			if (entry.expires_at <= nowMs || row === undefined || row.running || row.seq > entry.seq) {
				runningClaims.delete(id)
			}
		}
		const running =
			[...listed.values()].filter((row) => row.running).length +
			[...runningClaims.values()].filter((entry) => entry.workspace_id === workspaceId).length
		const own = listed.get(claim.session_id)
		if (own === undefined || own.running) {
			return { ok: true, seq: null, at_limit: running >= limit }
		}
		// Slots that free up go to the sessions waiting in line first, in the order they joined it.
		const ahead = admissionAhead(workspaceId, claim.session_id, nowMs)
		if (running + ahead >= limit) {
			return { ok: false, seq: null, at_limit: true }
		}
		sql.exec("DELETE FROM admission_queue WHERE session_id = ?", claim.session_id)
		runningClaims.set(claim.session_id, {
			session_id: claim.session_id,
			workspace_id: workspaceId,
			seq: claim.seq,
			expires_at: nowMs + RUNNING_CLAIM_TTL_MS,
		})
		return { ok: true, seq: claim.seq, at_limit: running + 1 >= limit }
	}

	/** Stops counting a session as running when the turn it claimed for never started. */
	const releaseRunningClaim = (input: { readonly session_id: string; readonly seq: number }) => {
		if (runningClaims.get(input.session_id)?.seq === input.seq) {
			runningClaims.delete(input.session_id)
		}
	}

	const readTurnContext = (input: TenantTurnContextInput): TenantTurnContextResult => {
		const localWorkspace =
			input.include_workspace_paused ||
			(input.claim_running !== undefined && input.claim_running.limit === null)
				? controlPlane.getWorkspace(input.workspace_id)
				: null
		if (input.include_workspace_paused && localWorkspace?.paused === true) {
			return {
				workspace_paused: true,
				agent_version: null,
				environment: null,
				webhooks: null,
				concurrency_limited: null,
				running_claim_seq: null,
				running_at_limit: false,
				event_archive_after_turns: null,
			}
		}
		let runningClaimSeq: number | null = null
		let runningAtLimit = false
		if (input.claim_running !== undefined) {
			const limit =
				input.claim_running.limit ??
				localWorkspace?.max_running_sessions ??
				DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS
			const claimed = claimRunning(
				input.workspace_id,
				input.claim_running,
				limit,
				input.now_ms ?? now(),
			)
			if (!claimed.ok) {
				const queueUntil =
					input.claim_running.queue_until ??
					(localWorkspace?.queue_when_full === true
						? input.claim_running.queue_until_by_default
						: undefined)
				return {
					workspace_paused: false,
					agent_version: null,
					environment: null,
					webhooks: null,
					concurrency_limited: limit,
					running_claim_seq: null,
					running_at_limit: true,
					event_archive_after_turns: null,
					admission:
						queueUntil === undefined
							? null
							: joinAdmissionQueue(
									input.workspace_id,
									input.claim_running.session_id,
									input.now_ms ?? now(),
									queueUntil,
								),
				}
			}
			runningClaimSeq = claimed.seq
			runningAtLimit = claimed.at_limit
		}
		const agentVersion = resources.getAgentVersionV2(input.agent_id, input.agent_version)
		const environment = resources.getEnvironmentV2(input.environment_id)
		const webhooks =
			input.webhook_limit === null
				? null
				: controlPlane.listWebhookEndpoints({
						workspace_id: input.workspace_id,
						order: "asc",
						limit: input.webhook_limit,
						...(input.now_ms === undefined ? {} : { now_ms: input.now_ms }),
					})
		return {
			workspace_paused: false,
			agent_version: agentVersion,
			environment,
			webhooks,
			concurrency_limited: null,
			running_claim_seq: runningClaimSeq,
			running_at_limit: runningAtLimit,
			event_archive_after_turns: localWorkspace?.event_archive_after_turns ?? null,
		}
	}

	return {
		...controlPlane,
		...vaults,
		...resources,
		...evals,
		readTurnContext,
		releaseRunningClaim,
		admissionPlace: (sessionId: string) => admissionPlace(sessionId, now()),
		leaveAdmissionQueue,
		migrationReport,
		createApiKey,
		verifyApiKeyHash,
		revokeApiKey,
		cutSessionTokens,
		sessionTokensNotBefore,
		editingPlatform,
		indexPlatform,
		platformPage,
		recordListingRows,
		pageListingRows,
		getListingRow,
		getListingAgentId,
		insertAuditChainRow,
		listAuditChainRows,
		listAuditChainRowsChronological,
		recordUsageSettlement,
		listUsageLedgerRows,
		listActorUsageRows,
		recordTimeUsage,
		recordRunIndex: (row: TenantRunIndexRecord, nowMs: number) => {
			if (!resources.isErasing(row.workspace_id)) {
				failureIssues.noteFailedRun(runIndex.recordRunIndex(row), nowMs)
			}
		},
		listFailureIssues: failureIssues.listFailureIssues,
		getFailureIssue: failureIssues.getFailureIssue,
		updateFailureIssue: failureIssues.updateFailureIssue,
		...makeExperiments(sql),
		...makeAgentProfiles(sql),
		...makeTenantGoals(sql),
		...makeExporters(sql),
		...makeTenantHistoryStores(sql),
		claimRun: (input: Parameters<typeof runIndex.claimRun>[0], nowMs: number = now()) =>
			runIndex.claimRun(input, nowMs, nowMs - IDEMPOTENCY_KEY_RETENTION_MS),
		keyedRun: runIndex.keyedRun,
		keepRunAnswer: runIndex.keepRunAnswer,
		releaseRun: runIndex.releaseRun,
		listPeople: runIndex.listPeople,
		listRunIndex: runIndex.listRunIndex,
		groupRunIndex: runIndex.groupRunIndex,
		aggregateUsageLedgerSeries,
		pruneExpiredRetentionData,
		countStorage,
		pendingSessionCleanup,
		confirmSessionCleanup,
		eraseWorkspaceRecords,
	}
}

/** Return type of `makeTenantStore` unifying API keys, listings, usage, control-plane, resource, and vault stores. */
export type TenantStore = ReturnType<typeof makeTenantStore>

const parseWebhookExpirePayload = (
	raw: string,
): { readonly webhookId: string; readonly forRevision: number } | undefined => {
	try {
		const parsed: unknown = JSON.parse(raw)
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"webhookId" in parsed &&
			"forRevision" in parsed &&
			typeof parsed.webhookId === "string" &&
			typeof parsed.forRevision === "number" &&
			Number.isFinite(parsed.forRevision)
		) {
			return { webhookId: parsed.webhookId, forRevision: parsed.forRevision }
		}
		return undefined
	} catch {
		return undefined
	}
}

/** Arms the recurring `tenant_retention_prune` alarm job in `alarm_jobs` if not already scheduled. */
export const armTenantRetentionAlarm = async (
	sql: DoSql,
	alarms: ReturnType<typeof makeAlarmJobs>,
	nowMs: number,
): Promise<boolean> => {
	const existing = sqlOne(
		sql,
		"SELECT due_at FROM alarm_jobs WHERE job_id = ?",
		TENANT_RETENTION_PRUNE_JOB_ID,
	)
	if (existing !== undefined) {
		return false
	}
	await alarms.schedule({
		jobId: TENANT_RETENTION_PRUNE_JOB_ID,
		kind: TENANT_RETENTION_PRUNE_JOB_KIND,
		dueAt: nowMs + TENANT_RETENTION_INTERVAL_MS,
		policy: "retry",
		payload: null,
	})
	return true
}

const scheduleStorageCount = (alarms: ReturnType<typeof makeAlarmJobs>, dueAt: number) =>
	alarms.schedule({
		jobId: TENANT_STORAGE_COUNT_JOB_ID,
		kind: TENANT_STORAGE_COUNT_JOB_KIND,
		dueAt,
		policy: "retry",
		payload: null,
	})

/** Arms the daily storage count for the next UTC midnight if it is not already scheduled. */
export const armTenantStorageCount = async (
	sql: DoSql,
	alarms: ReturnType<typeof makeAlarmJobs>,
	nowMs: number,
): Promise<boolean> => {
	if (
		sqlOne(sql, "SELECT due_at FROM alarm_jobs WHERE job_id = ?", TENANT_STORAGE_COUNT_JOB_ID) !==
		undefined
	) {
		return false
	}
	await scheduleStorageCount(alarms, floorDay(nowMs) + DAY_MS)
	return true
}

/** Executes due `TenantDO` alarm jobs (`byte_purge`, `file_expiry`, `webhook_expire_secret`, recurring `tenant_retention_prune` and `tenant_storage_count`). */
export const runTenantAlarmJobs = async (
	store: TenantStore,
	alarms: ReturnType<typeof makeAlarmJobs>,
	nowMs: number,
	options?: {
		readonly purge?: (kind: ByteKind, id: string) => Promise<void>
		readonly observePurge?: (
			kind: ByteKind,
			overdueMs: number,
			ageMs: number,
			success: boolean,
		) => void
		/** Publishes that a file reached the end of its lifetime; it hears of one again after a failure. */
		readonly announceExpired?: (file: TenantFileRecord) => Promise<void>
		readonly retentionBatchLimit?: number
		readonly storageBatchLimit?: number
		readonly onRetentionArmedChange?: (armed: boolean) => void
	},
) =>
	alarms.runDue(nowMs, {
		byte_purge: async (job) => {
			const { kind, id, deletedAt } = store.ownedBytePurge(job.jobId, job.payloadJson)
			if (!options?.purge) {
				throw new Error("Byte purge binding unavailable")
			}
			let success = false
			try {
				await options.purge(kind, id)
				success = true
			} finally {
				options.observePurge?.(kind, nowMs - job.dueAt, nowMs - deletedAt, success)
			}
		},
		[FILE_EXPIRY_JOB_KIND]: async (job) => {
			const file = store.expireFile(job.jobId, nowMs)
			if (file === null || file.internal) {
				return
			}
			store.recordListingRows(
				[fileDeletedListingRow(file.id, file.workspace_id, file.updated_at)],
				[],
			)
			if (options?.announceExpired === undefined) {
				throw new Error("No publisher for expired files")
			}
			await options.announceExpired(file)
		},
		[TENANT_STORAGE_COUNT_JOB_KIND]: async () => {
			store.queueOverdueFiles(nowMs)
			const report = store.countStorage(nowMs, options?.storageBatchLimit)
			if (report.has_more) {
				await scheduleStorageCount(alarms, nowMs + TENANT_RETENTION_CONTINUATION_DELAY_MS)
			} else if (report.has_storage) {
				await scheduleStorageCount(alarms, floorDay(nowMs) + DAY_MS)
			}
		},
		[TENANT_WEBHOOK_EXPIRE_SECRET_JOB_KIND]: (job) => {
			const parsed = parseWebhookExpirePayload(job.payloadJson)
			if (parsed !== undefined) {
				store.expirePreviousWebhookSecret(parsed.webhookId, parsed.forRevision, nowMs)
			}
		},
		[TENANT_RETENTION_PRUNE_JOB_KIND]: async () => {
			options?.onRetentionArmedChange?.(false)
			const report = store.pruneExpiredRetentionData(nowMs, options?.retentionBatchLimit)
			if (report.has_more) {
				await alarms.schedule({
					jobId: TENANT_RETENTION_PRUNE_JOB_ID,
					kind: TENANT_RETENTION_PRUNE_JOB_KIND,
					dueAt: nowMs + TENANT_RETENTION_CONTINUATION_DELAY_MS,
					policy: "retry",
					payload: null,
				})
				options?.onRetentionArmedChange?.(true)
			} else if (report.has_retained_data) {
				await alarms.schedule({
					jobId: TENANT_RETENTION_PRUNE_JOB_ID,
					kind: TENANT_RETENTION_PRUNE_JOB_KIND,
					dueAt: Math.min(
						nowMs + TENANT_RETENTION_INTERVAL_MS,
						Math.max(
							nowMs + TENANT_RETENTION_MIN_INTERVAL_MS,
							(report.oldest_idempotency_key_at ?? nowMs) + IDEMPOTENCY_KEY_RETENTION_MS + 1,
						),
					),
					policy: "retry",
					payload: null,
				})
				options?.onRetentionArmedChange?.(true)
			}
		},
	})
