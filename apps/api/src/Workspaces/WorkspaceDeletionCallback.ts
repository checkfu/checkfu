import * as Alchemy from "alchemy"
import { ObjectState, reportDefects } from "alchemy/Workers/ObjectHost"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type { WorkspaceDeletionDriver, WorkspaceDeletionStep } from "./WorkspaceDeletion.ts"

/** Every page is due when it is scheduled, so one this late has failed or is still running. */
const LATE_AFTER_MS = 2000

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
		return (first: WorkspaceDeletionStep) =>
			reportDefects(
				Effect.gen(function* () {
					const pending = yield* callback.getStatus("deletion")
					if (pending === undefined) {
						yield* schedule(first)
					} else if ((yield* Clock.currentTimeMillis) - pending.scheduledAt >= LATE_AFTER_MS) {
						// One step ahead replaces a page that waits up to an hour to retry. A page still
						// running schedules its own next one over this, so the walk keeps its place.
						yield* schedule({ ...first, step: (pending.progress ?? 0) + 1 })
					}
				}).pipe(Effect.orDie),
			)
	})
