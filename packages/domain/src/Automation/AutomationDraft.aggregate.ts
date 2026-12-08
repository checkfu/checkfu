import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"
import { AutomationDraftDefinition } from "./AutomationDraftDefinition.ts"
import { NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"

export const SavedDraftFields = {
	base_revision: PositiveInt,
	definition: AutomationDraftDefinition,
}

const AutomationDraftState = Schema.Union([
	Schema.Struct({ status: Schema.Literal("empty"), revision: NonNegativeInt }),
	Schema.Struct({
		status: Schema.Literal("saved"),
		revision: PositiveInt,
		...SavedDraftFields,
		source_revision: Schema.optionalKey(PositiveInt),
	}),
	Schema.Struct({ status: Schema.Literal("sealed"), revision: PositiveInt }),
])

export type AutomationDraftState = typeof AutomationDraftState.Type

export class AutomationDraftSaved extends Domain.Event("automation_draft.saved", {
	base_revision: SavedDraftFields.base_revision,
	definition: Schema.NullOr(AutomationDraftDefinition),
}) {}
export class AutomationDraftRestored extends Domain.Event("automation_draft.restored", {
	base_revision: PositiveInt,
	source_revision: PositiveInt,
	definition: Schema.NullOr(AutomationDraftDefinition),
}) {}
export class AutomationDraftDiscarded extends Domain.Event("automation_draft.discarded", {}) {}
export class AutomationDraftPublished extends Domain.Event("automation_draft.published", {
	live_revision: PositiveInt,
}) {}
export class AutomationDraftSealed extends Domain.Event("automation_draft.sealed", {}) {}

export class AutomationDraftRevisionConflict extends Domain.Rejection(
	"AutomationDraftRevisionConflict",
	{ expected_revision: NonNegativeInt, current_revision: NonNegativeInt },
	{ httpApiStatus: 409, description: "The draft changed. Reload it before saving or discarding." },
) {}

export class AutomationDraftBaseConflict extends Domain.Rejection(
	"AutomationDraftBaseConflict",
	{ requested_base: PositiveInt, saved_base: PositiveInt },
	{ httpApiStatus: 409, description: "The draft was made from a different live revision." },
) {}

export class AutomationDraftUnavailable extends Domain.Rejection(
	"AutomationDraftUnavailable",
	{},
	{ httpApiStatus: 409, description: "This Automation can no longer accept draft changes." },
) {}

export class SealAutomationDraft extends Domain.Command("SealAutomationDraft", {
	input: { automation_id: AutomationId },
	events: [AutomationDraftSealed],
	rejects: [],
}) {}

export class AutomationDraft extends Domain.Aggregate("AutomationDraft", {
	id: AutomationId,
	state: versionedSnapshot({ current: 1, schema: AutomationDraftState }),
	initial: { status: "empty", revision: 0 },
	commands: [SealAutomationDraft],
	events: [
		AutomationDraftSaved,
		AutomationDraftRestored,
		AutomationDraftDiscarded,
		AutomationDraftPublished,
	],
	keyOf: (command) => command.automation_id,
	transitions: {
		DraftChangesAdvanceItsRevisionOnce: ({ before, after, events }) =>
			after.revision === before.revision + events.length,
		AnExistingDraftKeepsItsBaseRevision: ({ before, after }) =>
			before.status !== "saved" ||
			after.status !== "saved" ||
			before.base_revision === after.base_revision,
		ASealedDraftStaysSealed: ({ before, after }) =>
			before.status !== "sealed" || after.status === "sealed",
	},
	decide: {
		SealAutomationDraft: (state) =>
			state.status === "sealed" ? [] : [new AutomationDraftSealed({})],
	},
	evolve: {
		"automation_draft.saved": (state, event): AutomationDraftState =>
			event.definition === null
				? { status: "empty", revision: state.revision + 1 }
				: {
						status: "saved",
						revision: state.revision + 1,
						base_revision: event.base_revision,
						definition: event.definition,
						...(state.status === "saved" && state.source_revision !== undefined
							? { source_revision: state.source_revision }
							: {}),
					},
		"automation_draft.restored": (state, event): AutomationDraftState =>
			event.definition === null
				? { status: "empty", revision: state.revision + 1 }
				: {
						status: "saved",
						revision: state.revision + 1,
						base_revision: event.base_revision,
						source_revision: event.source_revision,
						definition: event.definition,
					},
		"automation_draft.discarded": (state): AutomationDraftState => ({
			status: "empty",
			revision: state.revision + 1,
		}),
		"automation_draft.published": (state): AutomationDraftState => ({
			status: "empty",
			revision: state.revision + 1,
		}),
		"automation_draft.sealed": (state): AutomationDraftState => ({
			status: "sealed",
			revision: state.revision + 1,
		}),
	},
}) {}
