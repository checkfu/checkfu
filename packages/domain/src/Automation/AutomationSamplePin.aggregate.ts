import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"
import { NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"

const State = Schema.Union([
	Schema.Struct({ status: Schema.Literal("empty"), revision: NonNegativeInt }),
	Schema.Struct({ status: Schema.Literal("pinned"), revision: PositiveInt, run: PositiveInt }),
	Schema.Struct({ status: Schema.Literal("sealed"), revision: PositiveInt }),
])

export class AutomationSamplePinChanged extends Domain.Event("automation_sample_pin.changed", {
	run: Schema.NullOr(PositiveInt),
}) {}

export class AutomationSamplePinSealed extends Domain.Event("automation_sample_pin.sealed", {}) {}

export class SealAutomationSamplePin extends Domain.Command("SealAutomationSamplePin", {
	input: { automation_id: AutomationId },
	events: [AutomationSamplePinSealed],
	rejects: [],
}) {}

export class AutomationSamplePin extends Domain.Aggregate("AutomationSamplePin", {
	id: AutomationId,
	state: versionedSnapshot({ current: 1, schema: State }),
	initial: { status: "empty", revision: 0 },
	commands: [SealAutomationSamplePin],
	events: [AutomationSamplePinChanged],
	keyOf: ({ automation_id }) => automation_id,
	transitions: {
		EverySamplePinChangeAdvancesItsRevision: ({ before, after, events }) =>
			after.revision === before.revision + events.length,
		ASealedSamplePinStaysSealed: ({ before, after }) =>
			before.status !== "sealed" || after.status === "sealed",
	},
	decide: {
		SealAutomationSamplePin: (state) =>
			state.status === "sealed" ? [] : [new AutomationSamplePinSealed({})],
	},
	evolve: {
		"automation_sample_pin.changed": (state, { run }): typeof State.Type =>
			run === null
				? { status: "empty", revision: state.revision + 1 }
				: { status: "pinned", revision: state.revision + 1, run },
		"automation_sample_pin.sealed": (state): typeof State.Type => ({
			status: "sealed",
			revision: state.revision + 1,
		}),
	},
}) {}
