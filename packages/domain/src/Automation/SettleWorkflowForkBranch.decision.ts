import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { ParallelBranchIndex } from "./AutomationRunLifecycle.command.ts"
import { WorkflowFork, WorkflowForkBranchRecorded } from "./WorkflowFork.aggregate.ts"
import {
	WorkflowForkBranch,
	WorkflowForkBranchExit,
	WorkflowForkBranchSettled,
} from "./WorkflowForkBranch.aggregate.ts"

export const workflowForkBranchId = (forkId: string, branch: number) => `${forkId}/${branch}`

export const workflowForkId = (runId: string, position: number) => `${runId}/parallel/${position}`

export class SettleWorkflowForkBranch extends Domain.Command("SettleWorkflowForkBranch", {
	input: {
		fork_id: Schema.String,
		branch_id: Schema.String,
		branch: ParallelBranchIndex,
		exit: WorkflowForkBranchExit,
	},
	events: [WorkflowForkBranchRecorded, WorkflowForkBranchSettled],
}) {}

export class SettleWorkflowForkBranchDecision extends Domain.Decision(SettleWorkflowForkBranch, {
	reads: { fork: WorkflowFork, branch: WorkflowForkBranch },
	keyOf: ({ fork_id, branch_id }) => ({ fork: fork_id, branch: branch_id }),
	decide: ({ fork, branch }, command) =>
		fork.state.phase === "open" &&
		fork.state.remaining > 0 &&
		command.branch_id === workflowForkBranchId(command.fork_id, command.branch) &&
		command.branch <= fork.state.expected &&
		branch.state.exit === "pending"
			? [
					fork.record(new WorkflowForkBranchRecorded({})),
					branch.record(new WorkflowForkBranchSettled({ exit: command.exit })),
				]
			: [],
	transitions: {
		OnlyADeclaredUnsettledBranchReportsToAnOpenFork: ({ before, command, events }) =>
			events.length === 0 ||
			(before.fork.phase === "open" &&
				before.fork.remaining > 0 &&
				command.branch_id === workflowForkBranchId(command.fork_id, command.branch) &&
				command.branch <= before.fork.expected &&
				before.branch.exit === "pending"),
		AReceiptAndItsBranchExitAreRecordedTogether: ({ before, after, command, events }) =>
			events.length === 0 ||
			(after.fork.remaining === before.fork.remaining - 1 && after.branch.exit === command.exit),
	},
}) {}
