import * as Prove from "@alchemy.run/domain/Prove"
import {
	MAX_AUTOMATION_ID_LENGTH,
	MAX_AUTOMATION_PARALLEL_BRANCHES,
	MAX_AUTOMATION_RUN_STEPS,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	AutomationId,
	automationRunId,
	sessionIdOfNextRun,
} from "../src/Automation/Automation.id.ts"
import { parallelChildActivity } from "../src/Automation/AutomationRunLifecycle.command.ts"
import {
	StartParallelWorkflowChildDecision,
	StartWorkflowAgentRevisionDecision,
	StartWorkflowChildDecision,
} from "../src/Automation/WorkflowDelegation.decisions.ts"
import { SessionId } from "../src/Session/Session.id.ts"

it("derives valid Session, run, and activity IDs at the workflow limits", () => {
	const automationId = AutomationId.make("a".repeat(MAX_AUTOMATION_ID_LENGTH))
	expect(Schema.is(SessionId)(sessionIdOfNextRun(automationId, Number.MAX_SAFE_INTEGER - 1))).toBe(
		true,
	)
	expect(Schema.is(ResourceId)(automationRunId(automationId, Number.MAX_SAFE_INTEGER))).toBe(true)
	expect(
		Schema.is(ResourceId)(
			parallelChildActivity(MAX_AUTOMATION_RUN_STEPS, MAX_AUTOMATION_PARALLEL_BRANCHES),
		),
	).toBe(true)
})

it.each([
	{
		name: "child admission",
		decision: StartWorkflowChildDecision,
		rules: ["AChildStartsOnlyAtAnOpenParentStep", "AChildFiringRecordsItsOwnerInTheSameDecision"],
	},
	{
		name: "parallel child admission",
		decision: StartParallelWorkflowChildDecision,
		rules: [
			"AParallelChildStartsOnlyInAnAvailableBranch",
			"AParallelChildFiringRecordsItsOwnerInTheSameDecision",
		],
	},
	{
		name: "agent revision",
		decision: StartWorkflowAgentRevisionDecision,
		rules: ["ARevisionStartsOnlyTheNextOwnedTurn"],
	},
])(
	"checks ownership of $name",
	async ({ decision, rules }) => {
		const report = await Effect.runPromise(
			Prove.decisionReport(decision, {
				source: new URL("../src/Automation/WorkflowDelegation.decisions.ts", import.meta.url),
				opaque: [sessionIdOfNextRun, automationRunId, parallelChildActivity],
			}).pipe(Effect.provide(NodeServices.layer)),
		)
		const description = Prove.renderDecision(report)
		expect(report.accepted, description).toBe(true)
		expect(Prove.decisionProved(report), description).toBe(true)
		expect(
			report.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			description,
		).toEqual(rules)
	},
	1_200_000,
)
