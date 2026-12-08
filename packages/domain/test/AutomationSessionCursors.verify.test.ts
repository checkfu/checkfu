import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	AutomationSessionCursors,
	fitsSessionCursorPositions,
	mergeSessionCursorPosition,
} from "../src/Automation/AutomationSessionCursors.aggregate.ts"
import { ClaimAutomationSessionCursorsDecision } from "../src/Automation/ClaimAutomationSessionCursors.decision.ts"

const claimSource = new URL(
	"../src/Automation/ClaimAutomationSessionCursors.decision.ts",
	import.meta.url,
)

it.live(
	"proves that only a successful owner advances Session cursors and erasure seals them",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(AutomationSessionCursors, {
				source: new URL("../src/Automation/AutomationSessionCursors.aggregate.ts", import.meta.url),
				opaque: [fitsSessionCursorPositions, mergeSessionCursorPosition],
				suggest: false,
				decisions: [{ decision: ClaimAutomationSessionCursorsDecision, source: claimSource }],
			})
			expect(Prove.proved(report), Prove.render(report)).toBe(true)
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	180_000,
)

it.live(
	"proves that only an open run can claim unowned Session cursors",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.decisionReport(ClaimAutomationSessionCursorsDecision, {
				source: claimSource,
				opaque: [fitsSessionCursorPositions],
			})
			const description = Prove.renderDecision(report)
			expect(report.accepted, description).not.toBe(false)
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(Prove.decisionProved(report), description).toBe(true)
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)
