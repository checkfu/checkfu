import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	BeginModelUsageDecision,
	SettleModelUsageDecision,
} from "../src/Usage/RecordModelUsage.decision.ts"

for (const [decision, id] of [
	[BeginModelUsageDecision, "model-usage-admission-proof"],
	[SettleModelUsageDecision, "model-usage-settlement-proof"],
] as const) {
	it(
		`proves ${decision.decisionName} against its production source`,
		{ timeout: 120_000, tags: ["acceptance", id] },
		async () => {
			const report = await Effect.runPromise(
				Prove.decisionReport(decision, {
					source: "./src/Usage/RecordModelUsage.decision.ts",
				}).pipe(Effect.provide(NodeServices.layer)),
			)
			const rendered = Prove.renderDecision(report)
			Effect.runSync(Effect.logInfo(rendered))
			expect(report.accepted, rendered).toBe(true)
			expect(Prove.decisionProved(report), rendered).toBe(true)
			expect(report.schema._tag, rendered).toBe("Proved")
			expect(report.unkept, rendered).toEqual([])
			expect(
				report.rules.map((rule) => rule.name),
				rendered,
			).toEqual(
				expect.arrayContaining(
					decision === BeginModelUsageDecision
						? [
								"OnlyTheRunningTurnStartsARequest",
								"AStartedRequestBelongsToItsSession",
								"RegistrationRetriesDoNotCountAgain",
								"OnlyConfirmedSpendBelowTheLimitStartsARequest",
								"TheRecordedPriceIsTheAdmittedPrice",
							]
						: [
								"SettlementUsesItsOwnSession",
								"ClosingUnadmittedRequestsDoesNotCountUsage",
								"ARequestContributesAtMostOnce",
								"ASettlementKeepsItsPricingSnapshot",
								"BothOwnersRecordTheSameUsage",
								"KnownCostCountsTheOriginalSettlement",
								"UnknownCostRemainsVisible",
								"UnknownTokenUsageRemainsVisible",
							],
				),
			)
			for (const rule of report.rules) {
				expect(rule.verdict._tag, `${rule.name}\n${rendered}`).toBe("Proved")
			}
		},
	)
}
