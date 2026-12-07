import * as Domain from "@alchemy.run/domain"
import { MAX_AUTOMATION_ID_LENGTH } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"
import { SessionId } from "../Session/Session.id.ts"
import { AutomationId } from "./Automation.id.ts"

export const MAX_SESSION_AUTOMATIONS = 3

const Slot = Schema.String.check(Schema.isMaxLength(MAX_AUTOMATION_ID_LENGTH))
const SlotState = Schema.Struct({
	slots: Schema.Tuple([Slot, Slot, Slot]),
	closed: Schema.Boolean,
})
type SlotState = typeof SlotState.Type

export const sessionAutomationIds = ({ slots }: SlotState) =>
	slots.filter((id) => id !== "").map((id) => AutomationId.make(id))
export const countSessionAutomationSlots = ({ slots }: SlotState) =>
	slots.filter((id) => id !== "").length

export class SessionAutomationSlotReserved extends Domain.Event(
	"session_automation_slot.reserved",
	{
		automation_id: AutomationId,
	},
) {}

export class SessionAutomationSlotReleased extends Domain.Event(
	"session_automation_slot.released",
	{
		automation_id: AutomationId,
	},
) {}

export class SessionAutomationSlotsClosed extends Domain.Event("session_automation_slots.closed") {}

export class ReleaseSessionAutomationSlot extends Domain.Command("ReleaseSessionAutomationSlot", {
	input: { session_id: SessionId, automation_id: AutomationId },
	events: [SessionAutomationSlotReleased],
	rejects: [],
}) {}

export class CloseSessionAutomationSlots extends Domain.Command("CloseSessionAutomationSlots", {
	input: { session_id: SessionId },
	events: [SessionAutomationSlotsClosed],
	rejects: [],
}) {}

export class SessionAutomationSlots extends Domain.Aggregate("SessionAutomationSlots", {
	id: SessionId,
	state: versionedSnapshot({
		current: 1,
		schema: SlotState,
	}),
	initial: { slots: ["", "", ""], closed: false },
	commands: [ReleaseSessionAutomationSlot, CloseSessionAutomationSlots],
	events: [SessionAutomationSlotReserved],
	keyOf: (command) => command.session_id,
	invariants: {
		ASessionKeepsAtMostThreeAutomationSlots: (state) =>
			countSessionAutomationSlots(state) <= MAX_SESSION_AUTOMATIONS,
	},
	transitions: {
		ClosedSessionAutomationSlotsStayClosed: ({ before, after }) => !before.closed || after.closed,
	},
	decide: {
		ReleaseSessionAutomationSlot: (state, { automation_id }) =>
			state.slots.includes(automation_id)
				? [new SessionAutomationSlotReleased({ automation_id })]
				: [],
		CloseSessionAutomationSlots: (state) =>
			state.closed ? [] : [new SessionAutomationSlotsClosed({})],
	},
	evolve: {
		"session_automation_slot.reserved": (state, { automation_id }): SlotState => {
			if (state.closed || state.slots.includes(automation_id)) {
				return state
			}
			const [first, second, third] = state.slots
			if (first === "") {
				return { ...state, slots: [automation_id, second, third] }
			}
			if (second === "") {
				return { ...state, slots: [first, automation_id, third] }
			}
			if (third === "") {
				return { ...state, slots: [first, second, automation_id] }
			}
			return state
		},
		"session_automation_slot.released": (state, { automation_id }): SlotState => {
			const [first, second, third] = state.slots
			return {
				...state,
				slots: [
					first === automation_id ? "" : first,
					second === automation_id ? "" : second,
					third === automation_id ? "" : third,
				],
			}
		},
		"session_automation_slots.closed": (state) => ({ ...state, closed: true }),
	},
}) {}
