import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { removeRunFromPendingEntries } from "../src/Automation/AutomationRunLedger.ts"
import { AutomationRepeatedSettlement } from "./AutomationRepeatedSettlement.aggregate.ts"

it.live(
	"reads original aggregate status through a second pending range settlement",
	() =>
		Effect.gen(function* () {
			const report = yield* Prove.report(AutomationRepeatedSettlement, {
				source: new URL("./AutomationRepeatedSettlement.aggregate.ts", import.meta.url),
				suggest: false,
				opaque: [removeRunFromPendingEntries],
			})
			process.stdout.write(Prove.render(report) + "\n")
			expect(Prove.proved(report)).toBe(true)
			expect(report.agreement.compared).toBeGreaterThan(0)
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	80_000,
)
