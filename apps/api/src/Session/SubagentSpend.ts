import * as Effect from "effect/Effect"
import { isObjectUpdating } from "../Placement.ts"
import type { SessionClientService } from "./SessionClient.ts"
import type { SubagentSessionRow } from "./SessionStore.ts"

/** What the given subagent sessions have settled together, in millionths of a dollar. */
export const subagentsSettledSpend = (
	sessions: SessionClientService,
	children: ReadonlyArray<SubagentSessionRow>,
): Effect.Effect<number> =>
	Effect.forEach(
		children,
		({ sessionId }) => {
			const child = sessions.forSession(sessionId)
			return child.getSettledSpend().pipe(
				// A session object still on v0.0.9 has only the whole snapshot to read it from.
				Effect.catchDefect((defect) =>
					isObjectUpdating(defect)
						? Effect.map(
								child.getSnapshot(),
								(snapshot) => snapshot?.state.spend.settledMicroUsd ?? 0,
							)
						: Effect.die(defect),
				),
			)
		},
		{ concurrency: 8 },
	).pipe(Effect.map((spent) => spent.reduce((sum, micro) => sum + micro, 0)))
