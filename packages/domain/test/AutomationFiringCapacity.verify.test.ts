import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AutomationFiringCapacity } from "./AutomationFiringCapacity.aggregate.ts"

const source = new URL("./AutomationFiringCapacity.aggregate.ts", import.meta.url)

const rules = ["InFlightCapacityTakesPrecedence", "AFullWindowRefusesUntilItsDeadline"] as const

it.live(
	"proves the production firing guard across a full firing window at arbitrary instants",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.aggregate(AutomationFiringCapacity, {
				source,
				lock: "./AutomationFiringCapacity.verify.lock.json",
				depth: 1,
				require: { proved: rules },
			})
			expect(report.rules.map(({ name, standing }) => [name, standing])).toEqual(
				rules.map((name) => [name, "proved"]),
			)
			expect(report.undone).toEqual([])
			expect(report.explored.complete).toBe(1)
			expect(report.explored.disagreements).toEqual([])
			expect(report.proof.agreement.differs).toEqual([])
			expect(report.proof.agreement.compared).toBeGreaterThanOrEqual(3)
			yield* Effect.logInfo(Verify.render(report))
		}).pipe(Effect.provide(NodeServices.layer)),
	120_000,
)
