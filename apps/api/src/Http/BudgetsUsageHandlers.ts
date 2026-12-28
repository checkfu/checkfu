import {
	AgentId,
	BudgetId,
	SessionId,
	WorkspaceId,
	defaultBudgetSoftLimit,
} from "@checkfu/sdk/Schemas"
import type {
	Budget as BudgetResource,
	BudgetEffect,
	UsageEntry,
	UsageStorage,
} from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantWorkspaceBudgetRecord } from "../Tenant/TenantStore.ts"
import { UsageStore, budgetPeriodKey } from "../Usage/UsageStore.ts"
import type { UsageListResult, UsageStorageCount } from "../Usage/UsageStore.ts"
import { CheckfuApi } from "./Api.ts"
import { callerMay } from "./ApiKeyAuth.ts"
import {
	handled,
	randomId,
	reject,
	rejectArchived,
	reusedKey,
	sha256Json,
	timeRange,
} from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const budgetResource = (
	state: Omit<TenantWorkspaceBudgetRecord, "period_order">,
	nowMs: number,
): BudgetResource => {
	const currentPeriod = budgetPeriodKey(state.window_kind, nowMs)
	const spent =
		state.window_kind === "lifetime" || state.period_key === currentPeriod ? state.spent_units : 0
	return {
		id: BudgetId.make(state.id),
		type: "budget",
		workspace_id: WorkspaceId.make(state.workspace_id),
		name: state.name,
		scope_kind: state.scope_kind,
		scope_resource_id: state.scope_resource_id === "" ? null : state.scope_resource_id,
		metric: state.metric,
		window_kind: state.window_kind,
		soft_limit: state.soft_limit,
		hard_limit: state.hard_limit,
		action: state.action,
		status: state.status,
		period_key: currentPeriod,
		spent_units: spent,
		soft_threshold_reached: spent >= state.soft_limit,
		hard_threshold_reached: spent >= state.hard_limit,
		blocked_by_unpriced_request:
			state.status === "active" &&
			state.action === "block" &&
			state.unpriced_period_key === currentPeriod,
		created_at: DateTime.makeUnsafe(state.created_at),
		updated_at: DateTime.makeUnsafe(state.updated_at),
		archived_at: state.status === "archived" ? DateTime.makeUnsafe(state.archived_at) : null,
	}
}

const isSessionId = Schema.is(SessionId)

const DAY_MS = 86_400_000
const EFFECT_DAYS = 7
const EFFECT_LIST_LIMIT = 100

const blocks = (budget: BudgetResource): boolean =>
	budget.status === "active" &&
	budget.action === "block" &&
	(budget.hard_threshold_reached || budget.blocked_by_unpriced_request)

const reachesLimitAt = (budget: BudgetResource, daily: number, nowMs: number) => {
	const left = budget.hard_limit - budget.spent_units
	if (budget.status !== "active" || left <= 0 || daily <= 0) {
		return null
	}
	const at = DateTime.make(Math.ceil(nowMs + (left / daily) * DAY_MS))
	return Option.isSome(at) &&
		budgetPeriodKey(budget.window_kind, DateTime.toEpochMillis(at.value)) === budget.period_key
		? DateTime.toUtc(at.value)
		: null
}

const rejectBudgetMutation = (id: BudgetId, error: "not_found" | "archived" | "already_exists") => {
	switch (error) {
		case "not_found":
			return reject(404, `Budget ${id} not found.`, { resource_id: id })
		case "archived":
			return rejectArchived(`Budget ${id} is archived and cannot be modified.`, id)
		case "already_exists":
			return reject(409, `Budget ${id} already exists.`)
	}
}

