import * as Schema from "effect/Schema"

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
