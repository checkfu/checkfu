import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { NonNegativeInt, PositiveInt } from "@checkfu/sdk/Schemas"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { BudgetId } from "./Budget.id.ts"

export const BudgetScopeKind = Schema.Literals(["workspace", "agent", "session"])
export type BudgetScopeKind = typeof BudgetScopeKind.Type

export const BudgetMetric = Schema.Literals(["total_spend_micro_usd", "total_tokens"])
export type BudgetMetric = typeof BudgetMetric.Type

export const BudgetWindowKind = Schema.Literals(["daily", "monthly", "lifetime"])
export type BudgetWindowKind = typeof BudgetWindowKind.Type

export const BudgetAction = Schema.Literals(["alert", "block"])
export type BudgetAction = typeof BudgetAction.Type

export const BudgetStatus = Schema.Literals(["", "active", "paused", "archived"])
export type BudgetStatus = typeof BudgetStatus.Type

export const BudgetName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))
export const BudgetPeriodKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32))
export const BudgetScopeResourceId = Schema.String.check(Schema.isMaxLength(128))

// Budget writers use ASCII UTC calendar keys. Older snapshots may contain other strings.
const calendarPeriodOrder = (key: string): number | undefined => {
	const text = key.length === 7 ? key + "-00" : key
	if (text.length !== 10) {
		return undefined
	}
	let order = 0
	for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
		const code = text.charCodeAt(index)
		if (index === 4 || index === 7) {
			if (code !== 45) {
				return undefined
			}
			continue
		}
		if (code < 48 || code > 57) {
			return undefined
		}
		order = order * 10 + code - 48
	}
	return order
}

export class BudgetAlreadyExists extends Domain.Rejection(
	"BudgetAlreadyExists",
	{ budget_id: BudgetId },
	{ httpApiStatus: 409, description: "A budget with this id already exists." },
) {}

export class BudgetNotFound extends Domain.Rejection(
	"BudgetNotFound",
	{ budget_id: BudgetId },
	{ httpApiStatus: 404, description: "Budget not found." },
) {}

export class BudgetArchived extends Domain.Rejection(
	"BudgetArchived",
	{ budget_id: BudgetId },
	{ httpApiStatus: 409, description: "Budget is archived and cannot be modified." },
) {}

export class InvalidBudgetConfiguration extends Domain.Rejection(
	"InvalidBudgetConfiguration",
	{ reason: Schema.String },
	{ httpApiStatus: 400, description: "Invalid budget configuration." },
) {}

export class BudgetCreated extends Domain.Event("budget.created", {
	workspace_id: StoredWorkspaceId,
	name: BudgetName,
	scope_kind: BudgetScopeKind,
	scope_resource_id: BudgetScopeResourceId,
	metric: BudgetMetric,
	window_kind: BudgetWindowKind,
	soft_limit: NonNegativeInt,
	hard_limit: PositiveInt,
	action: BudgetAction,
	period_key: BudgetPeriodKey,
}) {}

export class BudgetUpdated extends Domain.Event("budget.updated", {
	name: BudgetName,
	soft_limit: NonNegativeInt,
	hard_limit: PositiveInt,
	action: BudgetAction,
}) {}

export class BudgetPaused extends Domain.Event("budget.paused", {}) {}
export class BudgetResumed extends Domain.Event("budget.resumed", {}) {}
export class BudgetArchivedEvent extends Domain.Event("budget.archived", {}) {}

export class BudgetSpendRecorded extends Domain.Event("budget.spend_recorded", {
	period_key: BudgetPeriodKey,
	delta_units: PositiveInt,
	reset_period: Schema.Boolean,
}) {}

export class CreateBudget extends Domain.Command("CreateBudget", {
	input: {
		budget_id: BudgetId,
		workspace_id: StoredWorkspaceId,
		name: BudgetName,
		scope_kind: BudgetScopeKind,
		scope_resource_id: BudgetScopeResourceId,
		metric: BudgetMetric,
		window_kind: BudgetWindowKind,
		soft_limit: NonNegativeInt,
		hard_limit: PositiveInt,
		action: BudgetAction,
		period_key: BudgetPeriodKey,
	},
	events: [BudgetCreated],
	rejects: [BudgetAlreadyExists, InvalidBudgetConfiguration],
}) {}

export class UpdateBudget extends Domain.Command("UpdateBudget", {
	input: {
		budget_id: BudgetId,
		workspace_id: StoredWorkspaceId,
		name: BudgetName,
		soft_limit: NonNegativeInt,
		hard_limit: PositiveInt,
		action: BudgetAction,
	},
	events: [BudgetUpdated],
	rejects: [BudgetNotFound, BudgetArchived, InvalidBudgetConfiguration],
}) {}

export class PauseBudget extends Domain.Command("PauseBudget", {
	input: {
		budget_id: BudgetId,
		workspace_id: StoredWorkspaceId,
	},
	events: [BudgetPaused],
	rejects: [BudgetNotFound, BudgetArchived],
}) {}

