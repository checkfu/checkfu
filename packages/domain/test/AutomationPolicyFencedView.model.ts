import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

const Value = Schema.NullOr(Schema.Literal("saved"))
export class FencedValueChanged extends Domain.Event("fenced.value_changed", { value: Value }) {}
export class SetFencedValue extends Domain.Command("SetFencedValue", {
	input: { id: Schema.String, value: Value },
	events: [FencedValueChanged],
}) {}
export class FencedJournal extends Domain.Aggregate("FencedJournal", {
	id: Schema.String,
	state: Schema.Struct({ value: Value }),
	initial: { value: null },
	commands: [SetFencedValue],
	keyOf: ({ id }) => id,
	decide: { SetFencedValue: (_, { value }) => [new FencedValueChanged({ value })] },
	evolve: { "fenced.value_changed": (_, { value }) => ({ value }) },
}) {}

export class FencedSnapshot extends Domain.View("FencedSnapshot", {
	from: [FencedJournal],
	key: FencedJournal,
	state: Schema.NullOr(Schema.Struct({ value: Schema.Literal("saved") })),
	initial: null,
	evolve: { "fenced.value_changed": (_, { value }) => (value === null ? null : { value }) },
}) {}

const ReadFields = { expected: Value, found: Value }
export class FencedValueObserved extends Domain.Event("fenced.value_observed", ReadFields) {}
export class ObserveFencedValue extends Domain.Command("ObserveFencedValue", {
	input: { id: Schema.String, ...ReadFields },
	events: [FencedValueObserved],
}) {}
export class FencedObservation extends Domain.Aggregate("FencedObservation", {
	id: Schema.String,
	state: Schema.Struct({}),
	initial: {},
	commands: [ObserveFencedValue],
	keyOf: ({ id }) => id,
	decide: {
		ObserveFencedValue: (_, { expected, found }) => [new FencedValueObserved({ expected, found })],
	},
	evolve: { "fenced.value_observed": (state) => state },
}) {}

export class ReadFencedSnapshot extends Domain.Policy("ReadFencedSnapshot", {
	from: FencedJournal,
	on: [FencedValueChanged],
}) {}
export const ReadFencedSnapshotLive = ReadFencedSnapshot.toLayer(
	Effect.gen(function* () {
		const snapshots = yield* FencedSnapshot
		const observations = yield* FencedObservation
		return Effect.fn(function* ({ source, event, envelope }) {
			const snapshot = yield* Effect.orDie(
				snapshots.get(source, { atLeast: { stream: envelope.stream, version: envelope.seq } }),
			)
			yield* observations.send(
				new ObserveFencedValue({
					id: source.id,
					expected: event.value,
					found: Option.getOrUndefined(snapshot)?.value ?? null,
				}),
			)
		})
	}),
)

export class PolicyFencedView extends Domain.Model("PolicyFencedView", {
	aggregates: [FencedJournal, FencedObservation],
	views: [FencedSnapshot],
	policies: [ReadFencedSnapshot],
	invariants: {
		EachReadSeesItsCommittedValue: (model) =>
			model.FencedObservation.every(({ events }) =>
				events.every((event) => event.expected === event.found),
			),
	},
	sometimes: {
		ReadsTheSavedSnapshot: (model) =>
			model.FencedObservation.some(({ events }) => events.some((event) => event.found === "saved")),
		ReadsADeletedSnapshotAsMissing: (model) =>
			model.FencedObservation.some(
				({ events }) => events.at(0)?.found === "saved" && events.at(1)?.found === null,
			),
	},
}) {}

export class PolicyFencedViewApi extends Domain.Api("PolicyFencedViewApi", {
	model: PolicyFencedView,
	commands: ["SetFencedValue"],
	views: [],
}) {}
