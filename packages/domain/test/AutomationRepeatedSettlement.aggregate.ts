import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { settlePendingRun } from "../src/Automation/AutomationRunLedger.ts"
import { NonNegativeInt, PositiveInt } from "../src/Automation/AutomationTypes.ts"

const PendingEntry = Schema.Union([
	PositiveInt,
	Schema.Struct({ first: PositiveInt, last: PositiveInt }),
])

export class TwoRunsSettled extends Domain.Event("automation_repeated_settlement.recorded", {
	last: PositiveInt,
}) {}
export class SettlePair extends Domain.Command("SettlePair", {
	input: { id: Schema.String, last: PositiveInt },
	events: [TwoRunsSettled],
}) {}

export class AutomationRepeatedSettlement extends Domain.Aggregate("AutomationRepeatedSettlement", {
	id: Schema.String,
	state: Schema.Struct({
		status: Schema.Literals(["active", "paused"]),
		runs: NonNegativeInt,
		reported: NonNegativeInt,
		pending_runs: Schema.optionalKey(Schema.Array(PendingEntry)),
	}),
	initial: { status: "active", runs: 0, reported: 0 },
	commands: [SettlePair],
	keyOf: ({ id }) => id,
	transitions: {
		TwoReportsRetainTheOriginalStatus: ({ after, before }) =>
			after.reported === 2 && after.status === before.status,
	},
	decide: {
		SettlePair: (_state, command) =>
			command.last >= 3 ? [new TwoRunsSettled({ last: command.last })] : [],
	},
	evolve: {
		"automation_repeated_settlement.recorded": (state, event) => {
			const first = settlePendingRun({ ...state, runs: event.last, reported: 0 }, 2)
			return settlePendingRun(first, 1)
		},
	},
}) {}
