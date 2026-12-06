import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import {
	BudgetListing,
	BudgetListingLive,
	ListBudgets,
	ListBudgetsLive,
} from "./Budgets/BudgetListing.projection.ts"
import { WorkspaceBudget } from "./Budgets/WorkspaceBudget.aggregate.ts"

export class Budgets extends Domain.Model("Budgets", {
	aggregates: [WorkspaceBudget],
	projections: [BudgetListing],
	queries: [ListBudgets],
	sometimes: {
		ABudgetIsCreated: (m) => m.WorkspaceBudget.some((b) => b.state.status === "active"),
		ABudgetRecordsSpend: (m) => m.WorkspaceBudget.some((b) => b.state.spent_units > 0),
		ABudgetIsPaused: (m) => m.WorkspaceBudget.some((b) => b.state.status === "paused"),
		ABudgetIsArchived: (m) => m.WorkspaceBudget.some((b) => b.state.status === "archived"),
	},
}) {}

export class BudgetsDomainApi extends Domain.Api("BudgetsDomainApi", {
	model: Budgets,
	commands: [
		"CreateBudget",
		"UpdateBudget",
		"PauseBudget",
		"ResumeBudget",
		"ArchiveBudget",
		"RecordBudgetSpend",
	],
	queries: ["ListBudgets"],
}) {}

export const BudgetsHandlersLive = Layer.mergeAll(BudgetListingLive, ListBudgetsLive)
