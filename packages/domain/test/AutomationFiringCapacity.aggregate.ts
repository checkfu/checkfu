import * as Domain from "@alchemy.run/domain"
import {
	MAX_AUTOMATION_FIRINGS_PER_MINUTE,
	MAX_AUTOMATION_INFLIGHT_RUNS,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import {
	AUTOMATION_FIRING_WINDOW_MS,
	AutomationFiringLimit,
	automationFiringLimit,
} from "../src/Automation/AutomationFiringLimits.ts"
import { NonNegativeInt } from "../src/Automation/AutomationTypes.ts"

const observed = { limit: Schema.NullOr(AutomationFiringLimit) }

export class FiringCapacityObserved extends Domain.Event("firing.capacity_observed", observed) {}

export class ObserveFiringCapacity extends Domain.Command("ObserveFiringCapacity", {
	input: {
		id: Schema.String,
		now: NonNegativeInt,
		runs: NonNegativeInt,
		reported: NonNegativeInt,
		firing_window_start: NonNegativeInt,
		firing_window_count: NonNegativeInt,
	},
	events: [FiringCapacityObserved],
}) {}

export class AutomationFiringCapacity extends Domain.Aggregate("AutomationFiringCapacity", {
	id: Schema.String,
	state: Schema.Struct(observed),
	initial: { limit: null },
	commands: [ObserveFiringCapacity],
	keyOf: (command) => command.id,
	transitions: {
		InFlightCapacityTakesPrecedence: ({ command, after }) =>
			(after.limit === "in_flight") ===
			command.runs - command.reported >= MAX_AUTOMATION_INFLIGHT_RUNS,
		AFullWindowRefusesUntilItsDeadline: ({ command, after }) =>
			after.limit === "in_flight" ||
			(after.limit === null) ===
				(command.firing_window_count < MAX_AUTOMATION_FIRINGS_PER_MINUTE ||
					command.firing_window_start + AUTOMATION_FIRING_WINDOW_MS <= command.now),
	},
	decide: {
		ObserveFiringCapacity: (_state, command) => [
			new FiringCapacityObserved({ limit: automationFiringLimit(command, command.now) }),
		],
	},
	evolve: {
		"firing.capacity_observed": (_state, { limit }) => ({ limit }),
	},
}) {}
