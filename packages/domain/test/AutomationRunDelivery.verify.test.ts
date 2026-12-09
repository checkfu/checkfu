import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AutomationRunDelivery } from "../src/Automation/AutomationRunDelivery.aggregate.ts"
import { PrepareFailedBranchRecoveryDecision } from "../src/Automation/PrepareFailedBranchRecovery.decision.ts"
import { RecoverFailedAutomationBranchDecision } from "../src/Automation/RecoverFailedAutomationBranch.decision.ts"
import { RecoverFailedAutomationRunDecision } from "../src/Automation/RecoverFailedAutomationRun.decision.ts"

const preparationSource = new URL(
	"../src/Automation/PrepareFailedBranchRecovery.decision.ts",
	import.meta.url,
)
const branchSource = new URL(
	"../src/Automation/RecoverFailedAutomationBranch.decision.ts",
	import.meta.url,
)
const recoverySource = new URL(
	"../src/Automation/RecoverFailedAutomationRun.decision.ts",
	import.meta.url,
)

it.live(
	"proves only an unsealed owned delivery can prepare its failed branch",
	() =>
		Effect.gen(function* () {
			const prepared = yield* Prove.decisionReport(PrepareFailedBranchRecoveryDecision, {
				source: preparationSource,
			})
			const description = Prove.renderDecision(prepared)
			expect(prepared.accepted, description).toBe(true)
			expect(Prove.decisionProved(prepared), description).toBe(true)
			// AutomationRunControl.story.test.ts replays preparation with concrete run and branch state.
			expect(prepared.agreement.differs, description).toEqual([])
			expect(
				prepared.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			).toEqual([
				"OnlyAnUnsealedOwnedDeliveryCanPrepareItsFailedBranch",
				"ThePreparationRecordsTheSelectedReceipt",
			])
		}).pipe(Effect.provide(NodeServices.layer)),
	480_000,
)

it.live(
	"proves the recovery firing and its original claim commit atomically",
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
		}).pipe(Effect.provide(NodeServices.layer)),
	480_000,
)

it.live(
	"proves a branch fires and claims its prepared delivery atomically",
	() =>
		Effect.gen(function* () {
			const recovery = yield* Prove.decisionReport(RecoverFailedAutomationBranchDecision, {
				source: branchSource,
			})
			const description = Prove.renderDecision(recovery)
			expect(recovery.accepted, description).toBe(true)
			expect(Prove.decisionProved(recovery), description).toBe(true)
			expect(recovery.agreement.differs).toEqual([])
			expect(
				recovery.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			).toEqual([
				"OnlyTheWorkspaceCanRecoverItsUnsealedPreparedBranch",
				"ARecoveryUsesExactlyThePreparedBranch",
				"TheBranchFiringAndItsSourceRecoveryClaimCommitTogether",
			])
			expect(recovery.agreement.compared, description).toBeGreaterThan(0)
		}).pipe(Effect.provide(NodeServices.layer)),
	480_000,
)

it.live(
	"proves a delivery can be sealed only with its current recovery claim",
	() =>
		Effect.gen(function* () {
			const delivery = yield* Prove.report(AutomationRunDelivery, {
				source: new URL("../src/Automation/AutomationRunDelivery.aggregate.ts", import.meta.url),
				decisions: [
					{ decision: RecoverFailedAutomationRunDecision, source: recoverySource },
					{ decision: RecoverFailedAutomationBranchDecision, source: branchSource },
					{ decision: PrepareFailedBranchRecoveryDecision, source: preparationSource },
				],
			})
			expect(Prove.proved(delivery), Prove.render(delivery)).toBe(true)
			expect(delivery.transitions.map(({ name }) => name)).toEqual([
				"AQueuedRecoveryStaysLinked",
				"APreparedBranchStaysPrepared",
				"SealedRunDeliveryStaysSealed",
				"OnlyAnUnchangedRecoveryAllowsDeliverySealing",
				"OnlyAnUnsealedDeliveryCanGainARecovery",
			])
			expect(delivery.agreement.differs).toEqual([])
			expect(delivery.agreement.compared).toBeGreaterThan(0)
		}).pipe(Effect.provide(NodeServices.layer)),
	480_000,
)
