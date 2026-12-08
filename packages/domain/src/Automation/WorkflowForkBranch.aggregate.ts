import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"

export const WorkflowForkBranchExit = Schema.Literals(["out", "error"])
const WorkflowForkBranchState = Schema.Struct({
	exit: Schema.Literals(["pending", "out", "error"]),
})

export class WorkflowForkBranchSettled extends Domain.Event("workflow_fork_branch.settled", {
	exit: WorkflowForkBranchExit,
}) {}

export class WorkflowForkBranch extends Domain.Aggregate("WorkflowForkBranch", {
	id: Schema.String,
	state: versionedSnapshot({ current: 1, schema: WorkflowForkBranchState }),
	initial: { exit: "pending" },
	commands: [],
	events: [WorkflowForkBranchSettled],
	keyOf: () => "",
	transitions: {
		ASettledBranchKeepsItsExit: ({ before, after }) =>
			before.exit === "pending" || before.exit === after.exit,
	},
	decide: {},
	evolve: {
		"workflow_fork_branch.settled": (_, { exit }) => ({ exit }),
	},
}) {}
