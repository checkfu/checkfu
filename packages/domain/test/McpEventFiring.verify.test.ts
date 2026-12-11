import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { sessionIdOfNextRun } from "../src/Automation/Automation.id.ts"
import { FireAuthorizedMcpEventDecision } from "../src/Automation/FireAuthorizedMcpEvent.decision.ts"
import { McpEventFiring } from "../src/Automation/McpEventFiring.aggregate.ts"

const firing = {
	decision: FireAuthorizedMcpEventDecision,
	source: new URL("../src/Automation/FireAuthorizedMcpEvent.decision.ts", import.meta.url),
}

it.live(
	"proves an authorized MCP delivery fires once and records the run and receipt together",
	() =>
		Effect.gen(function* () {
			const decision = yield* Prove.decisionReport(firing.decision, {
				source: firing.source,
				opaque: [sessionIdOfNextRun],
			})
			const evidence = Prove.renderDecision(decision)
			expect(Prove.decisionProved(decision), evidence).toBe(true)
			expect(decision.agreement.compared, evidence).toBeGreaterThan(0)
			expect(decision.agreement.differs, evidence).toEqual([])
			expect(
				decision.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			).toEqual([
				"OnlyAnUnconsumedReceiptCanStartARun",
				"ARunAndItsReceiptCommitTogether",
				"AConsumedReceiptFiresOnlyAnEligibleAutomationOfItsWorkspace",
			])

			const receipt = yield* Prove.report(McpEventFiring, {
				source: new URL("../src/Automation/McpEventFiring.aggregate.ts", import.meta.url),
				decisions: [firing],
				opaque: [sessionIdOfNextRun],
				suggest: false,
			})
			expect(Prove.proved(receipt), Prove.render(receipt)).toBe(true)
		}).pipe(Effect.provide(NodeServices.layer)),
	120_000,
)
