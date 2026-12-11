import { MAX_SETTLEMENT_BUDGETS, SessionUsage } from "@checkfu/domain/Usage"
import {
	Harness,
	MarkSessionModelSpendBlocked,
	Session,
	SessionId as DomainSessionId,
} from "@checkfu/domain/Session"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as SQL from "@alchemy.run/cloudflare/D1/SQL"
import type { BudgetWindowKind } from "@checkfu/domain/Budgets"
import { RecordBudgetSpend, WorkspaceBudget, BudgetId } from "@checkfu/domain/Budgets"
import { AgentId, SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { UsageSeriesGranularity, UsageTotals } from "@checkfu/sdk/Schemas"
import { ListingStore } from "@checkfu/domain/Listing"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as SqlClient from "effect/sql/SqlClient"
import { ListingDatabase } from "../D1ListingStore.ts"

export interface UsageLedgerRow {
	readonly id: string
	readonly workspace_id: WorkspaceId
	readonly session_id: SessionId
	readonly agent_id: AgentId
	readonly model: string
	readonly input_tokens: number
	readonly output_tokens: number
	readonly total_tokens: number
	readonly cost_micro_usd: number
	readonly occurred_at_ms: number
}

export interface UsageFilter {
	readonly workspace_id: WorkspaceId
	readonly from_ms?: number
	readonly to_ms?: number
	readonly agent_id?: AgentId
	readonly session_id?: SessionId
}

export interface UsageListResult {
	readonly totals: UsageTotals
	readonly entries: ReadonlyArray<UsageLedgerRow>
	readonly next_page: string | null
}

export interface UsageSeriesBucket {
	readonly bucket_start_ms: number
	readonly requests: number
	readonly input_tokens: number
	readonly output_tokens: number
	readonly total_tokens: number
	readonly cost_micro_usd: number
}

export interface UsageSeriesResult {
	readonly totals: UsageTotals
	readonly buckets: ReadonlyArray<UsageSeriesBucket>
}

export interface UsageStoreService {
	readonly record: (entry: UsageLedgerRow) => Effect.Effect<void>
	readonly list: (
		filter: UsageFilter,
		options?: { readonly limit?: number; readonly page?: string },
	) => Effect.Effect<UsageListResult>
	readonly series: (
		filter: UsageFilter,
		granularity: UsageSeriesGranularity,
	) => Effect.Effect<UsageSeriesResult>
	readonly deleteBySession: (
		workspaceId: WorkspaceId,
		sessionId: SessionId,
	) => Effect.Effect<number>
	readonly deleteByWorkspace: (workspaceId: WorkspaceId) => Effect.Effect<number>
}

export class UsageStore extends Context.Service<UsageStore, UsageStoreService>()(
	"@checkfu/api/UsageStore",
) {}

export const budgetPeriodKey = (windowKind: BudgetWindowKind, nowMs: number): string => {
	if (windowKind === "lifetime") {
		return "lifetime"
	}
	const iso = new Date(nowMs).toISOString()
	return windowKind === "daily" ? iso.slice(0, 10) : iso.slice(0, 7)
}

const calendarPeriodOrder = (key: string): number | undefined => {
	if (!/^[0-9]{4}-[0-9]{2}(?:-[0-9]{2})?$/u.test(key)) {
		return undefined
	}
	const digits = key.replaceAll("-", "")
	return Number(digits.length === 6 ? digits + "00" : digits)
}

const bucketStartMs = (timestampMs: number, granularity: UsageSeriesGranularity): number => {
	const size = granularity === "hour" ? 3_600_000 : 86_400_000
	return Math.floor(timestampMs / size) * size
}

const emptyTotals = (): UsageTotals => ({
	requests: 0,
	input_tokens: 0,
	output_tokens: 0,
	total_tokens: 0,
	cost_micro_usd: 0,
})

const aggregateTotals = (rows: ReadonlyArray<UsageLedgerRow>): UsageTotals => {
	let requests = 0
	let input_tokens = 0
	let output_tokens = 0
	let total_tokens = 0
	let cost_micro_usd = 0
	for (const row of rows) {
		requests += 1
		input_tokens += row.input_tokens
		output_tokens += row.output_tokens
		total_tokens += row.total_tokens
		cost_micro_usd += row.cost_micro_usd
	}
	return { requests, input_tokens, output_tokens, total_tokens, cost_micro_usd }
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
				input_tokens: row.input_tokens,
				output_tokens: row.output_tokens,
				total_tokens: row.total_tokens,
				cost_micro_usd: row.cost_micro_usd,
			})
		} else {
			map.set(start, {
				bucket_start_ms: start,
				requests: prev.requests + 1,
				input_tokens: prev.input_tokens + row.input_tokens,
				output_tokens: prev.output_tokens + row.output_tokens,
				total_tokens: prev.total_tokens + row.total_tokens,
				cost_micro_usd: prev.cost_micro_usd + row.cost_micro_usd,
			})
		}
	}
	const buckets = [...map.values()].toSorted((a, b) => a.bucket_start_ms - b.bucket_start_ms)
	return { totals: aggregateTotals(rows), buckets }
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
	(filter.session_id === undefined || row.session_id === filter.session_id)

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
					entries,
					next_page: after.length > limit && last !== undefined ? formatUsageCursor(last) : null,
				}
			}),
		series: (filter, granularity) =>
			Effect.sync(() => {
				const matching = [...rows.values()].filter((row) => matchesFilter(row, filter))
				return buildSeries(matching, granularity)
			}),
		deleteBySession: (workspaceId, sessionId) =>
			Effect.sync(() => {
				let deleted = 0
				for (const [id, row] of rows) {
					if (row.workspace_id === workspaceId && row.session_id === sessionId) {
						rows.delete(id)
						deleted += 1
					}
				}
				return deleted
			}),
		deleteByWorkspace: (workspaceId) =>
			Effect.sync(() => {
				let deleted = 0
				for (const [id, row] of rows) {
					if (row.workspace_id === workspaceId) {
						rows.delete(id)
						deleted += 1
					}
				}
				return deleted
			}),
	}

	return {
		service,
		layer: Layer.succeed(UsageStore, service),
	}
}

