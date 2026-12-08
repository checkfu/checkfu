import * as Domain from "@alchemy.run/domain"
import { ResourceId } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"

export const MAX_PENDING_CURSOR_SESSIONS = 64

export const AutomationSessionPosition = Schema.Struct({
	after: Schema.NullOr(Schema.String.check(Schema.isMaxLength(512))),
	pending: Schema.Array(ResourceId).check(Schema.isMaxLength(MAX_PENDING_CURSOR_SESSIONS)),
})
export type AutomationSessionPosition = typeof AutomationSessionPosition.Type

const SessionCursorKey = Schema.String.check(Schema.isMaxLength(384))
const positions = Schema.Record(SessionCursorKey, AutomationSessionPosition)
const readPositions = Schema.decodeUnknownOption(Schema.fromJsonString(positions))
const utf8 = new TextEncoder()

export const sessionCursorPositions = (text: string) =>
	Option.getOrThrowWith(
		readPositions(text),
		() => new Error("The Automation Session cursors could not be read."),
	)

export const fitsSessionCursorPositions = (text: string) =>
	utf8.encode(text).byteLength <= 64 * 1024 &&
	Option.exists(readPositions(text), (values) => Object.keys(values).length <= 128)

export const mergeSessionCursorPosition = (
	staged: string,
	cursor: string,
	position: AutomationSessionPosition,
): string => JSON.stringify({ ...sessionCursorPositions(staged), [cursor]: position })

export class AutomationSessionCursorBusy extends Domain.Rejection(
	"AutomationSessionCursorBusy",
	{},
) {}
export class AutomationSessionCursorLimit extends Domain.Rejection(
	"AutomationSessionCursorLimit",
	{},
) {}

export class AutomationSessionCursorsClaimed extends Domain.Event(
	"automation_session_cursors.claimed",
	{ run_id: ResourceId },
) {}
export class AutomationSessionCursorsStaged extends Domain.Event(
	"automation_session_cursors.staged",
	{ positions: Schema.String },
) {}
export class AutomationSessionCursorsSettled extends Domain.Event(
	"automation_session_cursors.settled",
	{ advance: Schema.Boolean },
) {}
export class AutomationSessionCursorsSealed extends Domain.Event(
	"automation_session_cursors.sealed",
	{},
) {}

export class StageAutomationSessionCursors extends Domain.Command("StageAutomationSessionCursors", {
	input: { automation_id: AutomationId, run_id: ResourceId, positions: Schema.String },
	events: [AutomationSessionCursorsStaged],
	rejects: [AutomationSessionCursorBusy, AutomationSessionCursorLimit],
}) {}

export class StageAutomationSessionCursor extends Domain.Command("StageAutomationSessionCursor", {
	input: {
		automation_id: AutomationId,
		run_id: ResourceId,
		cursor: SessionCursorKey,
		position: AutomationSessionPosition,
	},
	events: [AutomationSessionCursorsStaged],
	rejects: [AutomationSessionCursorBusy, AutomationSessionCursorLimit],
}) {}

export class SettleAutomationSessionCursors extends Domain.Command(
	"SettleAutomationSessionCursors",
	{
		input: { automation_id: AutomationId, run_id: ResourceId, advance: Schema.Boolean },
		events: [AutomationSessionCursorsSettled],
		rejects: [],
	},
) {}

export class SealAutomationSessionCursors extends Domain.Command("SealAutomationSessionCursors", {
	input: { automation_id: AutomationId },
	events: [AutomationSessionCursorsSealed],
	rejects: [],
}) {}

const initial = { owner: null, committed: "{}", staged: "{}", sealed: false }

export class AutomationSessionCursors extends Domain.Aggregate("AutomationSessionCursors", {
	id: AutomationId,
	state: versionedSnapshot({
		current: 1,
		schema: Schema.Struct({
			owner: Schema.NullOr(ResourceId),
			committed: Schema.String,
			staged: Schema.String,
			sealed: Schema.Boolean,
		}),
	}),
	initial,
	commands: [
		StageAutomationSessionCursors,
		StageAutomationSessionCursor,
		SettleAutomationSessionCursors,
		SealAutomationSessionCursors,
	],
	events: [AutomationSessionCursorsClaimed],
	keyOf: (command) => command.automation_id,
	invariants: {
		CursorPositionsStayWithinTheirBudget: (state) =>
			fitsSessionCursorPositions(state.committed) && fitsSessionCursorPositions(state.staged),
		SealedCursorsAreEmpty: (state) =>
			!state.sealed || (state.owner === null && state.committed === "{}" && state.staged === "{}"),
	},
	transitions: {
		OnlyASuccessfulOwnerAdvancesTheCursor: ({ before, after, command }) =>
			before.committed === after.committed ||
			command._tag === "SealAutomationSessionCursors" ||
			(command._tag === "SettleAutomationSessionCursors" &&
				command.advance &&
				command.run_id === before.owner),
		SealedCursorsStaySealed: ({ before, after }) => !before.sealed || after.sealed,
		OnlyTheCurrentRunStagesItsCursorChanges: ({ before, after, command }) =>
			before.staged === after.staged ||
			(command._tag !== "StageAutomationSessionCursors" &&
				command._tag !== "StageAutomationSessionCursor") ||
			(!before.sealed && before.owner === command.run_id),
	},
	decide: {
		StageAutomationSessionCursors: (state, command) => {
			if (state.owner !== command.run_id || state.sealed) {
				return new AutomationSessionCursorBusy()
			}
			return fitsSessionCursorPositions(command.positions)
				? [new AutomationSessionCursorsStaged({ positions: command.positions })]
				: new AutomationSessionCursorLimit()
		},
		StageAutomationSessionCursor: (state, command) => {
			if (state.owner !== command.run_id || state.sealed) {
				return new AutomationSessionCursorBusy()
			}
			const positions = mergeSessionCursorPosition(state.staged, command.cursor, command.position)
			return fitsSessionCursorPositions(positions)
				? [new AutomationSessionCursorsStaged({ positions })]
				: new AutomationSessionCursorLimit()
		},
		SettleAutomationSessionCursors: (state, command) =>
			state.owner === command.run_id
				? [new AutomationSessionCursorsSettled({ advance: command.advance })]
				: [],
		SealAutomationSessionCursors: (state) =>
			state.sealed ? [] : [new AutomationSessionCursorsSealed()],
	},
	evolve: {
		"automation_session_cursors.claimed": (state, { run_id }) => ({
			...state,
			owner: run_id,
			staged: state.committed,
		}),
		"automation_session_cursors.staged": (state, { positions }) => ({
			...state,
			staged: positions,
		}),
		"automation_session_cursors.settled": (state, { advance }) => ({
			...state,
			owner: null,
			committed: advance ? state.staged : state.committed,
			staged: "{}",
		}),
		"automation_session_cursors.sealed": () => ({ ...initial, sealed: true }),
	},
}) {}

export class EraseAutomationSessionCursors extends Domain.Rewrite("EraseAutomationSessionCursors", {
	of: AutomationSessionCursors,
	events: {
		"automation_session_cursors.staged": () =>
			new AutomationSessionCursorsStaged({ positions: "{}" }),
	},
}) {}
