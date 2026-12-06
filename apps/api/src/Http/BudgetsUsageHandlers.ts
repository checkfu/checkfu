import { BudgetId as DomainBudgetId } from "@checkfu/domain/Budgets/Budget.id"
import {
	ArchiveBudget,
	CreateBudget,
	PauseBudget,
	ResumeBudget,
	UpdateBudget,
	WorkspaceBudget,
} from "@checkfu/domain/Budgets/WorkspaceBudget.aggregate"
import type { WorkspaceBudgetState } from "@checkfu/domain/Budgets/WorkspaceBudget.aggregate"
import { BudgetId, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { Budget as BudgetResource, UsageEntry } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { UsageStore, budgetPeriodKey } from "../Usage/UsageStore.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { BudgetListingQuery, hydrateListingPage } from "./Listing.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const budgetResource = (
	id: BudgetId,
	state: WorkspaceBudgetState,
	nowMs: number,
): BudgetResource => {
	const currentPeriod = budgetPeriodKey(state.window_kind, nowMs)
	const spent =
		state.window_kind === "lifetime" || state.period_key === currentPeriod ? state.spent_units : 0
	return {
		id,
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
		status: state.status === "paused" || state.status === "archived" ? state.status : "active",
		period_key: currentPeriod,
		spent_units: spent,
		soft_threshold_reached: spent >= state.soft_limit,
		hard_threshold_reached: spent >= state.hard_limit,
		created_at: DateTime.makeUnsafe(state.created_at),
		updated_at: DateTime.makeUnsafe(state.updated_at),
		archived_at: state.status === "archived" ? DateTime.makeUnsafe(state.archived_at) : null,
	}
}

export const BudgetsLive = HttpApiBuilder.group(CheckfuApi, "budgets", (handlers) =>
	Effect.gen(function* () {
		const budgets = yield* WorkspaceBudget
		const listing = yield* BudgetListingQuery
		const random = yield* SecureRandom.SecureRandom

		const waitForListing = (receipt: Parameters<typeof listing.waitFor>[0], id: BudgetId) =>
			listing.waitFor(receipt).pipe(
				Effect.catchTag("BudgetListingTimeout", () => Effect.void),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logError("Budget listing wait failed after mutation committed", {
								budget_id: id,
								cause: Cause.pretty(cause),
							}),
				),
			)

		const requireOwned = (id: BudgetId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const state = yield* budgets.get(DomainBudgetId.make(id))
				if (state.status === "" || state.workspace_id !== workspaceId) {
					return yield* reject(404, `Budget ${id} not found.`)
				}
				return state
			})

		const retrieve = (id: BudgetId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const state = yield* requireOwned(id, workspaceId)
				return budgetResource(id, state, yield* Clock.currentTimeMillis)
			})

		return handlers
			.handle("create", ({ payload }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const name = payload.name.trim()
						if (name.length === 0) {
							return yield* reject(400, "Budget name must not be blank.")
						}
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
						const hardLimit = payload.hard_limit
						const softLimit =
							payload.soft_limit === undefined ? Math.floor(hardLimit * 0.8) : payload.soft_limit
						if (softLimit > hardLimit) {
							return yield* reject(400, "soft_limit must be less than or equal to hard_limit.")
						}
						const windowKind = payload.window_kind ?? "monthly"
						const nowMs = yield* Clock.currentTimeMillis
						const id = BudgetId.make(yield* randomId(random, "bdg"))
						const receipt = yield* budgets.send(
							new CreateBudget({
								budget_id: DomainBudgetId.make(id),
								workspace_id: workspaceId,
								name,
								scope_kind: scopeKind,
								scope_resource_id: scopeResourceId,
								metric: payload.metric ?? "total_spend_micro_usd",
								window_kind: windowKind,
								soft_limit: softLimit,
								hard_limit: hardLimit,
								action: payload.action ?? "alert",
								period_key: budgetPeriodKey(windowKind, nowMs),
							}),
						)
						yield* waitForListing(receipt, id)
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "budget.created",
							resource_id: id,
							detail: { name, scope_kind: scopeKind, hard_limit: hardLimit },
						})
						return yield* retrieve(id, workspaceId)
					}),
				),
			)
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const includeArchived = query.include_archived ?? false
						const page = yield* listing
							.page(
								{
									workspace_id: workspaceId,
									order: query.order ?? "desc",
									include_archived: includeArchived,
								},
								{
									take: query.limit ?? 50,
									...(query.page === undefined ? {} : { after: query.page }),
								},
							)
							.pipe(
								Effect.catchTag("BudgetListingTimeout", () =>
									reject(503, "Budget listing is catching up; retry shortly."),
								),
							)
						return yield* hydrateListingPage(page, { include_archived: includeArchived }, (id) =>
							retrieve(BudgetId.make(id), workspaceId),
						)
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
						if (name.length === 0) {
							return yield* reject(400, "Budget name must not be blank.")
						}
						const hardLimit = payload.hard_limit ?? current.hard_limit
						const softLimit = payload.soft_limit ?? Math.min(current.soft_limit, hardLimit)
						if (softLimit > hardLimit) {
							return yield* reject(400, "soft_limit must be less than or equal to hard_limit.")
						}
						const receipt = yield* budgets.send(
							new UpdateBudget({
								budget_id: DomainBudgetId.make(params.budget_id),
								workspace_id: workspaceId,
								name,
								soft_limit: softLimit,
								hard_limit: hardLimit,
								action: payload.action ?? current.action,
							}),
						)
						yield* waitForListing(receipt, params.budget_id)
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "budget.updated",
							resource_id: params.budget_id,
							detail: { name, soft_limit: softLimit, hard_limit: hardLimit },
						})
						return yield* retrieve(params.budget_id, workspaceId)
					}),
				),
			)
			.handle("pause", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						yield* requireOwned(params.budget_id, workspaceId)
						yield* budgets.send(
							new PauseBudget({
								budget_id: DomainBudgetId.make(params.budget_id),
								workspace_id: workspaceId,
							}),
						)
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "budget.paused",
							resource_id: params.budget_id,
						})
						return yield* retrieve(params.budget_id, workspaceId)
					}),
				),
			)
			.handle("resume", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						yield* requireOwned(params.budget_id, workspaceId)
						yield* budgets.send(
							new ResumeBudget({
								budget_id: DomainBudgetId.make(params.budget_id),
								workspace_id: workspaceId,
							}),
						)
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "budget.resumed",
							resource_id: params.budget_id,
						})
						return yield* retrieve(params.budget_id, workspaceId)
					}),
				),
			)
			.handle("archive", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						yield* requireOwned(params.budget_id, workspaceId)
						const receipt = yield* budgets.send(
							new ArchiveBudget({
								budget_id: DomainBudgetId.make(params.budget_id),
								workspace_id: workspaceId,
							}),
						)
						yield* waitForListing(receipt, params.budget_id)
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "budget.archived",
							resource_id: params.budget_id,
						})
						return yield* retrieve(params.budget_id, workspaceId)
					}),
				),
			)
	}),
)

