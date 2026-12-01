import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AutomationRunControl } from "../src/Automation/AutomationRunControl.aggregate.ts"

it.live(
	"proves that an active wait cannot be replaced and only its own command can resolve it",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(AutomationRunControl, {
				source: new URL("../src/Automation/AutomationRunControl.aggregate.ts", import.meta.url),
				suggest: false,
			})
			expect(Prove.proved(report), Prove.render(report)).toBe(true)
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	120_000,
)
