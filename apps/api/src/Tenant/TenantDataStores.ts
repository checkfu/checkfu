import * as Cloudflare from "@alchemy.run/cloudflare"
import { AuditRecordId } from "@checkfu/domain/Audit"
import {
	ListingStore,
	listingCursor,
	mergeListingChanges,
	parseListingCursor,
} from "@checkfu/domain/Listing"
import { AgentId, DEFAULT_WORKSPACE_ID, SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { UsageSeriesGranularity } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { AuditStore } from "../Audit/AuditStore.ts"
import type { StoredAuditRow } from "../Audit/AuditStore.ts"
import { placedStub, placement } from "../Placement.ts"
import { UsageStore } from "../Usage/UsageStore.ts"
import type { UsageLedgerRow, UsageSeriesBucket, UsageSeriesResult } from "../Usage/UsageStore.ts"
import { TenantDO } from "./Tenant.do.ts"
import type {
	TenantAuditChainRow,
	TenantListingMemoryMount,
	TenantListingUpsertRow,
	TenantUsageLedgerRow,
} from "./TenantStore.ts"
import { TenantWorker } from "./TenantWorkerDef.ts"

const GLOBAL_DIRECTORY_KINDS = new Set(["workspace", "api_key", "mcp_event_subscription"])

const toStoredAuditRow = (row: TenantAuditChainRow): StoredAuditRow => ({
	id: AuditRecordId.make(row.id),
	workspace_id: WorkspaceId.make(row.workspace_id),
	sequence: row.sequence,
	action: row.action,
	actor_id: row.actor_id,
	resource_id: row.resource_id,
	detail_json: row.detail_json,
	previous_head_hash: row.previous_head_hash,
	content_hash: row.content_hash,
	head_hash: row.head_hash,
	redaction_target_record_id: row.redaction_target_record_id,
	redaction_original_hash: row.redaction_original_hash,
	redaction_replacement_hash: row.redaction_replacement_hash,
	occurred_at_ms: row.occurred_at_ms,
})

const toUsageLedgerRow = (row: TenantUsageLedgerRow): UsageLedgerRow => ({
	id: row.id,
	workspace_id: WorkspaceId.make(row.workspace_id),
	session_id: SessionId.make(row.session_id),
	agent_id: AgentId.make(row.agent_id),
	model: row.model,
	input_tokens: row.input_tokens,
	output_tokens: row.output_tokens,
	total_tokens: row.total_tokens,
	cost_micro_usd: row.cost_micro_usd,
	occurred_at_ms: row.occurred_at_ms,
})

const buildUsageSeries = (
	rows: ReadonlyArray<UsageLedgerRow>,
	granularity: UsageSeriesGranularity,
): UsageSeriesResult => {
	const bucketSize = granularity === "hour" ? 3_600_000 : 86_400_000
	let requests = 0
	let input_tokens = 0
	let output_tokens = 0
	let total_tokens = 0
	let cost_micro_usd = 0
	const map = new Map<
		number,
		{
			bucket_start_ms: number
			requests: number
			input_tokens: number
			output_tokens: number
			total_tokens: number
			cost_micro_usd: number
		}
	>()
	for (const row of rows) {
		requests += 1
		input_tokens += row.input_tokens
		output_tokens += row.output_tokens
		total_tokens += row.total_tokens
		cost_micro_usd += row.cost_micro_usd
		const start = Math.floor(row.occurred_at_ms / bucketSize) * bucketSize
		const existing = map.get(start)
		if (existing === undefined) {
			map.set(start, {
				bucket_start_ms: start,
				requests: 1,
				input_tokens: row.input_tokens,
				output_tokens: row.output_tokens,
				total_tokens: row.total_tokens,
				cost_micro_usd: row.cost_micro_usd,
			})
		} else {
			existing.requests += 1
			existing.input_tokens += row.input_tokens
			existing.output_tokens += row.output_tokens
			existing.total_tokens += row.total_tokens
			existing.cost_micro_usd += row.cost_micro_usd
		}
	}
	const buckets: ReadonlyArray<UsageSeriesBucket> = [...map.values()].toSorted(
		(a, b) => a.bucket_start_ms - b.bucket_start_ms,
	)
	return {
		totals: { requests, input_tokens, output_tokens, total_tokens, cost_micro_usd },
		buckets,
	}
}

const bindTenantStubs = Effect.gen(function* () {
	const namespace = yield* TenantDO.from(Cloudflare.Worker.ref(TenantWorker))
	const where = yield* Effect.orDie(placement)
	const runtime = yield* Cloudflare.Worker
	const stubs = placedStub(namespace, where)
	const run = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A> =>
		effect.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
	return { stubs, run }
})

/**
 * Direct SQLite Durable Object `ListingStore` backed by `TenantDO` (zero D1 on the request path).
 */
export const TenantListingStore = Layer.effect(
	ListingStore,
	Effect.gen(function* () {
		const { stubs, run } = yield* bindTenantStubs
		return ListingStore.of({
			record: (changes) =>
				Effect.gen(function* () {
					const merged = mergeListingChanges(changes)
					if (merged.length === 0) {
						return
					}
					const grouped = new Map<
						string,
						{
							readonly rows: Array<TenantListingUpsertRow>
							readonly mounts: Array<TenantListingMemoryMount>
						}
					>()
					const bucketFor = (tenantId: string) => {
						let existing = grouped.get(tenantId)
						if (existing === undefined) {
							existing = { rows: [], mounts: [] }
							grouped.set(tenantId, existing)
						}
						return existing
					}
					for (const row of merged) {
						const tenantId = row.workspace_id ?? DEFAULT_WORKSPACE_ID
						const upsert: TenantListingUpsertRow = {
							kind: row.kind,
							id: row.id,
							workspace_id: tenantId,
							created_at: row.created_at,
							agent_id: row.agent_id,
							status: row.status,
							resource_created_at: row.resource_created_at ?? null,
							resource_name_search: row.resource_name?.search ?? null,
							resource_name_version: row.resource_name?.version ?? null,
							session_agent_version: row.session_agent_version ?? null,
							session_title_search: row.session_title_search ?? null,
							file_name_search: row.file_name_search ?? null,
							file_session_id: row.file_session_id ?? null,
							deployment_id: row.deployment_id ?? null,
							run_trigger: row.run_trigger ?? null,
							run_has_error: row.run_has_error === undefined ? null : Number(row.run_has_error),
							run_status: row.run_status ?? null,
							session_status: row.session_status?.value ?? null,
							session_status_seq: row.session_status?.seq ?? null,
							session_requires_action:
								row.session_status === undefined
									? null
									: Number(row.session_status.requires_action),
						}
						const target = bucketFor(tenantId)
						target.rows.push(upsert)
						for (const memoryStoreId of row.memory_store_ids ?? []) {
							target.mounts.push({ session_id: row.id, memory_store_id: memoryStoreId })
						}
						if (tenantId !== DEFAULT_WORKSPACE_ID && GLOBAL_DIRECTORY_KINDS.has(row.kind)) {
							bucketFor(DEFAULT_WORKSPACE_ID).rows.push(upsert)
						}
					}
					yield* Effect.forEach(
						grouped.entries(),
						([tenantId, batch]) => run(stubs(tenantId).recordListingRows(batch.rows, batch.mounts)),
						{ discard: true },
					)
				}),
			page: (filter, { after, take }) => {
				const tenantId = filter.workspace_id ?? DEFAULT_WORKSPACE_ID
				const cursor = after === undefined ? undefined : parseListingCursor(after)
				return run(stubs(tenantId).pageListingRows(filter, cursor, take + 1)).pipe(
					Effect.map((rows) => {
						const entries = rows.slice(0, take)
						const last = entries.at(-1)
						return {
							entries,
							cursor: rows.length > take && last !== undefined ? listingCursor(last) : null,
						}
					}),
				)
			},
			get: (kind, id, workspaceId) =>
				run(stubs(workspaceId ?? DEFAULT_WORKSPACE_ID).getListingRow(kind, id, workspaceId)),
		})
	}),
)

/**
 * Direct SQLite Durable Object `AuditStore` backed by `TenantDO` (zero D1 on the request path).
 */
export const TenantAuditStore = Layer.effect(
	AuditStore,
	Effect.gen(function* () {
		const { stubs, run } = yield* bindTenantStubs
		return AuditStore.of({
			insert: (row) => run(stubs(row.workspace_id).insertAuditChainRow(row)),
			list: (workspaceId, options) =>
				run(stubs(workspaceId).listAuditChainRows(workspaceId, options)).pipe(
					Effect.map((result) => ({
						records: result.records.map(toStoredAuditRow),
						next_page: result.next_page,
					})),
				),
			listChronological: (workspaceId, action) =>
				run(stubs(workspaceId).listAuditChainRowsChronological(workspaceId, action)).pipe(
					Effect.map((rows) => rows.map(toStoredAuditRow)),
				),
			deleteByWorkspace: (workspaceId) =>
				run(stubs(workspaceId).deleteAuditChainRowsByWorkspace(workspaceId)),
		})
	}),
)

/**
 * Direct SQLite Durable Object `UsageStore` backed by `TenantDO` (zero D1 on the request path).
 */
export const TenantUsageStore = Layer.effect(
	UsageStore,
	Effect.gen(function* () {
		const { stubs, run } = yield* bindTenantStubs
		return UsageStore.of({
			record: (entry) => run(stubs(entry.workspace_id).recordUsageLedgerRow(entry)),
			list: (filter, options) =>
				run(stubs(filter.workspace_id).listUsageLedgerRows(filter, options)).pipe(
					Effect.map((result) => ({
						totals: result.totals,
						entries: result.entries.map(toUsageLedgerRow),
						next_page: result.next_page,
					})),
				),
			series: (filter, granularity) =>
				run(stubs(filter.workspace_id).listUsageLedgerRowsChronological(filter)).pipe(
					Effect.map((rows) => buildUsageSeries(rows.map(toUsageLedgerRow), granularity)),
				),
			deleteBySession: (workspaceId, sessionId) =>
				run(stubs(workspaceId).deleteUsageLedgerRowsBySession(workspaceId, sessionId)),
			deleteByWorkspace: (workspaceId) =>
				run(stubs(workspaceId).deleteUsageLedgerRowsByWorkspace(workspaceId)),
		})
	}),
)