export class ResumeBudget extends Domain.Command("ResumeBudget", {
	input: {
		budget_id: BudgetId,
		workspace_id: StoredWorkspaceId,
	},
	events: [BudgetResumed],
	rejects: [BudgetNotFound, BudgetArchived],
}) {}

export class ArchiveBudget extends Domain.Command("ArchiveBudget", {
	input: {
		budget_id: BudgetId,
		workspace_id: StoredWorkspaceId,
	},
	events: [BudgetArchivedEvent],
	rejects: [BudgetNotFound],
}) {}

export class RecordBudgetSpend extends Domain.Command("RecordBudgetSpend", {
	input: {
		budget_id: BudgetId,
		workspace_id: StoredWorkspaceId,
		period_key: BudgetPeriodKey,
		delta_units: PositiveInt,
	},
	events: [BudgetSpendRecorded],
	rejects: [BudgetNotFound, BudgetArchived],
}) {}

export const WorkspaceBudgetState = Schema.Struct({
	status: BudgetStatus,
	workspace_id: Schema.String,
	name: Schema.String,
	scope_kind: BudgetScopeKind,
	scope_resource_id: Schema.String,
	metric: BudgetMetric,
	window_kind: BudgetWindowKind,
	soft_limit: NonNegativeInt,
	hard_limit: NonNegativeInt,
	action: BudgetAction,
	period_key: Schema.String,
	spent_units: NonNegativeInt,
	created_at: NonNegativeInt,
	updated_at: NonNegativeInt,
	archived_at: NonNegativeInt,
})
export type WorkspaceBudgetState = typeof WorkspaceBudgetState.Type

export const WorkspaceBudgetSnapshot = versionedSnapshot({
	current: 1,
	schema: WorkspaceBudgetState,
})

const validLimits = (softLimit: number, hardLimit: number): boolean =>
	[hardLimit >= 1, softLimit >= 0, softLimit <= hardLimit].every((ok) => ok)

const validScope = (scopeKind: BudgetScopeKind, resourceId: string): boolean =>
	[
		[scopeKind === "workspace", resourceId === ""].every((ok) => ok),
		[scopeKind !== "workspace", resourceId !== ""].every((ok) => ok),
	].some((ok) => ok)

