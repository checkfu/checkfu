import * as Domain from "@alchemy.run/domain"
import { NonNegativeInt } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"

const MAX_STATE_KEYS = 32
const MAX_STATE_BYTES = 64 * 1024
const MAX_STATE_KEY_LENGTH = 128
const utf8 = new TextEncoder()
const decodeValues = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

export const automationStateValues = (text: string): Schema.JsonObject =>
	Option.getOrThrowWith(decodeValues(text), () => new Error("Automation state is unreadable."))

export const fitsAutomationState = (text: string): boolean =>
	utf8.encode(text).byteLength <= MAX_STATE_BYTES &&
	Option.exists(decodeValues(text), (values) => {
		const keys = Object.keys(values)
		return (
			keys.length <= MAX_STATE_KEYS &&
			keys.every(
				(key) =>
					key.length > 0 && key.length <= MAX_STATE_KEY_LENGTH && !key.startsWith("$checkfu:"),
			)
		)
	})

export class AutomationStateOverBudget extends Domain.Rejection("AutomationStateOverBudget", {}) {}
export class AutomationStateConflict extends Domain.Rejection("AutomationStateConflict", {}) {}

export class AutomationStateCommitted extends Domain.Event("automation_state.committed", {
	values: Schema.String,
}) {}
export class AutomationStateReset extends Domain.Event("automation_state.reset", {}) {}
export class AutomationStateSealed extends Domain.Event("automation_state.sealed", {}) {}

export class CommitAutomationState extends Domain.Command("CommitAutomationState", {
	input: { automation_id: AutomationId, expected_revision: NonNegativeInt, values: Schema.String },
	events: [AutomationStateCommitted],
	rejects: [AutomationStateOverBudget, AutomationStateConflict],
}) {}
export class ResetAutomationState extends Domain.Command("ResetAutomationState", {
	input: { automation_id: AutomationId },
	events: [AutomationStateReset],
	rejects: [],
}) {}
export class SealAutomationState extends Domain.Command("SealAutomationState", {
	input: { automation_id: AutomationId },
	events: [AutomationStateSealed],
	rejects: [],
}) {}

export class AutomationState extends Domain.Aggregate("AutomationState", {
	id: AutomationId,
	state: versionedSnapshot({
		current: 1,
		schema: Schema.Struct({
			revision: NonNegativeInt,
			values: Schema.String,
			sealed: Schema.Boolean,
		}),
	}),
	initial: { revision: 0, values: "{}", sealed: false },
	commands: [CommitAutomationState, ResetAutomationState, SealAutomationState],
	keyOf: (command) => command.automation_id,
	invariants: {
		StateStaysWithinItsKeyAndByteBudget: ({ values }) => fitsAutomationState(values),
		SealedStateIsEmpty: ({ sealed, values }) => !sealed || values === "{}",
	},
	transitions: {
		OnlyACommitResetOrSealChangesState: ({ before, after, events }) =>
			events.length === 0
				? after.revision === before.revision
				: after.revision === before.revision + 1,
		AnOversizedCommitChangesNothing: ({ before, after, command }) =>
			command._tag !== "CommitAutomationState" ||
			fitsAutomationState(command.values) ||
			after.revision === before.revision,
		OnlyACurrentRevisionCanCommitState: ({ before, after, command }) =>
			command._tag !== "CommitAutomationState" ||
			after.revision === before.revision ||
			(!before.sealed && command.expected_revision === before.revision),
		SealedStateStaysSealed: ({ before, after }) => !before.sealed || after.sealed,
	},
	decide: {
		CommitAutomationState: (state, command) => {
			if (state.sealed || command.expected_revision !== state.revision) {
				return new AutomationStateConflict()
			}
			if (!fitsAutomationState(command.values)) {
				return new AutomationStateOverBudget()
			}
			return [new AutomationStateCommitted({ values: command.values })]
		},
		ResetAutomationState: (state) => (state.sealed ? [] : [new AutomationStateReset()]),
		SealAutomationState: (state) => (state.sealed ? [] : [new AutomationStateSealed()]),
	},
	evolve: {
		"automation_state.committed": (state, { values }) => ({
			...state,
			values,
			revision: state.revision + 1,
		}),
		"automation_state.reset": (state) => ({ ...state, values: "{}", revision: state.revision + 1 }),
		"automation_state.sealed": (state) => ({
			sealed: true,
			values: "{}",
			revision: state.revision + 1,
		}),
	},
}) {}

export class EraseAutomationState extends Domain.Rewrite("EraseAutomationState", {
	of: AutomationState,
	events: {
		"automation_state.committed": () => new AutomationStateCommitted({ values: "{}" }),
	},
}) {}
