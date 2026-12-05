import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

const Label = Schema.Literals(["empty", "left value", "right value"])
const Snapshot = { value: Label, revision: Schema.Int }
export class ValueStored extends Domain.Event("value.stored", Snapshot) {}
export class StoreValue extends Domain.Command("StoreValue", {
	input: { key: Schema.Literals(["left", "right"]) },
	events: [ValueStored],
}) {}
export class StoredValue extends Domain.Aggregate("StoredValue", {
	id: Schema.String,
	state: Schema.Struct(Snapshot),
	initial: { value: "empty", revision: 0 },
	commands: [StoreValue],
	keyOf: ({ key }) => key,
	decide: {
		StoreValue: (state, { key }) => [
			new ValueStored({
				value: key === "left" ? "left value" : "right value",
				revision: state.revision + 1,
			}),
		],
	},
	evolve: { "value.stored": (_, { value, revision }) => ({ value, revision }) },
}) {}

export class LookupRequested extends Domain.Event("lookup.requested", { key: Schema.String }) {}
export class LookupFinished extends Domain.Event("lookup.finished", {
	key: Schema.String,
	...Snapshot,
}) {}
export class BeginLookup extends Domain.Command("BeginLookup", {
	input: { id: Schema.String, key: Schema.String },
	events: [LookupRequested],
}) {}
export class EndLookup extends Domain.Command("EndLookup", {
	input: { id: Schema.String, key: Schema.String, ...Snapshot },
	events: [LookupFinished],
}) {}
export class ValueLookup extends Domain.Aggregate("ValueLookup", {
	id: Schema.String,
	state: Schema.Struct({ key: Schema.String, ...Snapshot }),
	initial: { key: "", value: "empty", revision: 0 },
	commands: [BeginLookup, EndLookup],
	keyOf: ({ id }) => id,
	decide: {
		BeginLookup: (_, { key }) => [new LookupRequested({ key })],
		EndLookup: (_, { key, value, revision }) => [new LookupFinished({ key, value, revision })],
	},
	evolve: {
		"lookup.requested": (state) => state,
		"lookup.finished": (_, { key, value, revision }) => ({ key, value, revision }),
	},
}) {}

export class CaptureStoredValue extends Domain.Policy("CaptureStoredValue", {
	from: ValueLookup,
	on: [LookupRequested],
}) {}
const storedValueReader = Effect.fnUntraced(function* () {
	const values = yield* StoredValue
	return (key: string) => values.get(key === "right" ? key : { id: key })
})

export const CaptureStoredValueLive = CaptureStoredValue.toLayer(
	Effect.gen(function* () {
		const lookups = yield* ValueLookup
		const read = yield* storedValueReader()
		return Effect.fn(function* ({ source, event }) {
			const snapshot = yield* read(event.key)
			yield* lookups.send(new EndLookup({ id: source.id, key: event.key, ...snapshot }))
		})
	}),
)

export class PolicyAggregateRead extends Domain.Model("PolicyAggregateRead", {
	aggregates: [StoredValue, ValueLookup],
	policies: [CaptureStoredValue],
	invariants: {
		ReadingAnAbsentAddressDoesNotCreateAnInstance: (model) =>
			model.StoredValue.every(({ id }) => id === "left" || id === "right"),
		AReadUsesItsOwnAddress: (model) =>
			model.ValueLookup.every(({ state }) => {
				if (state.value === "empty") {
					return state.revision === 0
				}
				const stored = model.StoredValue.find(({ id }) => id === state.key)
				return (
					stored !== undefined &&
					stored.state.value === state.value &&
					0 < state.revision &&
					state.revision <= stored.state.revision
				)
			}),
	},
	sometimes: {
		ReadsLeftWithRightPresent: (model) =>
			model.StoredValue.some(({ id }) => id === "right") &&
			model.ValueLookup.some(({ state }) => state.key === "left" && state.value === "left value"),
		ReadsRightWithLeftPresent: (model) =>
			model.StoredValue.some(({ id }) => id === "left") &&
			model.ValueLookup.some(({ state }) => state.key === "right" && state.value === "right value"),
		ReadsMissingWithBothPresent: (model) =>
			model.StoredValue.some(({ id }) => id === "left") &&
			model.StoredValue.some(({ id }) => id === "right") &&
			model.ValueLookup.some(({ events }) =>
				events.some(
					(event) =>
						event._tag === "lookup.finished" &&
						event.key !== "left" &&
						event.key !== "right" &&
						event.value === "empty",
				),
			),
		ReadsTheLatestRevision: (model) =>
			model.ValueLookup.some(
				({ state }) => state.key === "left" && state.value === "left value" && state.revision === 2,
			),
	},
}) {}

export class PolicyAggregateReadApi extends Domain.Api("PolicyAggregateReadApi", {
	model: PolicyAggregateRead,
	commands: ["StoreValue", "BeginLookup"],
	views: [],
}) {}

export class PopulateStoredValue extends Domain.Policy("PopulateStoredValue", {
	from: ValueLookup,
	on: [LookupRequested],
}) {}
export const PopulateStoredValueLive = PopulateStoredValue.toLayer(
	Effect.gen(function* () {
		const values = yield* StoredValue
		return Effect.fn(function* ({ event }) {
			if (event.key === "left") {
				yield* values.send(new StoreValue({ key: event.key }))
			}
		})
	}),
)

export class PolicyAggregateReadOrdering extends Domain.Model("PolicyAggregateReadOrdering", {
	aggregates: [StoredValue, ValueLookup],
	policies: [CaptureStoredValue, PopulateStoredValue],
	sometimes: {
		ReadsBeforeTheOtherPolicyWrites: (model) =>
			model.StoredValue.some(({ id, state }) => id === "left" && state.revision === 1) &&
			model.ValueLookup.some(({ state }) => state.key === "left" && state.revision === 0),
		ReadsAfterTheOtherPolicyWrites: (model) =>
			model.StoredValue.some(({ id, state }) => id === "left" && state.revision === 1) &&
			model.ValueLookup.some(({ state }) => state.key === "left" && state.revision === 1),
	},
}) {}

export class PolicyAggregateReadOrderingApi extends Domain.Api("PolicyAggregateReadOrderingApi", {
	model: PolicyAggregateReadOrdering,
	commands: ["BeginLookup"],
	views: [],
}) {}
