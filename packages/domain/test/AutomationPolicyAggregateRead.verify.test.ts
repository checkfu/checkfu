import * as Explore from "@alchemy.run/domain/Explore"
import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
	CaptureStoredValueLive,
	PolicyAggregateRead,
	PolicyAggregateReadApi,
	PolicyAggregateReadOrdering,
	PolicyAggregateReadOrderingApi,
	PopulateStoredValueLive,
} from "./AutomationPolicyAggregateRead.model.ts"

it.live(
	"follows keyed aggregate reads in a policy and agrees with committed reads",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.report(PolicyAggregateRead, {
				source: new URL("./AutomationPolicyAggregateRead.model.ts", import.meta.url),
				story: Story.make(PolicyAggregateRead, { layer: CaptureStoredValueLive }),
				apis: [PolicyAggregateReadApi],
				instances: 2,
				depth: 3,
				walks: { count: 0 },
			})
			yield* Effect.logInfo(Verify.render(report))
			expect(report.explored.followed).toEqual(["CaptureStoredValue"])
			expect(report.explored.disagreements).toEqual([])
			expect(report.rules.filter(({ standing }) => standing === "broken")).toEqual([])
			expect(report.runs.filter(({ failure }) => failure !== undefined)).toEqual([])
			expect(report.runs.map(({ of }) => of)).toEqual(
				expect.arrayContaining([
					"reaches PolicyAggregateRead.ReadsLeftWithRightPresent",
					"reaches PolicyAggregateRead.ReadsRightWithLeftPresent",
					"reaches PolicyAggregateRead.ReadsMissingWithBothPresent",
					"reaches PolicyAggregateRead.ReadsTheLatestRevision",
				]),
			)
			expect(Explore.undone(report.explored, {})).toEqual([])
			expect(report.undone).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)

it.live(
	"explores a policy read before and after another policy writes that address",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.report(PolicyAggregateReadOrdering, {
				source: new URL("./AutomationPolicyAggregateRead.model.ts", import.meta.url),
				story: Story.make(PolicyAggregateReadOrdering, {
					layer: Layer.merge(CaptureStoredValueLive, PopulateStoredValueLive),
				}),
				apis: [PolicyAggregateReadOrderingApi],
				instances: 1,
				depth: 1,
				faults: { redeliver: false, reorder: true, rerun: false },
				walks: { count: 0 },
			})
			yield* Effect.logInfo(Verify.render(report))
			expect(report.explored.followed.toSorted()).toEqual([
				"CaptureStoredValue",
				"PopulateStoredValue",
			])
			expect(report.explored.disagreements).toEqual([])
			expect(report.runs.map(({ of }) => of)).toEqual(
				expect.arrayContaining([
					"reaches PolicyAggregateReadOrdering.ReadsBeforeTheOtherPolicyWrites",
					"reaches PolicyAggregateReadOrdering.ReadsAfterTheOtherPolicyWrites",
				]),
			)
			expect(Explore.undone(report.explored, {})).toEqual([])
			expect(report.undone).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)
