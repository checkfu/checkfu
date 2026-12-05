import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AutomationRunControl } from "../src/Automation/AutomationRunControl.aggregate.ts"

it.live(
	"proves wait ownership and preserves accepted cancellation through execution closure",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(AutomationRunControl, {
				source: new URL("../src/Automation/AutomationRunControl.aggregate.ts", import.meta.url),
				suggest: false,
			})
			expect(Prove.proved(report), Prove.render(report)).toBe(true)
			expect(report.invariants.map(({ name }) => name)).toContain(
				"AcceptedCancellationClosesAsCancelled",
			)
			expect(report.transitions.map(({ name }) => name)).toContain(
				"AcceptedCancellationRemainsRequested",
			)
			expect(report.agreement.differs).toEqual([])
			expect(report.agreement.compared).toBeGreaterThan(0)
		}).pipe(Effect.provide(NodeServices.layer)),
	480_000,
)
