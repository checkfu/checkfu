import * as Effect from "effect/Effect"
import type { RunnerMounts } from "@checkfu/sdk/Schemas"
import { isObjectUpdating, orDieObjectUpdating } from "../Placement.ts"
import type { ConnectedRunner } from "./WorkQueue.ts"

/**
 * Prepares a session's workspace with the folders its runner gives. A runner that waits for work
 * keeps its environment's object on the release before for up to a day; that release knows no
 * folders, so its session gets none.
 */
export const prepareOnRunner = <A, E, R, E2, R2>(
	runner: Effect.Effect<ConnectedRunner | null, E, R>,
	prepare: (mounts: RunnerMounts | undefined) => Effect.Effect<A, E2, R2>,
): Effect.Effect<A, E2, R | R2> =>
	orDieObjectUpdating(runner).pipe(
		Effect.catchDefect((defect) =>
			isObjectUpdating(defect) ? Effect.succeed(null) : Effect.die(defect),
		),
		Effect.flatMap((connected) => prepare(connected?.mounts)),
	)
