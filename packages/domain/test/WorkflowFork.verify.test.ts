import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { parallelChildActivity } from "../src/Automation/AutomationRunLifecycle.command.ts"
import { SettleWorkflowForkBranchDecision } from "../src/Automation/SettleWorkflowForkBranch.decision.ts"
import { ReserveInlineWorkflowBranchDecision } from "../src/Automation/WorkflowDelegation.decisions.ts"
import { WorkflowFork } from "../src/Automation/WorkflowFork.aggregate.ts"
import { WorkflowForkBranch } from "../src/Automation/WorkflowForkBranch.aggregate.ts"
import { WorkflowStepBudget } from "../src/Automation/WorkflowStepBudget.aggregate.ts"

const settlement = {
	decision: SettleWorkflowForkBranchDecision,
	source: new URL("../src/Automation/SettleWorkflowForkBranch.decision.ts", import.meta.url),
}

it.live(
	"proves that each branch records one terminal receipt and each join waits for all receipts",
	() =>
		Effect.gen(function* () {
			const receipt = yield* Prove.decisionReport(settlement.decision, {
				source: settlement.source,
			})
			const description = Prove.renderDecision(receipt)
			expect(Prove.decisionProved(receipt), description).toBe(true)
			expect(receipt.agreement.compared, description).toBeGreaterThan(0)
			expect(receipt.agreement.differs, description).toEqual([])
			expect(
				receipt.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			).toEqual([
				"OnlyADeclaredUnsettledBranchReportsToAnOpenFork",
				"AReceiptAndItsBranchExitAreRecordedTogether",
			])

			const fork = yield* Prove.report(WorkflowFork, {
				source: new URL("../src/Automation/WorkflowFork.aggregate.ts", import.meta.url),
				decisions: [settlement],
				suggest: false,
			})
			expect(Prove.proved(fork), Prove.render(fork)).toBe(true)
			expect(fork.agreement.compared).toBeGreaterThan(0)
			expect(fork.agreement.differs).toEqual([])

			const branch = yield* Prove.report(WorkflowForkBranch, {
				source: new URL("../src/Automation/WorkflowForkBranch.aggregate.ts", import.meta.url),
				decisions: [settlement],
				suggest: false,
			})
			expect(Prove.proved(branch), Prove.render(branch)).toBe(true)
			expect(branch.agreement.differs).toEqual([])

			const budget = yield* Prove.report(WorkflowStepBudget, {
				source: new URL("../src/Automation/WorkflowStepBudget.aggregate.ts", import.meta.url),
				suggest: false,
			})
			expect(Prove.proved(budget), Prove.render(budget)).toBe(true)
			expect(budget.agreement.compared).toBeGreaterThan(0)
			expect(budget.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	90_000,
)

it.live(
	"proves that a reserved inline branch belongs to an available slot of its active parent step",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.decisionReport(ReserveInlineWorkflowBranchDecision, {
				source: new URL("../src/Automation/WorkflowDelegation.decisions.ts", import.meta.url),
				opaque: [parallelChildActivity],
			})
			const evidence = Prove.renderDecision(report)
			expect(Prove.decisionProved(report), evidence).toBe(true)
			expect(report.agreement.compared, evidence).toBeGreaterThan(0)
			expect(report.agreement.differs, evidence).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	180_000,
)
