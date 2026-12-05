import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

const Mode = Schema.Literals(["direct", "decision"])

export class EnvelopeAppended extends Domain.Event("envelope.appended", {
	position: Schema.Int,
	mode: Mode,
}) {}
export class AppendEnvelope extends Domain.Command("AppendEnvelope", {
	input: { id: Schema.String },
	events: [EnvelopeAppended],
}) {}
export class EnvelopeJournal extends Domain.Aggregate("EnvelopeJournal", {
	id: Schema.String,
	state: Schema.Struct({ position: Schema.Int }),
	initial: { position: 0 },
	commands: [AppendEnvelope],
	keyOf: ({ id }) => id,
	decide: {
		AppendEnvelope: ({ position }) => [
			new EnvelopeAppended({ position: position + 1, mode: "direct" }),
			new EnvelopeAppended({ position: position + 2, mode: "direct" }),
		],
	},
	evolve: { "envelope.appended": (_, { position }) => ({ position }) },
}) {}

export class AppendToBothJournals extends Domain.Command("AppendToBothJournals", {
	input: { first: Schema.String, second: Schema.String },
	events: [EnvelopeAppended],
}) {}
export class AppendEnvelopesDecision extends Domain.Decision(AppendToBothJournals, {
	reads: { first: EnvelopeJournal, second: EnvelopeJournal },
	keyOf: ({ first, second }) => ({ first, second }),
	decide: ({ first, second }) =>
		first.id === second.id
			? []
			: [
					first.record(
						new EnvelopeAppended({ position: first.state.position + 1, mode: "decision" }),
					),
					second.record(
						new EnvelopeAppended({ position: second.state.position + 1, mode: "decision" }),
					),
					first.record(
						new EnvelopeAppended({ position: first.state.position + 2, mode: "decision" }),
					),
					second.record(
						new EnvelopeAppended({ position: second.state.position + 2, mode: "decision" }),
					),
				],
}) {}

const Observation = {
	stream: Schema.String,
	seq: Schema.Int,
	expected: Schema.Int,
	mode: Mode,
}
export class EnvelopeObserved extends Domain.Event("envelope.observed", Observation) {}
export class ObserveEnvelope extends Domain.Command("ObserveEnvelope", {
	input: { id: Schema.String, ...Observation },
	events: [EnvelopeObserved],
}) {}
export class EnvelopeObserver extends Domain.Aggregate("EnvelopeObserver", {
	id: Schema.String,
	state: Schema.Struct({}),
	initial: {},
	commands: [ObserveEnvelope],
	keyOf: ({ id }) => id,
	decide: {
		ObserveEnvelope: (_, { stream, seq, expected, mode }) => [
			new EnvelopeObserved({ stream, seq, expected, mode }),
		],
	},
	evolve: { "envelope.observed": (state) => state },
}) {}

export class ReadCommittedEnvelope extends Domain.Policy("ReadCommittedEnvelope", {
	from: EnvelopeJournal,
	on: [EnvelopeAppended],
}) {}
export const ReadCommittedEnvelopeLive = ReadCommittedEnvelope.toLayer(
	Effect.gen(function* () {
		const observers = yield* EnvelopeObserver
		return Effect.fn(function* ({ source, event, envelope }) {
			yield* observers.send(
				new ObserveEnvelope({
					id: source.id,
					stream: envelope.stream,
					seq: envelope.seq,
					expected: event.position,
					mode: event.mode,
				}),
			)
		})
	}),
)

export class EnvelopeProjection extends Domain.View("EnvelopeProjection", {
	from: [EnvelopeJournal],
	key: EnvelopeJournal,
	state: Schema.NullOr(Schema.Struct({ id: Schema.String, ...Observation })),
	initial: null,
	evolve: {
		"envelope.appended": (_, event, { envelope, source }) => ({
			id: source.id,
			stream: envelope.stream,
			seq: envelope.seq,
			expected: event.position,
			mode: event.mode,
		}),
	},
}) {}

export class PolicyEnvelope extends Domain.Model("PolicyEnvelope", {
	aggregates: [EnvelopeJournal, EnvelopeObserver],
	decisions: [AppendEnvelopesDecision],
	views: [EnvelopeProjection],
	policies: [ReadCommittedEnvelope],
	invariants: {
		ViewReceivesTheCommittedStreamAndSequence: (model) =>
			model.EnvelopeProjection.every(
				({ state }) =>
					state === null ||
					(state.stream === `EnvelopeJournal/${state.id}` && state.seq === state.expected),
			),
		PolicyReceivesTheCommittedStreamAndSequence: (model) =>
			model.EnvelopeObserver.every(({ id, events }) =>
				events.every(
					(event) => event.stream === `EnvelopeJournal/${id}` && event.seq === event.expected,
				),
			),
	},
	sometimes: {
		ObservedBothEventsFromTheSecondAppend: (model) =>
			model.EnvelopeObserver.some(
				({ events }) =>
					events.some((event) => event.mode === "direct" && event.seq === 3) &&
					events.some((event) => event.mode === "direct" && event.seq === 4),
			),
		DecisionUsesEachStreamsOwnPosition: (model) =>
			model.EnvelopeObserver.some(({ events }) =>
				events.some((event) => event.mode === "decision" && event.seq === 4),
			) &&
			model.EnvelopeObserver.some(
				({ events }) =>
					events.some((event) => event.mode === "decision" && event.seq === 1) &&
					events.some((event) => event.mode === "decision" && event.seq === 2),
			),
	},
}) {}

export class PolicyEnvelopeApi extends Domain.Api("PolicyEnvelopeApi", {
	model: PolicyEnvelope,
	commands: ["AppendEnvelope", "AppendToBothJournals"],
	views: ["EnvelopeProjection"],
}) {}
