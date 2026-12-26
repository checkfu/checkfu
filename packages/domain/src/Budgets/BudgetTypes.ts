import * as Schema from "effect/Schema"

export const BudgetWindowKind = Schema.Literals(["daily", "monthly", "lifetime"])
export type BudgetWindowKind = typeof BudgetWindowKind.Type
