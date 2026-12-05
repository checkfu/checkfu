import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { Automation } from "./Automation.aggregate.ts"
import { NonNegativeInt } from "./AutomationTypes.ts"
import { AutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"
import { AutomationRunStarted } from "./RecordAutomationRunStarted.command.ts"
import {
	AutomationRunCancelled,
	AutomationRunCompleted,
	AutomationRunSkipped,
} from "./RouteAutomationRun.command.ts"

export class AutomationRunView extends Domain.View("AutomationRunView", {
	version: 4,
	from: [Automation],
	key: Automation,
	state: Schema.Struct({ recorded: NonNegativeInt }),
	initial: { recorded: 0 },
	events: [
		AutomationRunStarted,
		AutomationRunFailed,
		AutomationRunSkipped,
		AutomationRunCompleted,
		AutomationRunCancelled,
	],
	evolve: {
		"automation.run_started": (state) => ({ recorded: state.recorded + 1 }),
		"automation.run_failed": (state) => ({ recorded: state.recorded + 1 }),
		"automation.run_skipped": (state) => ({ recorded: state.recorded + 1 }),
		"automation.run_completed": (state) => ({ recorded: state.recorded + 1 }),
		"automation.run_cancelled": (state) => ({ recorded: state.recorded + 1 }),
	},
}) {}
