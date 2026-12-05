import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { JointRangeWitness } from "./AutomationPendingRangeWitness.aggregate.ts"

it.live(
	"matches simultaneous queries only where one input element can realize their answers",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(JointRangeWitness, {
				source: new URL("./AutomationPendingRangeWitness.aggregate.ts", import.meta.url),
				suggest: false,
			})
			process.stdout.write(Prove.render(report) + "\n")
			expect(Prove.proved(report)).toBe(true)
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)
