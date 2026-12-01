import * as Domain from "@alchemy.run/domain"
import { ResourceId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import {
	AutomationRunWaitOpened,
	AutomationRunWaitResolved,
	AutomationWait,
	AutomationWaitResolution,
	OpenAutomationRunWait,
	ResolveAutomationRunWait,
} from "./AutomationRunWait.command.ts"

const AutomationRunControlState = Schema.Struct({
	wait: Schema.NullOr(AutomationWait),
	resolution: Schema.NullOr(AutomationWaitResolution),
})

export class AutomationRunControl extends Domain.Aggregate("AutomationRunControl", {
	id: ResourceId,
	state: AutomationRunControlState,
	initial: { wait: null, resolution: null },
	commands: [OpenAutomationRunWait, ResolveAutomationRunWait],
	keyOf: (command) => command.run_id,
	invariants: {
		ResolutionNamesAnOpenedWait: (state) => state.resolution === null || state.wait !== null,
	},
	transitions: {
		OnlyAnOpenWaitCanBeResolved: ({ before, events }) =>
			events.every(
				(event) =>
					event._tag !== "automation_run.wait_resolved" ||
					[
						before.wait !== null,
						before.wait?.node === event.node,
						before.resolution === null,
					].every((ok) => ok),
			),
		AnOpenWaitCannotBeReplaced: ({ before, after }) =>
			before.wait === null || before.resolution !== null || before.wait.node === after.wait?.node,
	},
	decide: {
		OpenAutomationRunWait: (state, command) => {
			if (
				state.wait !== null &&
				(state.resolution === null || state.wait.node === command.wait.node)
			) {
				return []
			}
			return [
				new AutomationRunWaitOpened({
					automation_id: command.automation_id,
					trigger: command.trigger,
					wait: command.wait,
				}),
			]
		},
		ResolveAutomationRunWait: (state, { node, resolution, at, token }) => {
			const wait = state.wait
			if (wait?.node !== node || state.resolution !== null) {
				return []
			}
			const due = at >= wait.deadline
			if (resolution === "cancelled") {
				return [new AutomationRunWaitResolved({ node, resolution })]
			}
			if (wait.kind === "delay") {
				return resolution === "elapsed" ? [new AutomationRunWaitResolved({ node, resolution })] : []
			}
			if (wait.kind === "signal") {
				if (resolution === "timed_out") {
					return [new AutomationRunWaitResolved({ node, resolution })]
				}
				return resolution === "received" && token !== undefined && wait.token === token && !due
					? [new AutomationRunWaitResolved({ node, resolution })]
					: []
			}
			if (due || resolution === "timed_out") {
				return [new AutomationRunWaitResolved({ node, resolution: "timed_out" })]
			}
			return resolution === "approved" || resolution === "declined"
				? [new AutomationRunWaitResolved({ node, resolution })]
				: []
		},
	},
	evolve: {
		"automation_run.wait_opened": (_state, { wait }) => ({ wait, resolution: null }),
		"automation_run.wait_resolved": (state, { resolution }) => ({ ...state, resolution }),
	},
}) {}
