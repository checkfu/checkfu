import * as Schema from "effect/Schema"

export const MAX_BUDGET_ID_LENGTH = 128

export const BudgetId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_BUDGET_ID_LENGTH),
).pipe(Schema.brand("BudgetId"))
export type BudgetId = typeof BudgetId.Type