interface SqlUsageRow {
	readonly id: string
	readonly workspace_id: string
	readonly session_id: string
	readonly agent_id: string
	readonly model: string
	readonly input_tokens: number | string | bigint
	readonly output_tokens: number | string | bigint
	readonly total_tokens: number | string | bigint
	readonly cost_micro_usd: number | string | bigint
	readonly occurred_at_ms: number | string | bigint
}

interface SqlTotalsRow {
	readonly requests: number | string | bigint
	readonly input_tokens: number | string | bigint | null
	readonly output_tokens: number | string | bigint | null
	readonly total_tokens: number | string | bigint | null
	readonly cost_micro_usd: number | string | bigint | null
}

const toLedgerRow = (row: SqlUsageRow): UsageLedgerRow => ({
	id: row.id,
	workspace_id: WorkspaceId.make(row.workspace_id),
	session_id: SessionId.make(row.session_id),
	agent_id: AgentId.make(row.agent_id),
	model: row.model,
	input_tokens: Number(row.input_tokens),
	output_tokens: Number(row.output_tokens),
	total_tokens: Number(row.total_tokens),
	cost_micro_usd: Number(row.cost_micro_usd),
	occurred_at_ms: Number(row.occurred_at_ms),
})

export const SqlUsageStore = Layer.effect(
	UsageStore,
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const predicates = (filter: UsageFilter) => [
			sql`workspace_id = ${filter.workspace_id}`,
			...(filter.from_ms === undefined ? [] : [sql`occurred_at_ms >= ${filter.from_ms}`]),
			...(filter.to_ms === undefined ? [] : [sql`occurred_at_ms <= ${filter.to_ms}`]),
			...(filter.agent_id === undefined ? [] : [sql`agent_id = ${filter.agent_id}`]),
			...(filter.session_id === undefined ? [] : [sql`session_id = ${filter.session_id}`]),
		]

		return UsageStore.of({
			record: (entry) =>
				Effect.orDie(
					sql`INSERT INTO usage_ledger (
						id, workspace_id, session_id, agent_id, model,
						input_tokens, output_tokens, total_tokens, cost_micro_usd, occurred_at_ms
					) VALUES (
						${entry.id}, ${entry.workspace_id}, ${entry.session_id}, ${entry.agent_id}, ${entry.model},
						${entry.input_tokens}, ${entry.output_tokens}, ${entry.total_tokens}, ${entry.cost_micro_usd}, ${entry.occurred_at_ms}
					) ON CONFLICT (id) DO NOTHING`,
				).pipe(Effect.asVoid),
			list: (filter, options) =>
				Effect.orDie(
					Effect.gen(function* () {
						const baseWhere = sql.and(predicates(filter))
						const totalsRows = yield* sql<SqlTotalsRow>`
							SELECT
								COUNT(*) AS requests,
								COALESCE(SUM(input_tokens), 0) AS input_tokens,
								COALESCE(SUM(output_tokens), 0) AS output_tokens,
								COALESCE(SUM(total_tokens), 0) AS total_tokens,
								COALESCE(SUM(cost_micro_usd), 0) AS cost_micro_usd
							FROM usage_ledger
							WHERE ${baseWhere}
						`
						const totalsRow = totalsRows[0]
						const totals: UsageTotals =
							totalsRow === undefined
								? emptyTotals()
								: {
										requests: Number(totalsRow.requests),
										input_tokens: Number(totalsRow.input_tokens ?? 0),
										output_tokens: Number(totalsRow.output_tokens ?? 0),
										total_tokens: Number(totalsRow.total_tokens ?? 0),
										cost_micro_usd: Number(totalsRow.cost_micro_usd ?? 0),
									}
						const cursor = options?.page === undefined ? null : parseUsageCursor(options.page)
						const limit = Math.max(1, Math.min(options?.limit ?? 50, 100))
						const pageWhere = sql.and([
							...predicates(filter),
							...(cursor === null
								? []
								: [
										sql`(occurred_at_ms < ${cursor.occurred_at_ms} OR (occurred_at_ms = ${cursor.occurred_at_ms} AND id < ${cursor.id}))`,
									]),
						])
						const fetched = yield* sql<SqlUsageRow>`
							SELECT id, workspace_id, session_id, agent_id, model,
								input_tokens, output_tokens, total_tokens, cost_micro_usd, occurred_at_ms
							FROM usage_ledger
							WHERE ${pageWhere}
							ORDER BY occurred_at_ms DESC, id DESC
							LIMIT ${limit + 1}
						`
						const hasMore = fetched.length > limit
						const entries = fetched.slice(0, limit).map(toLedgerRow)
						const last = entries.at(-1)
						return {
							totals,
							entries,
							next_page: hasMore && last !== undefined ? formatUsageCursor(last) : null,
						}
					}),
				),
			series: (filter, granularity) =>
				Effect.orDie(
					Effect.gen(function* () {
						const rows = yield* sql<SqlUsageRow>`
							SELECT id, workspace_id, session_id, agent_id, model,
								input_tokens, output_tokens, total_tokens, cost_micro_usd, occurred_at_ms
							FROM usage_ledger
							WHERE ${sql.and(predicates(filter))}
							ORDER BY occurred_at_ms ASC
						`
						return buildSeries(rows.map(toLedgerRow), granularity)
					}),
				),
			deleteBySession: (workspaceId, sessionId) =>
				Effect.orDie(
					Effect.gen(function* () {
						const countRows = yield* sql<{ readonly n: number | string }>`
							SELECT COUNT(*) AS n FROM usage_ledger
							WHERE workspace_id = ${workspaceId} AND session_id = ${sessionId}
						`
						yield* sql`
							DELETE FROM usage_ledger
							WHERE workspace_id = ${workspaceId} AND session_id = ${sessionId}
						`
						return Number(countRows[0]?.n ?? 0)
					}),
				),
			deleteByWorkspace: (workspaceId) =>
				Effect.orDie(
					Effect.gen(function* () {
						const countRows = yield* sql<{ readonly n: number | string }>`
							SELECT COUNT(*) AS n FROM usage_ledger
							WHERE workspace_id = ${workspaceId}
						`
						yield* sql`DELETE FROM usage_ledger WHERE workspace_id = ${workspaceId}`
						return Number(countRows[0]?.n ?? 0)
					}),
				),
		})
	}),
)

