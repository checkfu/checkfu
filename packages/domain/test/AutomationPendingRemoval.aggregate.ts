import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { removeRunFromPendingEntries } from "../src/Automation/AutomationRunLedger.ts"
import { PositiveInt } from "../src/Automation/AutomationTypes.ts"

const PendingEntry = Schema.Union([
	PositiveInt,
	Schema.Struct({ first: PositiveInt, last: PositiveInt }),
])
type PendingEntry = typeof PendingEntry.Type

const includesRun = (entry: PendingEntry, run: number): boolean =>
	typeof entry === "number" ? entry === run : entry.first <= run && run <= entry.last

export class PendingEntrySettled extends Domain.Event("scratch.pending_entry_settled", {
	entry: PendingEntry,
	run: PositiveInt,
}) {}

export class SettlePendingEntry extends Domain.Command("SettlePendingEntry", {
	input: { id: Schema.String, run: PositiveInt, query: PositiveInt, entry: PendingEntry },
	events: [PendingEntrySettled],
}) {}

export class AutomationPendingRemoval extends Domain.Aggregate("AutomationPendingRemoval", {
	id: Schema.String,
	state: Schema.Struct({ remaining: Schema.Array(PendingEntry) }),
	initial: { remaining: [] },
	commands: [SettlePendingEntry],
	keyOf: ({ id }) => id,
	transitions: {
		SettlementRemovesTheReportedRun: ({ after, command }) =>
			!after.remaining.some((entry) => includesRun(entry, command.run)),
		SettlementPreservesEveryOtherRun: ({ after, command }) =>
			command.query === command.run ||
			includesRun(command.entry, command.query) ===
				after.remaining.some((entry) => includesRun(entry, command.query)),
	},
	decide: {
		SettlePendingEntry: (_state, command) => [
			new PendingEntrySettled({ entry: command.entry, run: command.run }),
		],
	},
	evolve: {
		"scratch.pending_entry_settled": (_state, event) => ({
			remaining: removeRunFromPendingEntries([event.entry], event.run),
		}),
	},
}) {}
