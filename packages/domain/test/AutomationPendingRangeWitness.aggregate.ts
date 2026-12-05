import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { PositiveInt } from "../src/Automation/AutomationTypes.ts"

const One = PositiveInt.check(Schema.isLessThanOrEqualTo(1))
const RangeEntry = Schema.Union([PositiveInt, Schema.Struct({ first: One, last: One })])
type RangeEntry = typeof RangeEntry.Type

const lower = (entry: RangeEntry): number => (typeof entry === "number" ? entry : entry.first)
const upper = (entry: RangeEntry): number => (typeof entry === "number" ? entry : entry.last)

const results = { hasTwo: Schema.Boolean, hasThree: Schema.Boolean }
export class RangeWitnessRead extends Domain.Event("scratch.range_witness_read", results) {}

export class ReadRangeWitness extends Domain.Command("ReadRangeWitness", {
	input: {
		id: Schema.String,
		entries: Schema.Array(RangeEntry).check(Schema.isMinLength(1), Schema.isMaxLength(1)),
	},
	events: [RangeWitnessRead],
}) {}

export class JointRangeWitness extends Domain.Aggregate("JointRangeWitness", {
	id: Schema.String,
	state: Schema.Struct(results),
	initial: { hasTwo: false, hasThree: false },
	commands: [ReadRangeWitness],
	keyOf: ({ id }) => id,
	transitions: {
		OneEntryCannotWitnessBothNumbers: ({ after }) => !after.hasTwo || !after.hasThree,
	},
	decide: {
		ReadRangeWitness: (_state, { entries }) => [
			new RangeWitnessRead({
				hasTwo: entries.some((entry) => lower(entry) <= 2 && 2 <= upper(entry)),
				hasThree: entries.some((entry) => lower(entry) <= 3 && 3 <= upper(entry)),
			}),
		],
	},
	evolve: {
		"scratch.range_witness_read": (_state, { hasTwo, hasThree }) => ({ hasTwo, hasThree }),
	},
}) {}
