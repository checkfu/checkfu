import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import type { AutomationRunObjectShape } from "./AutomationRun.do.ts"
import { parseRunOutcome } from "./AutomationRunRecords.ts"
import { AutomationRunSettlement, POLL_JOB, pollJob, scheduleJob } from "./AutomationStore.ts"
import type { AutomationRunFinish } from "./AutomationStore.ts"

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

const isSettledStatus = Schema.is(AutomationRunSettlement.fields.public_status)

/** The call with which a run object or an API Worker of v0.0.9 ends a run, or a parallel path of one. */
export const previousReleaseRunCalls = (
	run: Pick<AutomationRunObjectShape, "endRun" | "getDetails">,
) => ({
	finishRun: (
		status: AutomationRunFinish["status"],
		outputsJson: string,
		error: string | null = null,
	): Effect.Effect<void> =>
		Effect.flatMap(run.getDetails(), ({ position_json }) => {
			const settled = parseRunOutcome(outputsJson)?.public_status
			return Effect.asVoid(
				run.endRun({
					status,
					outputsJson,
					error,
					// The caller writes the position and settles the run next; the alarm settles it if it is cut.
					positionJson: position_json,
					settlement: {
						public_status: isSettledStatus(settled)
							? settled
							: status === "completed"
								? "succeeded"
								: status,
					},
				}),
			)
		}),
})
