import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	PolicyFencedView,
	PolicyFencedViewApi,
	ReadFencedSnapshotLive,
} from "./AutomationPolicyFencedView.model.ts"

it.live(
	"follows the view dependency and checks committed and deleted snapshots behind a source fence",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.report(PolicyFencedView, {
				source: new URL("./AutomationPolicyFencedView.model.ts", import.meta.url),
				apis: [PolicyFencedViewApi],
				story: Story.make(PolicyFencedView, { layer: ReadFencedSnapshotLive }),
				instances: 1,
				depth: 2,
				faults: { redeliver: false, reorder: false, rerun: false },
				walks: { count: 0 },
			})
			yield* Effect.logInfo(Verify.render(report))
			expect(report.explored.views).toEqual(["FencedSnapshot"])
			expect(report.explored.followed).toEqual(["ReadFencedSnapshot"])
			expect(report.explored.disagreements).toEqual([])
			expect(report.rules.filter(({ standing }) => standing === "broken")).toEqual([])
			expect(report.runs.filter(({ failure }) => failure !== undefined)).toEqual([])
			expect(report.runs.map(({ of }) => of)).toEqual(
				expect.arrayContaining([
					"reaches PolicyFencedView.ReadsTheSavedSnapshot",
					"reaches PolicyFencedView.ReadsADeletedSnapshotAsMissing",
				]),
			)
			expect(report.undone).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)
