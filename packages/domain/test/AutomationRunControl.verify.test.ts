import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { automationRunId, sessionIdOfNextRun } from "../src/Automation/Automation.id.ts"
import { AutomationRunControl } from "../src/Automation/AutomationRunControl.aggregate.ts"
import { parallelChildActivity } from "../src/Automation/AutomationRunLifecycle.command.ts"
import { RecordAutomationRunFailedDecision } from "../src/Automation/RecordAutomationRunFailed.decision.ts"
import { RecordAutomationRunStartedDecision } from "../src/Automation/RecordAutomationRunStarted.decision.ts"
import { RouteAutomationRunDecision } from "../src/Automation/RouteAutomationRun.decision.ts"
import { StartParallelWorkflowChildDecision } from "../src/Automation/WorkflowDelegation.decisions.ts"

it.live(
	"proves wait ownership and preserves accepted cancellation through execution closure",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(AutomationRunControl, {
				source: new URL("../src/Automation/AutomationRunControl.aggregate.ts", import.meta.url),
				opaque: [sessionIdOfNextRun, automationRunId, parallelChildActivity],
				suggest: false,
				decisions: [
					{
						decision: RouteAutomationRunDecision,
						source: new URL("../src/Automation/RouteAutomationRun.decision.ts", import.meta.url),
					},
					{
						decision: StartParallelWorkflowChildDecision,
						source: new URL("../src/Automation/WorkflowDelegation.decisions.ts", import.meta.url),
					},
				],
			})
			expect(Prove.proved(report), Prove.render(report)).toBe(true)
			expect(report.invariants.map(({ name }) => name)).toContain(
				"AcceptedCancellationClosesAsCancelled",
			)
			expect(report.transitions.map(({ name }) => name)).toContain(
				"AcceptedCancellationRemainsRequested",
			)
			expect(report.agreement.differs).toEqual([])
			expect(report.agreement.compared).toBeGreaterThan(0)
		}).pipe(Effect.provide(NodeServices.layer)),
	480_000,
)

it.each([
	{ decision: RouteAutomationRunDecision, file: "RouteAutomationRun" },
	{ decision: RecordAutomationRunStartedDecision, file: "RecordAutomationRunStarted" },
	{ decision: RecordAutomationRunFailedDecision, file: "RecordAutomationRunFailed" },
])(
	"proves $file against the Automation and its run control",
	async ({ decision, file }) => {
		const report = await Effect.runPromise(
			Prove.decisionReport(decision, {
				source: new URL(`../src/Automation/${file}.decision.ts`, import.meta.url),
			}).pipe(Effect.provide(NodeServices.layer)),
		)
		const description = Prove.renderDecision(report)
		expect(report.accepted, description).toBe(true)
		expect(Prove.decisionProved(report), description).toBe(true)
	},
	480_000,
)
