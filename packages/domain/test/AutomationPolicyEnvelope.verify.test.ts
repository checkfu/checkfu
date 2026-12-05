import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	PolicyEnvelope,
	PolicyEnvelopeApi,
	ReadCommittedEnvelopeLive,
} from "./AutomationPolicyEnvelope.model.ts"

it.live(
	"matches policy event envelopes to committed aggregate streams and sequences",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.report(PolicyEnvelope, {
				source: new URL("./AutomationPolicyEnvelope.model.ts", import.meta.url),
				apis: [PolicyEnvelopeApi],
				story: Story.make(PolicyEnvelope, { layer: ReadCommittedEnvelopeLive }),
				instances: 2,
				depth: 2,
				faults: { redeliver: false, reorder: false, rerun: false },
				walks: { count: 0 },
			})
			yield* Effect.logInfo(Verify.render(report))
			expect(report.explored.followed).toEqual(["ReadCommittedEnvelope"])
			expect(report.explored.disagreements).toEqual([])
			expect(report.rules.filter(({ standing }) => standing === "broken")).toEqual([])
			expect(report.runs.filter(({ failure }) => failure !== undefined)).toEqual([])
			expect(report.runs.map(({ of }) => of)).toEqual(
				expect.arrayContaining([
					"reaches PolicyEnvelope.ObservedBothEventsFromTheSecondAppend",
					"reaches PolicyEnvelope.DecisionUsesEachStreamsOwnPosition",
				]),
			)
			expect(report.undone).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)
