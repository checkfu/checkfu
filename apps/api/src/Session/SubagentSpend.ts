import * as Effect from "effect/Effect"
import { isObjectUpdating } from "../Placement.ts"
import type { SessionClientService } from "./SessionClient.ts"
import type { SubagentSessionRow } from "./SessionStore.ts"

// A parent still on code without this call keeps no totals.
const unlessUpdating = (call: Effect.Effect<void>) =>
	call.pipe(
		Effect.catchDefect((defect) => (isObjectUpdating(defect) ? Effect.void : Effect.die(defect))),
	)

/** Tells a parent, before its subagent session sends the first model request of a turn, that its spend can grow. */
export const announceSubagentTurn = (
	sessions: SessionClientService,
	parentId: string,
	sessionId: string,
	turn: number,
) => unlessUpdating(sessions.forSession(parentId).openSubagentSpend(sessionId, turn))

/**
 * What a session's subagent sessions have settled. An idle one with nothing left to settle is read once: its total is
 * kept with the parent until it announces, before its first model request, the next turn it runs.
 */
export const subagentsSpent = (
	sessions: SessionClientService,
	parentId: string,
	children: ReadonlyArray<SubagentSessionRow>,
) =>
	Effect.gen(function* () {
		const spent = yield* Effect.forEach(
			children,
			({ sessionId, settledMicroUsd }) =>
				Effect.gen(function* () {
					if (settledMicroUsd !== undefined) {
						return settledMicroUsd
					}
					const snapshot = yield* sessions.forSession(sessionId).getSnapshot()
					if (snapshot === null) {
						return 0
					}
					const { status, turn, spend } = snapshot.state
					if (
						(status === "idle" || status === "terminated") &&
						spend.requestsStarted === spend.requestsSettled
					) {
						yield* unlessUpdating(
							sessions
								.forSession(parentId)
								.closeSubagentSpend(sessionId, turn, spend.settledMicroUsd),
						)
					}
					return spend.settledMicroUsd
				}),
			{ concurrency: 8 },
		)
		return spent.reduce((sum, micro) => sum + micro, 0)
	})
