import * as Aggregate from "@alchemy.run/domain/Aggregate"
import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import {
	ChangeFromList,
	ChangeFromRecord,
	ProofReplayReceipt,
	listRequestsChange,
	recordRequestsChange,
	statusRequestsChange,
} from "./AutomationProofReplay.model.ts"

it.live(
	"derives facts about opaque calls only when the solver determines their arguments",
	() =>
		Effect.gen(function* () {
			const context = {
				commandId: "proof-replay",
				now: DateTime.makeUnsafe(0),
				version: 0,
				context: Context.empty(),
			}
			const commands = [
				new ChangeFromRecord({ receipt_id: "record", flags: { refuse: true } }),
				new ChangeFromList({ receipt_id: "list", flags: [true] }),
			]
			for (const command of commands) {
				expect(Aggregate.predict(ProofReplayReceipt, { count: 0 }, command, context)).toMatchObject(
					{ _tag: "Accepted", state: { count: -1 } },
				)
			}
			const report = yield* Prove.report(ProofReplayReceipt, {
				source: new URL("./AutomationProofReplay.model.ts", import.meta.url),
				opaque: [recordRequestsChange, listRequestsChange, statusRequestsChange],
				suggest: false,
			})
			const invariant = report.invariants.find(({ name }) => name === "CountNeverNegative")
			expect(
				Object.fromEntries(
					(invariant?.commands ?? []).map(({ command, verdict }) => [command, verdict._tag]),
				),
			).toEqual({
				ChangeFromRecord: expect.stringMatching(/^(Unconfirmed|Violated)$/u),
				ChangeFromList: expect.stringMatching(/^(Unconfirmed|Violated)$/u),
				ChangeFromStatus: "Proved",
			})
			expect(report.agreement.differs).toEqual([])
		}).pipe(Effect.provide(NodeServices.layer)),
	15_000,
)
