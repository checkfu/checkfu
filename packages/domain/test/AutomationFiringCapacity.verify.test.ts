import * as Domain from "@alchemy.run/domain"
import * as Prove from "@alchemy.run/domain/Prove"
import { MAX_AUTOMATION_FIRINGS_PER_MINUTE } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { NonNegativeInt } from "../src/Automation/AutomationTypes.ts"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	AutomationFiringCapacity,
	ObserveFiringCapacity,
} from "./AutomationFiringCapacity.aggregate.ts"

const source = new URL("./AutomationFiringCapacity.aggregate.ts", import.meta.url)

const rules = [
	"InFlightCapacityTakesPrecedence",
	"AnExpiredFiringOpensTheWindowAtItsDeadline",
] as const

it.live(
	"proves the production firing guard across a full rolling window at arbitrary instants",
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

const firingHistoryPartition = (minimum: number, maximum: number) => {
	const { id, now, runs, reported } = ObserveFiringCapacity.fields
	class ObservePartition extends Domain.Command("ObserveFiringCapacity", {
		input: {
			id,
			now,
			runs,
			reported,
			recent_firings: Schema.Array(NonNegativeInt).check(
				Schema.isMinLength(minimum),
				Schema.isMaxLength(maximum),
			),
		},
		events: ObserveFiringCapacity.events,
	}) {}
	class FiringCapacityPartition extends Domain.Aggregate("AutomationFiringCapacity", {
		...AutomationFiringCapacity.definition,
		commands: [ObservePartition],
		keyOf: (command) => command.id,
	}) {}
	return FiringCapacityPartition
}

it.live(
	"proves firing admission over every length of a capped rolling history",
	() =>
		Effect.gen(function* () {
			// The verifier explores up to two lengths beyond the minimum per input schema.
			// These disjoint ranges cover every length the current firing writer can produce.
			for (let minimum = 0; minimum <= MAX_AUTOMATION_FIRINGS_PER_MINUTE; minimum += 3) {
				const maximum = Math.min(minimum + 2, MAX_AUTOMATION_FIRINGS_PER_MINUTE)
				const report = yield* Prove.report(firingHistoryPartition(minimum, maximum), {
					source,
					suggest: false,
				})
				expect(
					Prove.proved(report),
					`History lengths ${minimum} through ${maximum}
${Prove.render(report)}`,
				).toBe(true)
				expect(report.agreement.differs).toEqual([])
				expect(report.agreement.compared).toBeGreaterThan(0)
			}
		}).pipe(Effect.provide(NodeServices.layer)),
	120_000,
)
