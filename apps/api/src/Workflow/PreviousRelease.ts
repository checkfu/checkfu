import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { POLL_JOB, pollJob, scheduleJob } from "./AutomationStore.ts"

/**
 * Calls that only an API Worker of the release before still makes. It writes an Automation's fields
 * one by one and then arms its alarms, which this release does together with the change.
 * Delete this file once that release is no longer a version to go back to.
 */
export const previousReleaseCalls = (alarms: () => ReturnType<typeof makeAlarmJobs>) => ({
	armNextSchedule: (nextDueAtMs: number): Effect.Effect<void> =>
		Effect.promise(async () => {
			await alarms().schedule(scheduleJob(nextDueAtMs, nextDueAtMs))
		}),
	armPolling: (dueAtMs: number): Effect.Effect<void> =>
		Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
			Effect.promise(async () => {
				const pending = alarms()
					.list()
					.find((job) => job.kind === POLL_JOB)
				if (pending === undefined || pending.dueAt <= nowMs || pending.dueAt > dueAtMs) {
					await alarms().schedule(pollJob(dueAtMs))
				}
			}),
		),
})