export const D1UsageStore = SqlUsageStore.pipe(
	Layer.provide(
		Layer.unwrap(
			Effect.gen(function* () {
				return SQL.D1Layer(yield* Cloudflare.D1.QueryDatabase(yield* ListingDatabase))
			}),
		),
	),
)

export const RUNAWAY_SPEND_ABORT_MULTIPLIER = 2

export const shouldAbortRunawaySpend = (
	settledUnits: number,
	limitUnits: number | undefined,
): boolean =>
	limitUnits !== undefined &&
	(limitUnits <= 0 ? settledUnits > 0 : settledUnits >= limitUnits * RUNAWAY_SPEND_ABORT_MULTIPLIER)

/**
 * Checks whether any active `action === "block"` budget covering this workspace/agent/session
 * has already reached its hard limit in the current window.
 */
const matchesBlockingBudget = (
	input: {
		readonly workspaceId: WorkspaceId
		readonly agentId: string
		readonly sessionId: string
		readonly nowMs: number
	},
	exceeds: (effectiveSpent: number, hardLimit: number) => boolean,
) =>
	Effect.gen(function* () {
		const listing = Option.getOrUndefined(yield* Effect.serviceOption(ListingStore))
		const budgets = Option.getOrUndefined(yield* Effect.serviceOption(WorkspaceBudget))
		if (listing === undefined || budgets === undefined) {
			return false
		}
		const page = yield* listing.page(
			{
				kind: "budget",
				workspace_id: input.workspaceId,
				include_archived: false,
				agent_id: null,
				order: "asc",
			},
			{ take: 100, after: undefined },
		)
		for (const entry of page.entries) {
			const state = yield* budgets.get(BudgetId.make(entry.id))
			if (state.status !== "active" || state.action !== "block") {
				continue
			}
			const applies =
				state.scope_kind === "workspace" ||
				(state.scope_kind === "agent" && state.scope_resource_id === input.agentId) ||
				(state.scope_kind === "session" && state.scope_resource_id === input.sessionId)
			if (!applies) {
				continue
			}
			const currentPeriod = budgetPeriodKey(state.window_kind, input.nowMs)
			const effectiveSpent =
				state.window_kind === "lifetime" || state.period_key === currentPeriod
					? state.spent_units
					: 0
			if (exceeds(effectiveSpent, state.hard_limit)) {
				return true
			}
		}
		return false
	}).pipe(Effect.orElseSucceed(() => false))

