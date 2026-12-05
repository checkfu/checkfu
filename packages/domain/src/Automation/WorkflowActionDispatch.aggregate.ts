import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"

export class WorkflowActionDispatchClaimed extends Domain.Event(
	"workflow_action.dispatch_claimed",
	{},
) {}

export class ClaimWorkflowActionDispatch extends Domain.Command("ClaimWorkflowActionDispatch", {
	input: { action_id: Schema.String },
	events: [WorkflowActionDispatchClaimed],
	rejects: [],
}) {}

export class WorkflowActionDispatch extends Domain.Aggregate("WorkflowActionDispatch", {
	id: Schema.String,
	state: versionedSnapshot({ current: 1, schema: Schema.Struct({ claimed: Schema.Boolean }) }),
	initial: { claimed: false },
	commands: [ClaimWorkflowActionDispatch],
	keyOf: (command) => command.action_id,
	transitions: {
		OnlyAnUnclaimedActionCanBeClaimed: ({ before, events }) =>
			events.length === 0 || !before.claimed,
		ClaimedActionsStayClaimed: ({ before, after }) => !before.claimed || after.claimed,
	},
	decide: {
		ClaimWorkflowActionDispatch: (state) =>
			state.claimed ? [] : [new WorkflowActionDispatchClaimed({})],
	},
	evolve: {
		"workflow_action.dispatch_claimed": () => ({ claimed: true }),
	},
}) {}
