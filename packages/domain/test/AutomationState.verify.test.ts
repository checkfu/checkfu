import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	AutomationState,
	fitsAutomationState,
} from "../src/Automation/AutomationState.aggregate.ts"

it.live(
	"proves Automation state budgets, revision fences and sealing",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(AutomationState, {
				source: new URL("../src/Automation/AutomationState.aggregate.ts", import.meta.url),
				opaque: [fitsAutomationState],
				suggest: false,
			})
			expect(Prove.proved(report), Prove.render(report)).toBe(true)
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)