export const isBlockedByWorkspaceBudget = (input: {
	readonly workspaceId: WorkspaceId
	readonly agentId: string
	readonly sessionId: string
	readonly nowMs: number
}) => matchesBlockingBudget(input, (spent, limit) => spent >= limit)

export const isRunawayOverWorkspaceBudget = (input: {
	readonly workspaceId: WorkspaceId
	readonly agentId: string
	readonly sessionId: string
	readonly nowMs: number
}) => matchesBlockingBudget(input, (spent, limit) => shouldAbortRunawaySpend(spent, limit))

export const enforceRunawaySpendAbort = (input: {
	readonly sessionId: SessionId
	readonly workspaceId: WorkspaceId
	readonly agentId: string
	readonly nowMs: number
}) =>
	Effect.gen(function* () {
		const sessions = yield* Session
		const usage = yield* SessionUsage
		const domainSessionId = DomainSessionId.make(input.sessionId)
		const sessionState = yield* sessions.get(domainSessionId)
		if (sessionState._tag !== "Running") {
			return false
		}
		const usageState = yield* usage.get(domainSessionId)
		const runawaySession = shouldAbortRunawaySpend(
			usageState.known_cost_micro_usd,
			sessionState.model_spend_limit_micro_usd,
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
		yield* sessions
			.send(
				new MarkSessionModelSpendBlocked({
					session_id: domainSessionId,
					turn: sessionState.turn,
					reason: "budget_reached",
				}),
			)
			.pipe(Effect.ignore)
		const harness = Option.getOrUndefined(yield* Effect.serviceOption(Harness))
		if (harness !== undefined) {
			yield* harness
				.interrupt({ session_id: domainSessionId, turn: sessionState.turn })
				.pipe(Effect.ignore)
		}
		return true
	}).pipe(Effect.orElseSucceed(() => false))

/** Capture the eligible accounts once, before the first settlement is recorded. */
export const getSettlementBudgetTargets = (input: {
	readonly workspaceId: WorkspaceId
	readonly agentId: string
	readonly sessionId: string
}) =>
	Effect.gen(function* () {
		const listing = yield* ListingStore
		const budgets = yield* WorkspaceBudget
		const page = yield* listing.page(
			{
				kind: "budget",
				workspace_id: input.workspaceId,
				include_archived: false,
				agent_id: null,
				order: "asc",
			},
			{ take: MAX_SETTLEMENT_BUDGETS, after: undefined },
		)
		const targets: Array<BudgetId> = []
		for (const entry of page.entries) {
			const id = BudgetId.make(entry.id)
			const state = yield* budgets.get(id)
			const applies =
				state.scope_kind === "workspace" ||
				(state.scope_kind === "agent" && state.scope_resource_id === input.agentId) ||
				(state.scope_kind === "session" && state.scope_resource_id === input.sessionId)
			if (state.status === "active" && applies) {
				targets.push(id)
			}
		}
		return targets
	})

/** Replay only debits whose membership was saved with the settlement. */
export const recordSpendAgainstWorkspaceBudgets = (input: {
	readonly requestId: string
	readonly budgetTargets: ReadonlyArray<BudgetId> | undefined
	readonly workspaceId: WorkspaceId
	readonly totalTokens: number
	readonly costMicroUsd: number
	readonly nowMs: number
}) =>
	Effect.gen(function* () {
		// An unmarked legacy settlement cannot tell whether a debit already ran.
		if (input.budgetTargets === undefined || input.budgetTargets.length === 0) {
			return
		}
		const budgets = yield* WorkspaceBudget
		for (const budgetId of input.budgetTargets) {
			const state = yield* budgets.get(budgetId)
			if (state.status !== "active" && state.status !== "paused") {
				continue
			}
			const delta = state.metric === "total_tokens" ? input.totalTokens : input.costMicroUsd
			if (delta <= 0) {
				continue
			}
			const periodKey = budgetPeriodKey(state.window_kind, input.nowMs)
			const periodOrder = calendarPeriodOrder(periodKey)
			// Old snapshots have only the calendar string. New debits also compare the
			// ordered value inside the aggregate to cover a concurrent rollover.
			const currentPeriodOrder = state.period_order || calendarPeriodOrder(state.period_key) || 0
			if (periodOrder !== undefined && periodOrder < currentPeriodOrder) {
				continue
			}
			yield* budgets
				.send(
					new RecordBudgetSpend({
						budget_id: budgetId,
						workspace_id: input.workspaceId,
						period_key: periodKey,
						...(periodOrder === undefined ? {} : { period_order: periodOrder }),
						delta_units: delta,
					}),
					{ commandId: `settled-model-request:${input.requestId}` },
				)
				.pipe(Effect.ignore)
		}
	}).pipe(Effect.ignore)
