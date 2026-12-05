import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { pendingRun, settlePendingRun } from "../src/Automation/AutomationRunLedger.ts"
import { NonNegativeInt, PositiveInt } from "../src/Automation/AutomationTypes.ts"

const observed = {
	settled: Schema.Boolean,
	outstanding: Schema.Boolean,
	runs: NonNegativeInt,
	reported: NonNegativeInt,
}

export class LedgerIntervalObserved extends Domain.Event("ledger.interval_observed", observed) {}

export class ObserveLedgerSettlement extends Domain.Command("ObserveLedgerSettlement", {
	input: {
		id: Schema.String,
		first: PositiveInt,
		last: PositiveInt,
		settle: PositiveInt,
		probe: PositiveInt,
		encoding: Schema.Literals(["implicit", "range", "singleton"]),
	},
	events: [LedgerIntervalObserved],
}) {}

// Each explicit pending run or range is reduced independently by the production ledger.
// A single interval can hold arbitrarily many runs. Its boundaries also cover the implicit
// suffix stored by older snapshots.
export class AutomationLedgerInterval extends Domain.Aggregate("AutomationLedgerInterval", {
	id: Schema.String,
	state: Schema.Struct(observed),
	initial: { settled: false, outstanding: false, runs: 0, reported: 0 },
	commands: [ObserveLedgerSettlement],
	keyOf: (command) => command.id,
	transitions: {
		OnlyAnOutstandingRunSettles: ({ command, after }) =>
			command.first > command.last ||
			after.settled === (command.first <= command.settle && command.settle <= command.last),
		OnlyTheSettledRunLeavesTheInterval: ({ command, after }) =>
			command.first > command.last ||
			after.outstanding ===
				(command.first <= command.probe &&
					command.probe <= command.last &&
					command.probe !== command.settle),
		SettlementKeepsTheRunCountAndAdvancesReporting: ({ command, after }) =>
			command.first > command.last ||
			(after.runs === command.last &&
				after.reported ===
					(command.first <= command.settle && command.settle <= command.last
						? command.first
						: command.first - 1)),
	},
	decide: {
		ObserveLedgerSettlement: (_state, { first, last, settle, probe, encoding }) => {
			if (first > last) {
				return []
			}
			const ledger = {
				runs: last,
				reported: first - 1,
				...(encoding === "implicit"
					? {}
					: {
							pending_runs: [encoding === "singleton" && first === last ? first : { first, last }],
						}),
			}
			const settled = pendingRun(ledger, settle)
			const after = settled ? settlePendingRun(ledger, settle) : ledger
			return [
				new LedgerIntervalObserved({
					settled,
					outstanding: pendingRun(after, probe),
					runs: after.runs,
					reported: after.reported,
				}),
			]
		},
	},
	evolve: {
		"ledger.interval_observed": (_state, { settled, outstanding, runs, reported }) => ({
			settled,
			outstanding,
			runs,
			reported,
		}),
	},
}) {}
