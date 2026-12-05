import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
	DeliverTestSignalLive,
	PolicyDurableSignal,
	PolicyDurableSignalApi,
	StartSignalRunLive,
	WaitForTestSignalLive,
} from "./AutomationPolicyDurableSignal.model.ts"

it.live(
	"follows the original Workflow turn signal before and after the saga starts",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.report(PolicyDurableSignal, {
				source: new URL("./AutomationPolicyDurableSignal.model.ts", import.meta.url),
				apis: [PolicyDurableSignalApi],
				story: Story.make(PolicyDurableSignal, {
					layer: Layer.mergeAll(DeliverTestSignalLive, StartSignalRunLive, WaitForTestSignalLive),
				}),
				instances: 1,
				depth: 3,
				faults: { redeliver: false, reorder: false, rerun: false },
				walks: { count: 0 },
			})
			yield* Effect.logInfo(Verify.render(report))
			expect(report.explored.skipped).toEqual([])
			expect(report.explored.followed.toSorted()).toEqual(["DeliverTestSignal", "StartSignalRun"])
			expect(report.explored.disagreements).toEqual([])
			expect(report.rules.filter(({ standing }) => standing === "broken")).toEqual([])
			expect(report.runs.filter(({ failure }) => failure !== undefined)).toEqual([])
			expect(report.runs.map(({ of }) => of)).toEqual(
				expect.arrayContaining([
					"reaches PolicyDurableSignal.OriginalSignalResumesAnExistingWait",
					"reaches PolicyDurableSignal.LaterSignalDoesNotBlockTheOriginalSignal",
					"reaches PolicyDurableSignal.OriginalSignalSurvivesDeliveryBeforeStart",
				]),
			)
			expect(report.undone).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)
