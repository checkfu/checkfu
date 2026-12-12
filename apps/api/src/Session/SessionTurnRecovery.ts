import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "./SessionState.ts"
import type { SessionCoreState } from "./SessionState.ts"

const RECOVERY_JOB_ID = "session:turn-recovery"

/** Alarm job kind that recovers a running turn whose runner stopped reporting. */
export const RECOVERY_JOB_KIND = "session_recovery_tick"

/**
 * Keeps one recovery job due `RECOVERY_TICK_INTERVAL_MS` from now while a turn runs, and none
 * otherwise. The Session object moves its alarm later each time a live runner reports, so the
 * job runs only after the runner has gone quiet.
 */
export const syncTurnRecoveryAlarm = async (
	alarms: Pick<ReturnType<typeof makeAlarmJobs>, "schedule" | "cancel">,
	status: SessionCoreState["status"],
	nowMs: number,
): Promise<void> => {
	if (status === "running") {
		await alarms.schedule({
			jobId: RECOVERY_JOB_ID,
			kind: RECOVERY_JOB_KIND,
			dueAt: nowMs + RECOVERY_TICK_INTERVAL_MS,
			policy: "retry",
		})
		return
	}
	await alarms.cancel(RECOVERY_JOB_ID)
}

type RecoverTurn = (sessionId: string, workspaceId: string) => Effect.Effect<void>

/**
 * Joins the Session object's recovery alarm to the runner. The runner is built from the object's
 * client, so the object cannot require the runner: the runner registers itself here instead.
 */
export class SessionTurnRecovery extends Context.Service<
	SessionTurnRecovery,
	{
		readonly register: (recover: RecoverTurn) => void
		readonly recover: RecoverTurn
	}
>()("@checkfu/api/Session/SessionTurnRecovery") {}

/** One registration slot per isolate, shared by the Session object and the runner. */
export const SessionTurnRecoveryLive = Layer.sync(SessionTurnRecovery, () => {
	let registered: RecoverTurn | undefined
	return {
		register: (recover) => {
			registered = recover
		},
		recover: (sessionId, workspaceId) => registered?.(sessionId, workspaceId) ?? Effect.void,
	}
})
