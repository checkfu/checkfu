import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as Schema from "effect/Schema"

const Budgets = Schema.Struct({
	machine_start: Schema.Struct({
		restored_setup_budget_ms: Schema.Finite,
		first_command_cold_budget_ms: Schema.Finite,
		first_command_after_sleep_budget_ms: Schema.Finite,
	}),
})

export const machineStartBudgets = () =>
	Schema.decodeSync(Schema.fromJsonString(Budgets))(
		readFileSync(resolve(import.meta.dirname, "../../../../benchmarks/baseline.json"), "utf8"),
	).machine_start
