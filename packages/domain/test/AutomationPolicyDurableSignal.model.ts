import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { DurableDeferred } from "effect/workflow"
import {
	automationAgentSignal,
	recordRunResult,
} from "../src/Automation/AutomationRunActivities.ts"
import { SessionId } from "../src/Session/Session.id.ts"

export class SignalRunRequested extends Domain.Event("probe.signal_run_requested", {}) {}
export class TestSignalRequested extends Domain.Event("probe.signal_requested", {
	turn: Schema.Literals([1, 2]),
}) {}
export class TestSignalObserved extends Domain.Event("probe.signal_observed", {
	output: Schema.String,
}) {}

export class BeginSignalRun extends Domain.Command("BeginSignalRun", {
	input: { id: SessionId },
	events: [SignalRunRequested],
}) {}
export class SendTestSignal extends Domain.Command("SendTestSignal", {
	input: { id: SessionId, turn: Schema.Literals([1, 2]) },
	events: [TestSignalRequested],
}) {}
export class ObserveTestSignal extends Domain.Command("ObserveTestSignal", {
	input: { id: SessionId, output: Schema.String },
	events: [TestSignalObserved],
}) {}

export class SignalProbeJournal extends Domain.Aggregate("SignalProbeJournal", {
	id: SessionId,
	state: Schema.Struct({}),
	initial: {},
	commands: [BeginSignalRun, SendTestSignal, ObserveTestSignal],
	keyOf: ({ id }) => id,
	decide: {
		BeginSignalRun: () => [new SignalRunRequested({})],
		SendTestSignal: (_, { turn }) => [new TestSignalRequested({ turn })],
		ObserveTestSignal: (_, { output }) => [new TestSignalObserved({ output })],
	},
	evolve: {
		"probe.signal_run_requested": (state) => state,
		"probe.signal_requested": (state) => state,
		"probe.signal_observed": (state) => state,
	},
}) {}

export class WaitForTestSignal extends Domain.Saga("WaitForTestSignal", {
	key: SessionId,
	input: { session: SessionId },
}) {}
export const WaitForTestSignalLive = WaitForTestSignal.toLayer(
	Effect.gen(function* () {
		const journal = yield* SignalProbeJournal
		return Effect.fn(function* ({ key, session }: { key: SessionId; session: SessionId }) {
			const receipt = yield* DurableDeferred.await(automationAgentSignal(session, 1))
			if (receipt.exit === "done") {
				yield* recordRunResult(
					journal
						.send(new ObserveTestSignal({ id: key, output: receipt.output ?? "" }))
						.pipe(Effect.asVoid),
				)
			}
		})
	}),
)

export class StartSignalRun extends Domain.Policy("StartSignalRun", {
	from: SignalProbeJournal,
	on: [SignalRunRequested],
}) {}
export const StartSignalRunLive = StartSignalRun.toLayer(
	Effect.gen(function* () {
		const runs = yield* WaitForTestSignal
		return Effect.fn(function* ({ source }) {
			yield* runs.start(source.id, { session: source.id })
		})
	}),
)

export class DeliverTestSignal extends Domain.Policy("DeliverTestSignal", {
	from: SignalProbeJournal,
	on: [TestSignalRequested],
}) {}
export const DeliverTestSignalLive = DeliverTestSignal.toLayer(
	Effect.gen(function* () {
		const runs = yield* WaitForTestSignal
		return Effect.fn(function* ({ source, event }) {
			yield* runs.get(source.id).signal(automationAgentSignal(source.id, event.turn), {
				exit: "done",
				output: event.turn === 1 ? "original turn" : "later turn",
			})
		})
	}),
)

export class PolicyDurableSignal extends Domain.Model("PolicyDurableSignal", {
	aggregates: [SignalProbeJournal],
	policies: [StartSignalRun, DeliverTestSignal],
	sagas: [WaitForTestSignal],
	invariants: {
		ALaterTurnCannotReleaseTheOriginalWait: (model) =>
			model.SignalProbeJournal.every(({ events }) =>
				events.every(
					(event) => event._tag !== "probe.signal_observed" || event.output === "original turn",
				),
			),
	},
	sometimes: {
		OriginalSignalResumesAnExistingWait: (model) =>
			model.SignalProbeJournal.some(
				({ events }) =>
					events.at(0)?._tag === "probe.signal_run_requested" &&
					events.at(2)?._tag === "probe.signal_observed",
			),
		LaterSignalDoesNotBlockTheOriginalSignal: (model) =>
			model.SignalProbeJournal.some(({ events }) => {
				const later = events.at(1)
				const original = events.at(2)
				return (
					events.at(0)?._tag === "probe.signal_run_requested" &&
					later?._tag === "probe.signal_requested" &&
					later.turn === 2 &&
					original?._tag === "probe.signal_requested" &&
					original.turn === 1 &&
					events.at(3)?._tag === "probe.signal_observed"
				)
			}),
		OriginalSignalSurvivesDeliveryBeforeStart: (model) =>
			model.SignalProbeJournal.some(
				({ events }) =>
					events.at(0)?._tag === "probe.signal_requested" &&
					events.at(1)?._tag === "probe.signal_run_requested" &&
					events.at(2)?._tag === "probe.signal_observed",
			),
	},
}) {}

export class PolicyDurableSignalApi extends Domain.Api("PolicyDurableSignalApi", {
	model: PolicyDurableSignal,
	commands: ["BeginSignalRun", "SendTestSignal"],
	views: [],
}) {}