export const BudgetsLive = HttpApiBuilder.group(CheckfuApi, "budgets", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const runner = yield* SessionRunner
		const random = yield* SecureRandom.SecureRandom
		const digest = yield* Digest.Digest
		const usage = yield* UsageStore

		const runningUnder = (budget: BudgetResource, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const { scope_kind: scope, scope_resource_id: target } = budget
				if (scope === "session") {
					const session =
						target !== null && isSessionId(target)
							? yield* runner.getSession(target, workspaceId)
							: null
					return {
						running_sessions: session?.status === "running" ? [session.id] : [],
						running_automation_runs: [],
					}
				}
				const tenant = tenants.forTenant(workspaceId)
				const page = {
					workspace_id: workspaceId,
					include_archived: false,
					agent_id: target,
					order: "desc",
				} as const
				const sessions = yield* tenant.pageListingRows(
					{ ...page, kind: "session", statuses: ["running"] },
					undefined,
					EFFECT_LIST_LIMIT,
				)
				const runs =
					scope === "workspace"
						? yield* tenant.pageListingRows(
								{ ...page, kind: "deployment_run", run_statuses: ["running"] },
								undefined,
								EFFECT_LIST_LIMIT,
							)
						: []
				return {
					running_sessions: sessions.map(({ id }) => SessionId.make(id)),
					running_automation_runs: runs.map(({ id }) => id),
				}
			})

		const dailyAverage = (budget: BudgetResource, workspaceId: WorkspaceId, nowMs: number) =>
			Effect.gen(function* () {
				const { metric } = budget
				if (metric === "storage_bytes") {
					return null
				}
				const target = budget.scope_resource_id
				const scope = {
					workspace_id: workspaceId,
					...(budget.scope_kind === "agent" && target !== null
						? { agent_id: AgentId.make(target) }
						: {}),
					...(budget.scope_kind === "session" && target !== null
						? { session_id: SessionId.make(target) }
						: {}),
				}
				const unitsOf = (
					used: UsageListResult["totals"] & Pick<UsageListResult, "machine_ms" | "agent_ms">,
				) =>
					({
						total_spend_micro_usd: used.cost_micro_usd,
						total_tokens: used.total_tokens,
						machine_ms: used.machine_ms,
						agent_ms: used.agent_ms,
					})[metric]
				const from = nowMs - EFFECT_DAYS * DAY_MS
				const recent = yield* usage.series({ ...scope, from_ms: from }, "day")
				const units = unitsOf({ ...recent.totals, ...recent })
				const firstDay = recent.buckets.find((bucket) => unitsOf(bucket) > 0)?.bucket_start_ms
				const days =
					firstDay === undefined ? EFFECT_DAYS : Math.floor((nowMs - firstDay) / DAY_MS) + 1
				if (days >= EFFECT_DAYS) {
					return Math.round(units / EFFECT_DAYS)
				}
				const before = yield* usage.list({ ...scope, to_ms: from - 1 }, { limit: 1 })
				const usedBefore = unitsOf({ ...before.totals, ...before }) > 0
				return Math.round(units / (usedBefore ? EFFECT_DAYS : days))
			})

		const effectOf = (budget: BudgetResource, workspaceId: WorkspaceId, nowMs: number) =>
			Effect.gen(function* () {
				const daily = (yield* callerMay("usage:read"))
					? yield* dailyAverage(budget, workspaceId, nowMs)
					: undefined
				const { running_sessions, running_automation_runs } = blocks(budget)
					? yield* runningUnder(budget, workspaceId)
					: { running_sessions: [], running_automation_runs: [] }
				return {
					...(daily === undefined
						? {}
						: {
								daily_average_units: daily,
								reaches_limit_at: daily === null ? null : reachesLimitAt(budget, daily, nowMs),
							}),
					blocks_now: blocks(budget),
					running_session_count: running_sessions.length,
					running_automation_run_count: running_automation_runs.length,
					...((yield* callerMay("sessions:read")) ? { running_sessions } : {}),
					...((yield* callerMay("automations:read")) ? { running_automation_runs } : {}),
				} satisfies BudgetEffect
			})

		const requireTarget = (kind: "agent" | "session", id: string, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const target =
					kind === "agent"
						? yield* tenants.forTenant(workspaceId).getAgentV2(id)
						: isSessionId(id)
							? yield* runner.getSession(id, workspaceId)
							: null
				if (target === null || target.workspace_id !== workspaceId) {
					return yield* reject(404, `${kind === "agent" ? "Agent" : "Session"} ${id} not found.`, {
						resource_id: id,
					})
				}
			})

		const requireOwned = (id: BudgetId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const state = yield* tenants.forTenant(workspaceId).getWorkspaceBudget(id)
				if (state === null || state.workspace_id !== workspaceId) {
					return yield* reject(404, `Budget ${id} not found.`, { resource_id: id })
				}
				return state
			})

		const retrieve = (id: BudgetId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const state = yield* requireOwned(id, workspaceId)
				return budgetResource(state, yield* Clock.currentTimeMillis)
			})

		return handlers
			.handle("create", ({ headers, payload }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const name = payload.name.trim()
						const scopeKind = payload.scope_kind ?? "workspace"
						const scopeResourceId = payload.scope_resource_id ?? ""
						if (scopeKind === "workspace" && scopeResourceId !== "") {
							return yield* reject(
								400,
								"scope_resource_id must be omitted when scope_kind is workspace.",
							)
						}
						if (scopeKind !== "workspace" && scopeResourceId === "") {
							return yield* reject(
								400,
								`scope_resource_id is required when scope_kind is ${scopeKind}.`,
							)
						}
						if (payload.metric === "storage_bytes" && scopeKind !== "workspace") {
							return yield* reject(
								400,
								"A storage_bytes budget counts the whole workspace: scope_kind must be workspace.",
							)
						}
						if (payload.metric === "storage_bytes" && payload.action === "block") {
							return yield* reject(
								400,
								"A storage_bytes budget only alerts: action must be alert. Stored bytes are counted once a day, so a limit cannot refuse a write when it is reached.",
							)
						}
						const hardLimit = payload.hard_limit
						const softLimit = payload.soft_limit ?? defaultBudgetSoftLimit(hardLimit)
						if (softLimit > hardLimit) {
							return yield* reject(400, "soft_limit must be less than or equal to hard_limit.")
						}
						if (scopeKind !== "workspace") {
							yield* requireTarget(scopeKind, scopeResourceId, workspaceId)
						}
						const windowKind = payload.window_kind ?? "monthly"
						const nowMs = yield* Clock.currentTimeMillis
						const definition = {
							name,
							scope_kind: scopeKind,
							scope_resource_id: scopeResourceId,
							metric: payload.metric ?? "total_spend_micro_usd",
							window_kind: windowKind,
							soft_limit: softLimit,
							hard_limit: hardLimit,
							action: payload.action ?? "alert",
						} as const
						const period_key = budgetPeriodKey(windowKind, nowMs)
						if (payload.dry_run === true) {
							const storage =
								definition.metric === "storage_bytes"
									? (yield* usage.list({ workspace_id: workspaceId }, { limit: 1 })).storage
									: null
							const proposed = budgetResource(
								{
									...definition,
									id: yield* randomId(random, "bdg"),
									workspace_id: workspaceId,
									status: "active",
									period_key,
									spent_units: usageStorage(storage)?.bytes ?? 0,
									unpriced_period_key: "",
									created_at: nowMs,
									updated_at: nowMs,
									archived_at: 0,
								},
								nowMs,
							)
							return { ...proposed, effect: yield* effectOf(proposed, workspaceId, nowMs) }
						}
						const key = headers["idempotency-key"]
						const claim =
							key === undefined
								? undefined
								: {
										idempotency_key_hash: yield* sha256Json(digest, [
											"budget-create-key",
											workspaceId,
											key,
										]),
										fingerprint: yield* sha256Json(digest, definition),
									}
						const id = BudgetId.make(
							claim === undefined
								? yield* randomId(random, "bdg")
								: `bdg_${claim.idempotency_key_hash.slice(0, 24)}`,
						)
						const result = yield* tenants.forTenant(workspaceId).createWorkspaceBudget({
							id,
							workspace_id: workspaceId,
							...definition,
							period_key,
							...claim,
						})
						if (!result.ok) {
							return yield* result.error === "idempotency_reused"
								? reusedKey
								: rejectBudgetMutation(id, result.error)
						}
						// A tenant object still on the release before this one does not say; it always creates.
						const created: boolean | undefined = result.created
						if (created !== false) {
							yield* appendWorkspaceAudit({
								workspace_id: workspaceId,
								action: "budget.created",
								resource_id: id,
								detail: { name, scope_kind: scopeKind, hard_limit: hardLimit },
							})
						}
						return budgetResource(result.budget, nowMs)
					}),
				),
			)
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const nowMs = yield* Clock.currentTimeMillis
						const page = yield* tenants.forTenant(workspaceId).listWorkspaceBudgets({
							workspace_id: workspaceId,
							order: query.order ?? "desc",
							include_archived: query.include_archived ?? false,
							limit: query.limit ?? 50,
							...(query.page === undefined ? {} : { cursor: query.page }),
						})
						return {
							data: page.data.map((row) => budgetResource(row, nowMs)),
							next_page: page.next_cursor,
						}
					}),
				),
			)
			.handle("get", ({ params }) =>
				handled(
					Effect.flatMap(CurrentWorkspace, (workspaceId) =>
						retrieve(params.budget_id, workspaceId),
					),
				),
			)
			.handle("update", ({ params, payload }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const current = yield* requireOwned(params.budget_id, workspaceId)
						const name = payload.name === undefined ? current.name : payload.name.trim()
						if (current.metric === "storage_bytes" && payload.action === "block") {
							return yield* reject(
								400,
								"A storage_bytes budget only alerts: action must be alert. Stored bytes are counted once a day, so a limit cannot refuse a write when it is reached.",
							)
						}
						const hardLimit = payload.hard_limit ?? current.hard_limit
						const softLimit =
							payload.soft_limit ??
							(current.soft_limit === defaultBudgetSoftLimit(current.hard_limit)
								? defaultBudgetSoftLimit(hardLimit)
								: Math.min(current.soft_limit, hardLimit))
						if (softLimit > hardLimit) {
							return yield* reject(400, "soft_limit must be less than or equal to hard_limit.")
						}
						const change = {
							name,
							soft_limit: softLimit,
							hard_limit: hardLimit,
							action: payload.action ?? current.action,
						}
						const nowMs = yield* Clock.currentTimeMillis
						if (payload.dry_run === true && current.status !== "archived") {
							const changed = budgetResource(
								{
									...current,
									...change,
									...(hardLimit > current.hard_limit ? { unpriced_period_key: "" } : {}),
								},
								nowMs,
							)
							return { ...changed, effect: yield* effectOf(changed, workspaceId, nowMs) }
						}
						const updated = yield* tenants.forTenant(workspaceId).updateWorkspaceBudget({
							confirmed: payload.confirm === true && payload.reason !== undefined,
							id: params.budget_id,
							workspace_id: workspaceId,
							expected: {
								name: current.name,
								action: current.action,
								hard_limit: current.hard_limit,
								soft_limit: current.soft_limit,
							},
							...change,
						})
						if (!updated.ok) {
							if (updated.error === "confirmation_required") {
								const proposed = budgetResource(updated.proposed, nowMs)
								return yield* reject(
									409,
									"This change would start blocking model requests immediately. Review the effect and send confirm: true with a reason to continue.",
									{
										resource_id: params.budget_id,
										budget_effect: yield* effectOf(proposed, workspaceId, nowMs),
									},
								)
							}
							if (updated.error === "changed") {
								return yield* reject(
									409,
									"The budget changed. Read it again before retrying this edit.",
									{ resource_id: params.budget_id },
								)
							}
							return yield* rejectBudgetMutation(params.budget_id, updated.error)
						}
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "budget.updated",
							resource_id: params.budget_id,
							detail: {
								name,
								soft_limit: softLimit,
								hard_limit: hardLimit,
								...(payload.reason === undefined ? {} : { reason: payload.reason }),
							},
						})
						return budgetResource(updated.budget, nowMs)
					}),
				),
			)
			.handle("pause", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const result = yield* tenants
							.forTenant(workspaceId)
							.pauseWorkspaceBudget(params.budget_id, workspaceId)
						if (!result.ok) {
							return yield* rejectBudgetMutation(params.budget_id, result.error)
						}
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "budget.paused",
							resource_id: params.budget_id,
						})
						return budgetResource(result.budget, yield* Clock.currentTimeMillis)
					}),
				),
			)
			.handle("resume", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const result = yield* tenants
							.forTenant(workspaceId)
							.resumeWorkspaceBudget(params.budget_id, workspaceId)
						if (!result.ok) {
							return yield* rejectBudgetMutation(params.budget_id, result.error)
						}
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "budget.resumed",
							resource_id: params.budget_id,
						})
						return budgetResource(result.budget, yield* Clock.currentTimeMillis)
					}),
				),
			)
			.handle("archive", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const result = yield* tenants
							.forTenant(workspaceId)
							.archiveWorkspaceBudget(params.budget_id, workspaceId)
						if (!result.ok) {
							return yield* rejectBudgetMutation(params.budget_id, result.error)
						}
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "budget.archived",
							resource_id: params.budget_id,
						})
						return budgetResource(result.budget, yield* Clock.currentTimeMillis)
					}),
				),
			)
	}),
)

