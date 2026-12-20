import type { BudgetWindowKind } from "@checkfu/domain/Budgets"
import type {
	AgentId,
	AutomationId,
	SessionId,
	UsageGroupBy,
	UsageSeriesGranularity,
	UsageTotals,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { SessionClient } from "../Session/SessionClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { computeBudgetPeriodKey } from "../Tenant/TenantStore.ts"
import type { WorkspaceBudgetAdmission } from "../Tenant/TenantStore.ts"

export interface UsageLedgerRow {
	readonly actor?: string | null
	readonly id: string
	readonly workspace_id: WorkspaceId
	readonly session_id: SessionId | null
	readonly agent_id: AgentId | null
	readonly automation_id: AutomationId | null
	readonly automation_run_id: string | null
	readonly model: string
	readonly input_tokens: number
	readonly output_tokens: number
	readonly total_tokens: number
	readonly cost_micro_usd: number
	readonly unpriced?: boolean
	readonly occurred_at_ms: number
}

export interface UsageFilter {
	readonly workspace_id: WorkspaceId
	readonly from_ms?: number
	readonly to_ms?: number
	readonly agent_id?: AgentId
	readonly session_id?: SessionId
	readonly automation_id?: AutomationId
}

export interface UsageGroup extends UsageTotals {
	readonly key: string
}

/** A workspace's stored bytes by kind, as counted once on one UTC day. */
export interface UsageStorageCount {
	readonly day_start_ms: number
	readonly files_bytes: number
	readonly artifacts_bytes: number
	readonly memories_bytes: number
}

export interface UsageListResult {
	readonly totals: UsageTotals
	readonly machine_ms: number
	readonly agent_ms: number
	readonly storage: UsageStorageCount | null
	readonly entries: ReadonlyArray<UsageLedgerRow>
	readonly groups?: ReadonlyArray<UsageGroup>
	readonly next_page: string | null
}

export interface UsageSeriesBucket {
	readonly bucket_start_ms: number
	readonly requests: number
	readonly unpriced_requests: number
	readonly input_tokens: number
	readonly output_tokens: number
	readonly total_tokens: number
	readonly cost_micro_usd: number
	readonly machine_ms: number
	readonly agent_ms: number
	readonly storage: UsageStorageCount | null
}

export interface UsageSeriesResult {
	readonly totals: UsageTotals
	readonly machine_ms: number
	readonly agent_ms: number
	readonly buckets: ReadonlyArray<UsageSeriesBucket>
}

export interface UsageStoreService {
	readonly record: (entry: UsageLedgerRow) => Effect.Effect<void>
	readonly list: (
		filter: UsageFilter,
		options?: {
			readonly limit?: number
			readonly page?: string
			readonly group_by?: UsageGroupBy
		},
	) => Effect.Effect<UsageListResult>
	readonly series: (
		filter: UsageFilter,
		granularity: UsageSeriesGranularity,
	) => Effect.Effect<UsageSeriesResult>
}

export class UsageStore extends Context.Service<UsageStore, UsageStoreService>()(
	"@checkfu/api/UsageStore",
) {}

export const budgetPeriodKey = (windowKind: BudgetWindowKind, nowMs: number): string =>
	computeBudgetPeriodKey(windowKind, nowMs)

const bucketStartMs = (timestampMs: number, granularity: UsageSeriesGranularity): number => {
	const size = granularity === "hour" ? 3_600_000 : 86_400_000
	return Math.floor(timestampMs / size) * size
}

const aggregateTotals = (rows: ReadonlyArray<UsageLedgerRow>): UsageTotals => {
	let requests = 0
	let unpriced_requests = 0
	let input_tokens = 0
	let output_tokens = 0
	let total_tokens = 0
	let cost_micro_usd = 0
	for (const row of rows) {
		requests += 1
		unpriced_requests += row.unpriced === true ? 1 : 0
		input_tokens += row.input_tokens
		output_tokens += row.output_tokens
		total_tokens += row.total_tokens
		cost_micro_usd += row.cost_micro_usd
	}
	return { requests, unpriced_requests, input_tokens, output_tokens, total_tokens, cost_micro_usd }
}

const buildSeries = (
	rows: ReadonlyArray<UsageLedgerRow>,
	granularity: UsageSeriesGranularity,
): UsageSeriesResult => {
	const map = new Map<number, UsageSeriesBucket>()
	for (const row of rows) {
		const start = bucketStartMs(row.occurred_at_ms, granularity)
		const prev = map.get(start)
		if (prev === undefined) {
			map.set(start, {
				bucket_start_ms: start,
				requests: 1,
				unpriced_requests: row.unpriced === true ? 1 : 0,
				input_tokens: row.input_tokens,
				output_tokens: row.output_tokens,
				total_tokens: row.total_tokens,
				cost_micro_usd: row.cost_micro_usd,
				machine_ms: 0,
				agent_ms: 0,
				storage: null,
			})
		} else {
			map.set(start, {
				bucket_start_ms: start,
				requests: prev.requests + 1,
				unpriced_requests: prev.unpriced_requests + (row.unpriced === true ? 1 : 0),
				input_tokens: prev.input_tokens + row.input_tokens,
				output_tokens: prev.output_tokens + row.output_tokens,
				total_tokens: prev.total_tokens + row.total_tokens,
				cost_micro_usd: prev.cost_micro_usd + row.cost_micro_usd,
				machine_ms: 0,
				agent_ms: 0,
				storage: null,
			})
		}
	}
	const buckets = [...map.values()].toSorted((a, b) => a.bucket_start_ms - b.bucket_start_ms)
	return { totals: aggregateTotals(rows), machine_ms: 0, agent_ms: 0, buckets }
}

const groupKey = (row: UsageLedgerRow, groupBy: UsageGroupBy): string =>
	({ agent: row.agent_id, session: row.session_id, model: row.model, actor: row.actor })[groupBy] ??
	""

const buildGroups = (
	rows: ReadonlyArray<UsageLedgerRow>,
	groupBy: UsageGroupBy,
): ReadonlyArray<UsageGroup> => {
	const byKey = new Map<string, Array<UsageLedgerRow>>()
	for (const row of rows) {
		const key = groupKey(row, groupBy)
		byKey.set(key, [...(byKey.get(key) ?? []), row])
	}
	return [...byKey]
		.map(([key, group]) => ({ key, ...aggregateTotals(group) }))
		.toSorted(
			(a, b) =>
				b.cost_micro_usd - a.cost_micro_usd ||
				b.total_tokens - a.total_tokens ||
				a.key.localeCompare(b.key),
		)
}

const parseUsageCursor = (
	cursor: string,
): { readonly occurred_at_ms: number; readonly id: string } | null => {
	const split = cursor.indexOf(":")
	if (split <= 0) {
		return null
	}
	const occurred_at_ms = Number(cursor.slice(0, split))
	const id = cursor.slice(split + 1)
	if (!Number.isSafeInteger(occurred_at_ms) || id.length === 0) {
		return null
	}
	return { occurred_at_ms, id }
}

const formatUsageCursor = (row: UsageLedgerRow): string => `${row.occurred_at_ms}:${row.id}`

const matchesFilter = (row: UsageLedgerRow, filter: UsageFilter): boolean =>
	row.workspace_id === filter.workspace_id &&
	(filter.from_ms === undefined || row.occurred_at_ms >= filter.from_ms) &&
	(filter.to_ms === undefined || row.occurred_at_ms <= filter.to_ms) &&
	(filter.agent_id === undefined || row.agent_id === filter.agent_id) &&
	(filter.session_id === undefined || row.session_id === filter.session_id) &&
	(filter.automation_id === undefined || row.automation_id === filter.automation_id)

export const makeUsageStoreMemory = () => {
	const rows = new Map<string, UsageLedgerRow>()

	const service: UsageStoreService = {
		record: (entry) =>
			Effect.sync(() => {
				if (!rows.has(entry.id)) {
					rows.set(entry.id, entry)
				}
			}),
		list: (filter, options) =>
			Effect.sync(() => {
				const matching = [...rows.values()]
					.filter((row) => matchesFilter(row, filter))
					.toSorted((a, b) =>
						b.occurred_at_ms !== a.occurred_at_ms
							? b.occurred_at_ms - a.occurred_at_ms
							: b.id.localeCompare(a.id),
					)
				const totals = aggregateTotals(matching)
				const cursor = options?.page === undefined ? null : parseUsageCursor(options.page)
				const after =
					cursor === null
						? matching
						: matching.filter(
								(row) =>
									row.occurred_at_ms < cursor.occurred_at_ms ||
									(row.occurred_at_ms === cursor.occurred_at_ms && row.id < cursor.id),
							)
				const limit = Math.max(1, Math.min(options?.limit ?? 50, 100))
				const entries = after.slice(0, limit)
				const last = entries.at(-1)
				return {
					totals,
					machine_ms: 0,
					agent_ms: 0,
					storage: null,
					entries,
					...(options?.group_by === undefined
						? {}
						: { groups: buildGroups(matching, options.group_by) }),
					next_page: after.length > limit && last !== undefined ? formatUsageCursor(last) : null,
				}
			}),
		series: (filter, granularity) =>
			Effect.sync(() => {
				const matching = [...rows.values()].filter((row) => matchesFilter(row, filter))
				return buildSeries(matching, granularity)
			}),
	}

	return {
		service,
		layer: Layer.succeed(UsageStore, service),
	}
}

export const RUNAWAY_SPEND_ABORT_MULTIPLIER = 2

export const shouldAbortRunawaySpend = (
	settledUnits: number,
	limitUnits: number | undefined,
): boolean =>
	limitUnits !== undefined &&
	(limitUnits <= 0 ? settledUnits > 0 : settledUnits >= limitUnits * RUNAWAY_SPEND_ABORT_MULTIPLIER)

/**
 * Asks the workspace how its blocking budgets stand for a session. A workspace that cannot answer
 * is `unavailable`: a spend guard does not admit work it cannot account for.
 */
export const workspaceBudgetAdmission = (input: {
	readonly workspaceId: WorkspaceId
	readonly agentId: string
	readonly sessionId: string
	readonly nowMs: number
	/** Machine time spent but not recorded yet, counted against blocking machine_ms budgets. */
	readonly pendingMachineMs?: number
}): Effect.Effect<WorkspaceBudgetAdmission | "unavailable"> =>
	Effect.gen(function* () {
		const tenants = Option.getOrUndefined(yield* Effect.serviceOption(TenantClient))
		if (tenants === undefined) {
			return "open" as const
		}
		return yield* tenants.forTenant(input.workspaceId).workspaceBudgetAdmission({
			workspace_id: input.workspaceId,
			agent_id: input.agentId,
			session_id: input.sessionId,
			now_ms: input.nowMs,
			...(input.pendingMachineMs === undefined
				? {}
				: { pending_machine_ms: input.pendingMachineMs }),
		})
	}).pipe(
		Effect.catchDefect(() => Effect.succeed("unavailable" as const)),
		Effect.orElseSucceed(() => "unavailable" as const),
	)

export const isRunawayOverWorkspaceBudget = (input: {
	readonly workspaceId: WorkspaceId
	readonly agentId: string
	readonly sessionId: string
	readonly nowMs: number
}) =>
	Effect.gen(function* () {
		const tenants = Option.getOrUndefined(yield* Effect.serviceOption(TenantClient))
		if (tenants === undefined) {
			return false
		}
		return yield* tenants.forTenant(input.workspaceId).isRunawayOverWorkspaceBudget({
			workspace_id: input.workspaceId,
			agent_id: input.agentId,
			session_id: input.sessionId,
			now_ms: input.nowMs,
		})
	}).pipe(Effect.orElseSucceed(() => false))

export const enforceRunawaySpendAbort = (input: {
	readonly sessionId: SessionId
	readonly workspaceId: WorkspaceId
	readonly agentId: string
	readonly nowMs: number
	readonly onAbort?: (sessionId: SessionId, turn: number) => Effect.Effect<void>
}) =>
	Effect.gen(function* () {
		const sessionClient = Option.getOrUndefined(yield* Effect.serviceOption(SessionClient))
		if (sessionClient === undefined) {
			return false
		}
		const stub = sessionClient.forSession(input.sessionId)
		const state = yield* stub.getState()
		if (state.status !== "running") {
			return false
		}
		const runawaySession = shouldAbortRunawaySpend(
			state.spend.settledMicroUsd,
			state.spend.limitMicroUsd,
		)
		const runawayBudget = runawaySession
			? true
			: yield* isRunawayOverWorkspaceBudget({
					workspaceId: input.workspaceId,
					agentId: input.agentId,
					sessionId: input.sessionId,
					nowMs: input.nowMs,
				})
		if (!runawayBudget) {
			return false
		}
		yield* stub.receiveTenantBudgetStop().pipe(Effect.ignore)
		if (input.onAbort !== undefined) {
			yield* input.onAbort(input.sessionId, state.turn).pipe(Effect.ignore)
		}
		return true
	}).pipe(Effect.orElseSucceed(() => false))
