import { AutomationId, upcomingOccurrences } from "@checkfu/domain/Automation"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type { AutomationConfigRecord } from "./AutomationStore.ts"
import { parseAutomationScheduleJson } from "./AutomationRunRecords.ts"
import type {
	AutomationRunExecutorService,
	StartAutomationRunResult,
} from "./AutomationRunExecutorService.ts"

/** Whether a due schedule alarm starts a run, and the cron occurrence after the one it is for. */
export type ScheduleTick =
	| { readonly fire: false }
	| { readonly fire: true; readonly following: number | null }

/**
 * Decides whether a schedule alarm due for `scheduledAt` starts a run. An Automation that is not
 * active, has no schedule, or has moved its one-time schedule to another instant starts nothing.
 */
export const scheduleTick = (input: {
	readonly status: AutomationConfigRecord["status"]
	readonly scheduleJson: string | null
	readonly scheduledAt: number
	readonly nowMs: number
}): ScheduleTick => {
	const schedule = parseAutomationScheduleJson(input.scheduleJson)
	if (input.status !== "active" || schedule === null) {
		return { fire: false }
	}
	if (schedule.type === "once") {
		return schedule.at === input.scheduledAt ? { fire: true, following: null } : { fire: false }
	}
	const after = Math.max(input.nowMs, input.scheduledAt)
	return {
		fire: true,
		following: upcomingOccurrences(schedule.expression, schedule.timezone, after, 1)[0] ?? null,
	}
}

/** A newly accepted one-time slot can already be due by the time its alarm is saved. */
export const nextScheduledAt = (
	scheduleJson: string | null,
	nowMs: number,
	accepted?: "new" | number,
): number | undefined => {
	const schedule = parseAutomationScheduleJson(scheduleJson)
	if (schedule === null) {
		return undefined
	}
	if (schedule.type === "once") {
		return accepted === "new" || schedule.at === accepted || schedule.at > nowMs
			? schedule.at
			: undefined
	}
	return upcomingOccurrences(schedule.expression, schedule.timezone, nowMs, 1)[0]
}

const MIN_SLOT_WAIT_MS = 60_000
const MAX_SLOT_WAIT_MS = 15 * 60_000

/** When a slot is tried again: each wait is as long as the slot is late, within bounds. */
const nextTryAt = (scheduledAt: number, nowMs: number) =>
	nowMs + Math.min(MAX_SLOT_WAIT_MS, Math.max(MIN_SLOT_WAIT_MS, nowMs - scheduledAt))

/** Where the schedule alarm goes after it came due. */
export type ScheduleRearm =
	/** Arm the alarm at `dueAt` for the slot `scheduledAt`. */
	| { readonly type: "arm"; readonly dueAt: number; readonly scheduledAt: number }
	/** Leave the alarm unarmed. */
	| { readonly type: "stop" }
	/** The slot had its run and the schedule has no occurrence after it. */
	| { readonly type: "exhausted" }
	/** Let the alarm retry this slot with backoff: a one-time run could not start. */
	| { readonly type: "retry" }

/**
 * Chooses the next schedule alarm from how starting the run for `scheduledAt` ended, where
 * `"failed"` means the start itself failed. A slot whose start failed or was refused for capacity
 * is tried again until the next occurrence is due, which then fires in its place. A cron slot
 * refused by a paused workspace is skipped, and a one-time slot waits for the resume. An Automation
 * paused, archived or deleted meanwhile is not armed again. A slot that had its run with no
 * occurrence after it exhausts the schedule.
 */
export const scheduleRearm = (input: {
	readonly started: StartAutomationRunResult | "failed"
	readonly scheduledAt: number
	readonly following: number | null
	readonly nowMs: number
}): ScheduleRearm => {
	const { started, scheduledAt, following, nowMs } = input
	const next: ScheduleRearm =
		following === null
			? { type: "stop" }
			: { type: "arm", dueAt: following, scheduledAt: following }
	const retryAt = nextTryAt(scheduledAt, nowMs)
	if (started === "failed") {
		return following === null
			? { type: "retry" }
			: retryAt < following
				? { type: "arm", dueAt: retryAt, scheduledAt }
				: next
	}
	switch (started.status) {
		case "at_capacity":
		case "starting":
			return following === null || started.retry_at_ms < following
				? { type: "arm", dueAt: started.retry_at_ms, scheduledAt }
				: next
		case "paused":
		case "archived":
		case "not_found":
			return { type: "stop" }
		case "started":
		case "duplicate":
			return following === null ? { type: "exhausted" } : next
		case "workspace_paused":
			return following === null && !started.deleting
				? { type: "arm", dueAt: retryAt, scheduledAt }
				: next
	}
}

/** The Automation a schedule alarm came due for, as its object stores it. */
export interface ScheduleTickInput {
	readonly revision?: number
	readonly automationId: string
	readonly workspaceId: string
	readonly status: AutomationConfigRecord["status"]
	readonly scheduleJson: string | null
	readonly scheduledAt: number
}

/**
 * Starts the run a schedule alarm came due for, through the same admission as any other run, and
 * says where the alarm goes next. The slot `scheduledAt` starts at most one run however often its
 * alarm is delivered.
 */
export const fireScheduleTick =
	(startRun: AutomationRunExecutorService["startRun"]) =>
	(input: ScheduleTickInput): Effect.Effect<ScheduleRearm> =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis
			const tick = scheduleTick({ ...input, nowMs })
			if (!tick.fire) {
				return { type: "stop" } as const
			}
			const started = yield* startRun({
				automation_id: AutomationId.make(input.automationId),
				workspace_id: WorkspaceId.make(input.workspaceId),
				trigger_type: "schedule",
				...(input.revision === undefined ? {} : { expectedRevision: input.revision }),
				scheduled_at: input.scheduledAt,
			}).pipe(
				Effect.catchCause((cause) =>
					Effect.as(
						Effect.logWarning("Scheduled run did not start", input.automationId, cause),
						"failed" as const,
					),
				),
			)
			return scheduleRearm({
				started,
				scheduledAt: input.scheduledAt,
				following: tick.following,
				nowMs: yield* Clock.currentTimeMillis,
			})
		})