export const UsageLive = HttpApiBuilder.group(CheckfuApi, "usage", (handlers) =>
	Effect.gen(function* () {
		const usageStore = yield* UsageStore
		return handlers
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const result = yield* usageStore.list(
							{
								workspace_id: workspaceId,
								...(query.from === undefined
									? {}
									: { from_ms: DateTime.toEpochMillis(query.from) }),
								...(query.to === undefined ? {} : { to_ms: DateTime.toEpochMillis(query.to) }),
								...(query.agent_id === undefined ? {} : { agent_id: query.agent_id }),
								...(query.session_id === undefined ? {} : { session_id: query.session_id }),
							},
							{
								...(query.limit === undefined ? {} : { limit: query.limit }),
								...(query.page === undefined ? {} : { page: query.page }),
							},
						)
						const data: ReadonlyArray<UsageEntry> = result.entries.map((row) => ({
							id: row.id,
							type: "usage_entry",
							workspace_id: row.workspace_id,
							session_id: row.session_id,
							agent_id: row.agent_id,
							model: row.model,
							input_tokens: row.input_tokens,
							output_tokens: row.output_tokens,
							total_tokens: row.total_tokens,
							cost_micro_usd: row.cost_micro_usd,
							occurred_at: DateTime.makeUnsafe(row.occurred_at_ms),
						}))
						return {
							workspace_id: workspaceId,
							totals: result.totals,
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
								...(query.from === undefined
									? {}
									: { from_ms: DateTime.toEpochMillis(query.from) }),
								...(query.to === undefined ? {} : { to_ms: DateTime.toEpochMillis(query.to) }),
								...(query.agent_id === undefined ? {} : { agent_id: query.agent_id }),
								...(query.session_id === undefined ? {} : { session_id: query.session_id }),
							},
							granularity,
						)
						return {
							workspace_id: workspaceId,
							granularity,
							totals: result.totals,
							buckets: result.buckets.map((bucket) => ({
								bucket_start: DateTime.makeUnsafe(bucket.bucket_start_ms),
								requests: bucket.requests,
								input_tokens: bucket.input_tokens,
								output_tokens: bucket.output_tokens,
								total_tokens: bucket.total_tokens,
								cost_micro_usd: bucket.cost_micro_usd,
							})),
						}
					}),
				),
			)
	}),
)