const usageStorage = (count: UsageStorageCount | null): UsageStorage | null =>
	count === null
		? null
		: {
				counted_on: DateTime.makeUnsafe(count.day_start_ms),
				bytes: count.files_bytes + count.artifacts_bytes + count.memories_bytes,
				files_bytes: count.files_bytes,
				artifacts_bytes: count.artifacts_bytes,
				memories_bytes: count.memories_bytes,
			}

const usagePage = (page: string) => {
	const split = page.indexOf(":")
	const timestamp = page.slice(0, split)
	const occurred_at_ms = Number(timestamp)
	const id = page.slice(split + 1)
	if (
		split <= 0 ||
		!Number.isSafeInteger(occurred_at_ms) ||
		String(occurred_at_ms) !== timestamp ||
		id.trim().length === 0
	) {
		return reject(400, "Invalid usage page. Use next_page from the previous response.")
	}
	return Effect.succeed({ occurred_at_ms, id })
}

export const UsageLive = HttpApiBuilder.group(CheckfuApi, "usage", (handlers) =>
	Effect.gen(function* () {
		const usageStore = yield* UsageStore
		return handlers
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						if (query.actor !== undefined && query.group_by === "model") {
							return yield* reject(
								400,
								"group_by=model cannot be used with actor: daily totals are not kept per person and model.",
							)
						}
						const result = yield* usageStore.list(
							{
								workspace_id: workspaceId,
								...(yield* timeRange(query)),
								...(query.actor === undefined ? {} : { actor: query.actor }),
								...(query.agent_id === undefined ? {} : { agent_id: query.agent_id }),
								...(query.session_id === undefined ? {} : { session_id: query.session_id }),
								...(query.automation_id === undefined
									? {}
									: { automation_id: query.automation_id }),
							},
							{
								...(query.limit === undefined ? {} : { limit: query.limit }),
								...(query.page === undefined ? {} : { page: yield* usagePage(query.page) }),
								...(query.group_by === undefined ? {} : { group_by: query.group_by }),
							},
						)
						const data: ReadonlyArray<UsageEntry> = result.entries.map((row) => ({
							id: row.id,
							type: "usage_entry",
							workspace_id: row.workspace_id,
							session_id: row.session_id,
							agent_id: row.agent_id,
							automation_id: row.automation_id,
							automation_run_id: row.automation_run_id,
							model: row.model,
							input_tokens: row.input_tokens,
							output_tokens: row.output_tokens,
							total_tokens: row.total_tokens,
							cost_micro_usd: row.cost_micro_usd,
							unpriced: row.unpriced === true,
							occurred_at: DateTime.makeUnsafe(row.occurred_at_ms),
						}))
						return {
							workspace_id: workspaceId,
							totals: result.totals,
							machine: { duration_ms: result.machine_ms },
							agent: { duration_ms: result.agent_ms },
							storage: usageStorage(result.storage),
							...(result.groups === undefined
								? {}
								: {
										groups: result.groups.map((group) => ({
											...group,
											key: group.key === "" ? null : group.key,
										})),
									}),
							...(result.groups_truncated === undefined ? {} : { groups_truncated: true as const }),
							data,
							next_page: result.next_page,
						}
					}),
				),
			)
			.handle("series", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const granularity = query.granularity ?? "day"
						const result = yield* usageStore.series(
							{
								workspace_id: workspaceId,
								...(yield* timeRange(query)),
								...(query.agent_id === undefined ? {} : { agent_id: query.agent_id }),
								...(query.session_id === undefined ? {} : { session_id: query.session_id }),
								...(query.automation_id === undefined
									? {}
									: { automation_id: query.automation_id }),
							},
							granularity,
						)
						return {
							workspace_id: workspaceId,
							granularity,
							totals: result.totals,
							machine: { duration_ms: result.machine_ms },
							agent: { duration_ms: result.agent_ms },
							buckets: result.buckets.map((bucket) => ({
								bucket_start: DateTime.makeUnsafe(bucket.bucket_start_ms),
								requests: bucket.requests,
								unpriced_requests: bucket.unpriced_requests,
								input_tokens: bucket.input_tokens,
								output_tokens: bucket.output_tokens,
								total_tokens: bucket.total_tokens,
								cost_micro_usd: bucket.cost_micro_usd,
								machine: { duration_ms: bucket.machine_ms },
								agent: { duration_ms: bucket.agent_ms },
								storage: usageStorage(bucket.storage),
							})),
						}
					}),
				),
			)
	}),
)
