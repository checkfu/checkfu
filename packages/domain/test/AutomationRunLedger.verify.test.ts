import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AutomationLedgerInterval } from "./AutomationLedgerInterval.aggregate.ts"
import { AutomationLedgerRouting } from "./AutomationLedgerRouting.aggregate.ts"
import { AutomationLedgerMembership } from "./AutomationLedgerMembership.aggregate.ts"

const rules = [
	"OnlyAnOutstandingRunSettles",
	"OnlyTheSettledRunLeavesTheInterval",
	"SettlementKeepsTheRunCountAndAdvancesReporting",
] as const

it.live(
	"proves pointwise membership and accounting when the production ledger settles a run",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.aggregate(AutomationLedgerInterval, {
				lock: "./AutomationRunLedger.verify.lock.json",
				// The probe supplies the full input interval on every command.
				depth: 1,
				require: { proved: rules },
			})
			expect(report.rules.map(({ name, standing }) => [name, standing])).toEqual(
				rules.map((name) => [name, "proved"]),
			)
			expect(report.undone).toEqual([])
			expect(report.explored.complete).toBe(1)
			expect(report.explored.outcomes.some(({ kind }) => kind === "records")).toBe(true)
			expect(report.proof.agreement.differs).toEqual([])
			expect(report.proof.agreement.compared).toBeGreaterThan(0)
			yield* Effect.logInfo(Verify.render(report))
		}).pipe(Effect.provide(NodeServices.layer)),
	120_000,
)

const routingRules = [
	"OnlyAnOutstandingUnclaimedRunCanBeRouted",
	"ClaimingARouteLeavesEveryOtherRunAlone",
	"SettlementDoesNotReleaseThePreviousClaim",
] as const

it.live(
	"proves route claims stay isolated across retries and settlement of an inherited ledger",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.aggregate(AutomationLedgerRouting, {
				lock: "./AutomationRunLedger.verify.lock.json",
				// The probe supplies the full input interval on every command.
				depth: 1,
				require: { proved: routingRules },
			})
			expect(report.rules.map(({ name, standing }) => [name, standing])).toEqual(
				routingRules.map((name) => [name, "proved"]),
			)
			expect(report.undone).toEqual([])
			expect(report.explored.complete).toBe(1)
			expect(report.explored.outcomes.some(({ kind }) => kind === "records")).toBe(true)
			expect(report.proof.agreement.differs).toEqual([])
			expect(report.proof.agreement.compared).toBeGreaterThan(0)
			yield* Effect.logInfo(Verify.render(report))
		}).pipe(Effect.provide(NodeServices.layer)),
	120_000,
)

const membershipRules = [
	"SettlementPreservesEveryOtherEligibleIdentifier",
	"SettlementDoesNotOpenAnotherRoute",
	"OnlyPendingUnclaimedIdentifiersMayBeClaimed",
	"ClaimPreservesPendingMembershipAndSealsItsOwnRoute",
	"AccountingAdvancesExactlyOnSettlement",
] as const

it.live(
	"proves membership and route custody across explicit and inherited ledger entries",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.aggregate(AutomationLedgerMembership, {
				lock: "./AutomationRunLedger.verify.lock.json",
				depth: 1,
				require: { proved: membershipRules },
			})
			expect(report.rules.map(({ name, standing }) => [name, standing])).toEqual(
				membershipRules.map((name) => [name, "proved"]),
			)
			expect(report.undone).toEqual([])
			expect(report.explored.complete).toBe(1)
			expect(report.proof.agreement.differs).toEqual([])
			expect(report.proof.agreement.compared).toBeGreaterThan(0)
			yield* Effect.logInfo(Verify.render(report))
		}).pipe(Effect.provide(NodeServices.layer)),
	120_000,
)
