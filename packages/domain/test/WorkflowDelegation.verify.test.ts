import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { hasAutomationFiringCapacity } from "../src/Automation/AutomationFiringLimits.ts"
import {
	StartParallelWorkflowChildDecision,
	StartWorkflowAgentRevisionDecision,
	StartWorkflowChildDecision,
} from "../src/Automation/WorkflowDelegation.decisions.ts"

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
				opaque:
					decision === StartParallelWorkflowChildDecision ? [hasAutomationFiringCapacity] : [],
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
	480_000,
)