export class WorkspaceBudget extends Domain.Aggregate("WorkspaceBudget", {
	id: BudgetId,
	state: WorkspaceBudgetSnapshot,
	initial: {
		status: "",
		workspace_id: "",
		name: "",
		scope_kind: "workspace",
		scope_resource_id: "",
		metric: "total_spend_micro_usd",
		window_kind: "monthly",
		soft_limit: 0,
		hard_limit: 0,
		action: "alert",
		period_key: "",
		spent_units: 0,
		created_at: 0,
		updated_at: 0,
		archived_at: 0,
	},
	commands: [
		CreateBudget,
		UpdateBudget,
		PauseBudget,
		ResumeBudget,
		ArchiveBudget,
		RecordBudgetSpend,
	],
	events: [
		BudgetCreated,
		BudgetUpdated,
		BudgetPaused,
		BudgetResumed,
		BudgetArchivedEvent,
		BudgetSpendRecorded,
	],
	keyOf: (cmd) => cmd.budget_id,
	invariants: {
		StatusIsKnown: (s) =>
			[s.status === "", s.status === "active", s.status === "paused", s.status === "archived"].some(
				(ok) => ok,
			),
		UncreatedIsEmpty: (s) =>
			[
				s.status !== "",
				[
					s.workspace_id === "",
					s.name === "",
					s.hard_limit === 0,
					s.soft_limit === 0,
					s.spent_units === 0,
					s.period_key === "",
					s.archived_at === 0,
				].every((ok) => ok),
			].some((ok) => ok),
		CreatedHasValidLimitsAndScope: (s) =>
			[
				s.status === "",
				[
					s.workspace_id !== "",
					s.name !== "",
					s.period_key !== "",
					s.hard_limit >= 1,
					s.soft_limit >= 0,
					s.soft_limit <= s.hard_limit,
					validScope(s.scope_kind, s.scope_resource_id),
				].every((ok) => ok),
			].some((ok) => ok),
		SpentIsNonNegative: (s) => s.spent_units >= 0,
		LiveHasNoArchivedAt: (s) => [s.status === "archived", s.archived_at === 0].some((ok) => ok),
	},
	transitions: {
		WorkspaceImmutable: ({ before, after }) =>
			[before.status === "", after.workspace_id === before.workspace_id].some((ok) => ok),
		ArchivedStaysArchived: ({ before, after }) =>
			[before.status !== "archived", after.status === "archived"].some((ok) => ok),
		SamePeriodSpendNeverDecreases: ({ before, after }) =>
			[
				before.status === "",
				after.period_key !== before.period_key,
				after.spent_units >= before.spent_units,
			].some((ok) => ok),
	},
	decide: {
		CreateBudget: Effect.fn(function* (state, cmd) {
			if (state.status !== "") {
				return yield* new BudgetAlreadyExists({ budget_id: cmd.budget_id })
			}
			if (!validLimits(cmd.soft_limit, cmd.hard_limit)) {
				return yield* new InvalidBudgetConfiguration({
					reason: "soft_limit must be between 0 and hard_limit.",
				})
			}
			if (!validScope(cmd.scope_kind, cmd.scope_resource_id)) {
				return yield* new InvalidBudgetConfiguration({
					reason: "scope_resource_id must be empty for workspace budgets and non-empty otherwise.",
				})
			}
			return [
				new BudgetCreated({
					workspace_id: cmd.workspace_id,
					name: cmd.name,
					scope_kind: cmd.scope_kind,
					scope_resource_id: cmd.scope_resource_id,
					metric: cmd.metric,
					window_kind: cmd.window_kind,
					soft_limit: cmd.soft_limit,
					hard_limit: cmd.hard_limit,
					action: cmd.action,
					period_key: cmd.period_key,
				}),
			]
		}),
		UpdateBudget: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.workspace_id !== cmd.workspace_id) {
				return yield* new BudgetNotFound({ budget_id: cmd.budget_id })
			}
			if (state.status === "archived") {
				return yield* new BudgetArchived({ budget_id: cmd.budget_id })
			}
			if (!validLimits(cmd.soft_limit, cmd.hard_limit)) {
				return yield* new InvalidBudgetConfiguration({
					reason: "soft_limit must be between 0 and hard_limit.",
				})
			}
			return [
				new BudgetUpdated({
					name: cmd.name,
					soft_limit: cmd.soft_limit,
					hard_limit: cmd.hard_limit,
					action: cmd.action,
				}),
			]
		}),
		PauseBudget: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.workspace_id !== cmd.workspace_id) {
				return yield* new BudgetNotFound({ budget_id: cmd.budget_id })
			}
			if (state.status === "archived") {
				return yield* new BudgetArchived({ budget_id: cmd.budget_id })
			}
			if (state.status === "paused") {
				return []
			}
			return [new BudgetPaused({})]
		}),
		ResumeBudget: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.workspace_id !== cmd.workspace_id) {
				return yield* new BudgetNotFound({ budget_id: cmd.budget_id })
			}
			if (state.status === "archived") {
				return yield* new BudgetArchived({ budget_id: cmd.budget_id })
			}
			if (state.status === "active") {
				return []
			}
			return [new BudgetResumed({})]
		}),
		ArchiveBudget: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.workspace_id !== cmd.workspace_id) {
				return yield* new BudgetNotFound({ budget_id: cmd.budget_id })
			}
			if (state.status === "archived") {
				return []
			}
			return [new BudgetArchivedEvent({})]
		}),
		RecordBudgetSpend: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.workspace_id !== cmd.workspace_id) {
				return yield* new BudgetNotFound({ budget_id: cmd.budget_id })
			}
			if (state.status === "archived") {
				return yield* new BudgetArchived({ budget_id: cmd.budget_id })
			}
			if (state.window_kind !== "lifetime") {
				const settledPeriod = calendarPeriodOrder(cmd.period_key)
				const currentPeriod = calendarPeriodOrder(state.period_key)
				if (
					settledPeriod !== undefined &&
					currentPeriod !== undefined &&
					settledPeriod < currentPeriod
				) {
					return []
				}
			}
			const resetPeriod = state.window_kind !== "lifetime" && cmd.period_key !== state.period_key
			return [
				new BudgetSpendRecorded({
					period_key: resetPeriod ? cmd.period_key : state.period_key,
					delta_units: cmd.delta_units,
					reset_period: resetPeriod,
				}),
			]
		}),
	},
	evolve: {
		"budget.created": (_state, event, envelope) => {
			const at = DateTime.toEpochMillis(envelope.at)
			return {
				status: "active" as const,
				workspace_id: event.workspace_id,
				name: event.name,
				scope_kind: event.scope_kind,
				scope_resource_id: event.scope_resource_id,
				metric: event.metric,
				window_kind: event.window_kind,
				soft_limit: event.soft_limit,
				hard_limit: event.hard_limit,
				action: event.action,
				period_key: event.period_key,
				spent_units: 0,
				created_at: at,
				updated_at: at,
				archived_at: 0,
			}
		},
		"budget.updated": (state, event, envelope) => ({
			...state,
			name: event.name,
			soft_limit: event.soft_limit,
			hard_limit: event.hard_limit,
			action: event.action,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
		"budget.paused": (state, _event, envelope) => ({
			...state,
			status: "paused" as const,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
		"budget.resumed": (state, _event, envelope) => ({
			...state,
			status: "active" as const,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
		"budget.archived": (state, _event, envelope) => {
			const at = DateTime.toEpochMillis(envelope.at)
			return {
				...state,
				status: "archived" as const,
				updated_at: at,
				archived_at: at,
			}
		},
		"budget.spend_recorded": (state, event, envelope) => ({
			...state,
			period_key: event.period_key,
			spent_units: event.reset_period ? event.delta_units : state.spent_units + event.delta_units,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
	},
}) {}
