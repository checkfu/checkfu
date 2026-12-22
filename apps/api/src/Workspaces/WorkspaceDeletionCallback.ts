import * as Alchemy from "alchemy"
import { ObjectState, reportDefects } from "alchemy/Workers/ObjectHost"
import * as Effect from "effect/Effect"
import type { WorkspaceDeletionDriver, WorkspaceDeletionStep } from "./WorkspaceDeletion.ts"

// These names and the step payload identify pending jobs from previous releases.
export const registerWorkspaceDeletion = (driver: WorkspaceDeletionDriver["Service"]) =>
	Effect.gen(function* () {
		const { storage } = yield* ObjectState
		const schedule = (page: WorkspaceDeletionStep) =>
			callback.schedule("deletion", { after: "0 seconds", payload: page, progress: page.step })
		const callback: Alchemy.Callback<WorkspaceDeletionStep> = yield* Alchemy.makeCallback(
			"workspaceDeletion",
			Effect.fn(function* (page: WorkspaceDeletionStep) {
				const next = yield* driver.step(page)
				if (next !== null) {
					yield* storage.transaction(schedule(next)).pipe(Effect.orDie)
				}
			}),
		)
		return (first: WorkspaceDeletionStep) => reportDefects(schedule(first).pipe(Effect.orDie))
	})
