import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AdmitSessionAutomationDecision } from "../src/Automation/AdmitSessionAutomation.decision.ts"
import { ConfirmSessionAutomationDecision } from "../src/Automation/ConfirmSessionAutomation.decision.ts"
import { isUsableAutomationSchedule } from "../src/Automation/Schedule.ts"
import { isSessionAutomationGraphText } from "../src/Automation/SessionAutomationGraph.ts"
import { SessionAutomationSlots } from "../src/Automation/SessionAutomationSlots.aggregate.ts"

const source = new URL("../src/Automation/AdmitSessionAutomation.decision.ts", import.meta.url)
const opaque = [isUsableAutomationSchedule, isSessionAutomationGraphText]

it.live(
	"proves the Session follow-up cap and closure fence",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(SessionAutomationSlots, {
				source: new URL("../src/Automation/SessionAutomationSlots.aggregate.ts", import.meta.url),
				suggest: false,
			})
			// The decision proof below checks the only writer of the reservation event.
			expect(report.outside).toEqual(["session_automation_slot.reserved"])
			expect(Prove.proved({ ...report, outside: [] }), Prove.render(report)).toBe(true)
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	480_000,
)

it.live(
	"proves admission ties a follow-up to its running Session and reserves both slots",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.decisionReport(AdmitSessionAutomationDecision, { source, opaque })
			const description = Prove.renderDecision(report)
			// The API journey supplies a concrete accepted schedule and graph.
			expect(report.dies, description).toBeUndefined()
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs, description).toEqual([])
			expect(Prove.decisionProved(report), description).toBe(true)
		}).pipe(Effect.provide(NodeServices.layer)),
	1_500_000,
)

it.live(
	"proves Cloud confirmation publishes one receipt for an owned pending follow-up",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.decisionReport(ConfirmSessionAutomationDecision, {
				source: new URL("../src/Automation/ConfirmSessionAutomation.decision.ts", import.meta.url),
			})
			const description = Prove.renderDecision(report)
			expect(report.dies, description).toBeUndefined()
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs, description).toEqual([])
			expect(Prove.decisionProved(report), description).toBe(true)
		}).pipe(Effect.provide(NodeServices.layer)),
	1_500_000,
)
