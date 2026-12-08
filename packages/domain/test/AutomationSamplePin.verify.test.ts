import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AutomationSamplePin } from "../src/Automation/AutomationSamplePin.aggregate.ts"
import { UpdateAutomationSamplePinDecision } from "../src/Automation/UpdateAutomationSamplePin.decision.ts"

it.live(
	"proves ownership, the sample revision and the delivery erasure fence",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.decisionReport(UpdateAutomationSamplePinDecision, {
				source: new URL("../src/Automation/UpdateAutomationSamplePin.decision.ts", import.meta.url),
			})
			const description = Prove.renderDecision(report)
			expect(report.accepted, description).toBe(true)
			expect(Prove.decisionProved(report), description).toBe(true)
			expect(
				report.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			).toEqual([
				"OnlyTheCurrentWorkspaceRevisionCanChangeASamplePin",
				"APinNamesAnAutomationRunAtTheCurrentErasureRevision",
			])
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	480_000,
)

it.live(
	"proves sealed sample pins preserve the revision fence",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(AutomationSamplePin, {
				source: new URL("../src/Automation/AutomationSamplePin.aggregate.ts", import.meta.url),
				suggest: false,
			})
			const description = Prove.render(report)
			expect(report.initial, description).toBe(true)
			expect(
				report.transitions.map(({ name, commands }) => [name, commands[0]?.verdict._tag]),
			).toEqual([
				["EverySamplePinChangeAdvancesItsRevision", "Proved"],
				["ASealedSamplePinStaysSealed", "Proved"],
			])
			expect(report.agreement.differs).toEqual([])
			expect(report.agreement.compared).toBeGreaterThan(0)
		}).pipe(Effect.provide(NodeServices.layer)),
	30_000,
)
