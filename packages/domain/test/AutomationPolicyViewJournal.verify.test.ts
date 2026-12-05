import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	PolicyViewJournal,
	PolicyViewJournalApi,
	ReadReplyLive,
} from "./AutomationPolicyViewJournal.model.ts"

it.live(
	"reads a committed view page by journal cursor and preserves the command identity",
	() =>
		Effect.gen(function* () {
			const report = yield* Verify.report(PolicyViewJournal, {
				source: new URL("./AutomationPolicyViewJournal.model.ts", import.meta.url),
				apis: [PolicyViewJournalApi],
				story: Story.make(PolicyViewJournal, { layer: ReadReplyLive }),
				instances: 1,
				depth: 2,
				faults: { redeliver: false, reorder: false, rerun: false },
				walks: { count: 0 },
			})
			yield* Effect.logInfo(Verify.render(report))
			expect(report.explored.skipped).toEqual([])
			expect(report.explored.followed).toEqual(["ReadReply"])
			expect(report.explored.disagreements).toEqual([])
			expect(report.rules.filter(({ standing }) => standing === "broken")).toEqual([])
			expect(report.runs.filter(({ failure }) => failure !== undefined)).toEqual([])
			expect(report.runs.map(({ of }) => of)).toContain(
				"reaches PolicyViewJournal.FindsBothReplies",
			)
			expect(report.undone).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	60_000,
)
