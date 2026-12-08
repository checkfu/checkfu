import * as Domain from "@alchemy.run/domain"
import { MAX_AUTOMATION_PARALLEL_BRANCHES } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"
import { NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"

const forkKey = { fork_id: Schema.String }
const BranchCount = PositiveInt.check(
	Schema.isGreaterThanOrEqualTo(2),
	Schema.isLessThanOrEqualTo(MAX_AUTOMATION_PARALLEL_BRANCHES),
)

export class WorkflowForkOpened extends Domain.Event("workflow_fork.opened", {
	expected: BranchCount,
}) {}
export class WorkflowForkBranchRecorded extends Domain.Event("workflow_fork.branch_recorded", {}) {}
export class WorkflowForkJoined extends Domain.Event("workflow_fork.joined", {}) {}
export class WorkflowForkCancelled extends Domain.Event("workflow_fork.cancelled", {}) {}

export class OpenWorkflowFork extends Domain.Command("OpenWorkflowFork", {
	input: { ...forkKey, expected: BranchCount },
	events: [WorkflowForkOpened],
}) {}
export class JoinWorkflowFork extends Domain.Command("JoinWorkflowFork", {
	input: forkKey,
	events: [WorkflowForkJoined],
}) {}
export class CancelWorkflowFork extends Domain.Command("CancelWorkflowFork", {
	input: forkKey,
	events: [WorkflowForkCancelled],
}) {}

const ForkState = Schema.Struct({
	phase: Schema.Literals(["idle", "open", "joined", "cancelled"]),
	expected: NonNegativeInt,
	remaining: NonNegativeInt,
})
type ForkState = typeof ForkState.Type

export class WorkflowFork extends Domain.Aggregate("WorkflowFork", {
	id: Schema.String,
	state: versionedSnapshot({ current: 1, schema: ForkState }),
	initial: { phase: "idle", expected: 0, remaining: 0 },
	commands: [OpenWorkflowFork, JoinWorkflowFork, CancelWorkflowFork],
	events: [WorkflowForkBranchRecorded],
	keyOf: (command) => command.fork_id,
	invariants: {
		RemainingBranchesDoNotExceedDeclaredBranches: ({ remaining, expected }) =>
			remaining <= expected,
		AJoinedForkHasNoRemainingBranches: ({ phase, remaining }) =>
			phase !== "joined" || remaining === 0,
	},
	transitions: {
		AJoinRequiresAnOpenForkWithNoRemainingBranches: ({ before, after }) =>
			after.phase !== "joined" ||
			before.phase === "joined" ||
			(before.phase === "open" && before.remaining === 0),
		AClosedForkDoesNotReopen: ({ before, after }) =>
			(before.phase !== "joined" && before.phase !== "cancelled") || before.phase === after.phase,
		TheDeclaredBranchCountChangesOnlyWhenTheForkOpens: ({ before, after }) =>
			before.expected === after.expected || (before.phase === "idle" && after.phase === "open"),
	},
	decide: {
		OpenWorkflowFork: (state, { expected }) =>
			state.phase === "idle" ? [new WorkflowForkOpened({ expected })] : [],
		JoinWorkflowFork: (state) =>
			state.phase === "open" && state.remaining === 0 ? [new WorkflowForkJoined({})] : [],
		CancelWorkflowFork: (state) =>
			state.phase === "idle" || state.phase === "open" ? [new WorkflowForkCancelled({})] : [],
	},
	evolve: {
		"workflow_fork.opened": (_, { expected }): ForkState => ({
			phase: "open",
			expected,
			remaining: expected,
		}),
		"workflow_fork.branch_recorded": (state) => ({ ...state, remaining: state.remaining - 1 }),
		"workflow_fork.joined": (state): ForkState => ({ ...state, phase: "joined" }),
		"workflow_fork.cancelled": (state): ForkState => ({ ...state, phase: "cancelled" }),
	},
}) {}
