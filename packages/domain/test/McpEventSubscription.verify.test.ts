import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AuthorizeMcpEventDeliveryDecision } from "../src/Automation/AuthorizeMcpEventDelivery.decision.ts"
import { sessionIdOfNextRun } from "../src/Automation/Automation.id.ts"
import { DeliverMcpEventDecision } from "../src/Automation/DeliverMcpEvent.decision.ts"
import { McpEventSubscription } from "../src/Automation/McpEventSubscription.aggregate.ts"

const authorizationSource = new URL(
	"../src/Automation/AuthorizeMcpEventDelivery.decision.ts",
	import.meta.url,
)

it.live(
	"proves a revoked MCP subscription cannot renew or change its cleanup target",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(McpEventSubscription, {
				source: new URL("../src/Automation/McpEventSubscription.aggregate.ts", import.meta.url),
				decisions: [{ decision: AuthorizeMcpEventDeliveryDecision, source: authorizationSource }],
				suggest: false,
			})
			expect(Prove.proved(report), Prove.render(report)).toBe(true)
			expect(report.transitions.map(({ name }) => name)).toEqual([
				"ARevokedSubscriptionStaysRevoked",
				"AClaimMatchesTheCurrentUnclaimedAttempt",
				"ClaimedLeaseAttemptsAdvanceOnce",
				"ACleanupClaimRequiresTheRevokedLease",
				"ARenewalKeepsItsRemoteIdentity",
			])
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	30_000,
)

it.live(
	"proves delivery checks the binding, active credential and Automation together",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.decisionReport(DeliverMcpEventDecision, {
				source: new URL("../src/Automation/DeliverMcpEvent.decision.ts", import.meta.url),
				opaque: [sessionIdOfNextRun],
			})
			const description = Prove.renderDecision(report)
			expect(report.accepted, description).toBe(true)
			expect(Prove.decisionProved(report), description).toBe(true)
			expect(
				report.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			).toEqual([
				"ARevokedSubscriptionCannotFireAnAutomation",
				"ADeliveryFiresOnlyItsConfiguredAutomationAndWorkspace",
				"ADeliveryFiresOnlyItsConfirmedRemoteSubscription",
				"ADeliveryRequiresAnActiveCredentialInItsVault",
			])
		}).pipe(Effect.provide(NodeServices.layer)),
	120_000,
)

it.live(
	"proves the Vault authority can issue only an exact, credential-scoped MCP delivery receipt",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.decisionReport(AuthorizeMcpEventDeliveryDecision, {
				source: authorizationSource,
			})
			const description = Prove.renderDecision(report)
			expect(report.accepted, description).toBe(true)
			expect(Prove.decisionProved(report), description).toBe(true)
			expect(
				report.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			).toEqual([
				"OnlyAnUnrevokedSubscriptionWithABoundLeaseAuthorizesDelivery",
				"OnlyTheHeldCredentialOfTheConfiguredWorkspaceAuthorizesDelivery",
				"TheReceiptKeepsTheVerifiedIdentityAndConfiguredDestination",
			])
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)
