import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AutomationRunDelivery } from "../src/Automation/AutomationRunDelivery.aggregate.ts"
import { RecoverFailedAutomationRunDecision } from "../src/Automation/RecoverFailedAutomationRun.decision.ts"

const recoverySource = new URL(
	"../src/Automation/RecoverFailedAutomationRun.decision.ts",
	import.meta.url,
)

it.live(
	"proves delivery sealing and the atomic claim for a recovery",
	() =>
		Effect.gen(function* () {
			const recovery = yield* Prove.decisionReport(RecoverFailedAutomationRunDecision, {
				source: recoverySource,
			})
			const description = Prove.renderDecision(recovery)
			expect(recovery.accepted, description).toBe(true)
			expect(Prove.decisionProved(recovery), description).toBe(true)
			expect(recovery.agreement.differs).toEqual([])
			expect(
				recovery.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			).toEqual([
				"OnlyTheWorkspaceCanRecoverItsSettledRun",
				"AFiringAndItsSourceRecoveryClaimCommitTogether",
			])

			const delivery = yield* Prove.report(AutomationRunDelivery, {
				source: new URL("../src/Automation/AutomationRunDelivery.aggregate.ts", import.meta.url),
				decisions: [{ decision: RecoverFailedAutomationRunDecision, source: recoverySource }],
			})
			expect(Prove.proved(delivery), Prove.render(delivery)).toBe(true)
			expect(delivery.transitions.map(({ name }) => name)).toEqual([
				"AQueuedRecoveryStaysLinked",
				"SealedRunDeliveryStaysSealed",
				"OnlyAnUnchangedRecoveryAllowsDeliverySealing",
				"OnlyAnUnsealedDeliveryCanGainARecovery",
			])
			expect(delivery.agreement.differs).toEqual([])
			expect(delivery.agreement.compared).toBeGreaterThan(0)
		}).pipe(Effect.provide(NodeServices.layer)),
	480_000,
)
