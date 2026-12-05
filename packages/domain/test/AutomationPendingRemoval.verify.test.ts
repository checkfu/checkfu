import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AutomationPendingRemoval } from "./AutomationPendingRemoval.aggregate.ts"

it.live(
	"proves one ledger entry can settle only the given run",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(AutomationPendingRemoval, {
				source: new URL("./AutomationPendingRemoval.aggregate.ts", import.meta.url),
				suggest: false,
			})
			process.stdout.write(Prove.render(report) + "\n")
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs).toEqual([])
			expect(Prove.proved(report)).toBe(true)
		}).pipe(Effect.provide(NodeServices.layer)),
	90_000,
)
