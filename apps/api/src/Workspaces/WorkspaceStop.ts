import { SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"

const STOP_PAGE_SIZE = 25
const UNSETTLED_RUNS = ["queued", "running", "waiting"]
/** How long after the pause a turn that began before it can take to show as running in the listing. */
export const WORKSPACE_STOP_SETTLE_MS = 5000

/** One page of a workspace stop: which listing it walks and where the last page ended. */
export const WorkspaceStopStep = Schema.Struct({
	workspace_id: WorkspaceId,
	requested_at: Schema.Int,
	not_before: Schema.Int,
	phase: Schema.Literals(["sessions", "runs"]),
	after: Schema.NullOr(Schema.Struct({ id: Schema.String, created_at: Schema.Int })),
	step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type WorkspaceStopStep = typeof WorkspaceStopStep.Type

export const firstWorkspaceStopStep = (workspace: {
	readonly id: string
	readonly stop_requested_at: number
	readonly admission_changed_at: number
}): WorkspaceStopStep => ({
	workspace_id: WorkspaceId.make(workspace.id),
	requested_at: workspace.stop_requested_at,
	not_before: workspace.admission_changed_at + WORKSPACE_STOP_SETTLE_MS,
	phase: "sessions",
	after: null,
	step: 0,
})

/**
 * Stops one page of a paused workspace's running work and returns the next page, or null once
 * every running turn is interrupted and every unsettled automation run is cancelled. Each page
 * is safe to repeat. A workspace that was resumed, erased or asked to stop again ends the walk.
 */
export const runWorkspaceStopStep = Effect.fnUntraced(function* (step: WorkspaceStopStep) {
	const tenants = yield* TenantClient
	const workspace = yield* tenants.directory.getWorkspace(step.workspace_id)
	if (
		workspace === null ||
		!workspace.paused ||
		workspace.stop_requested_at !== step.requested_at ||
		workspace.stop_completed_at !== 0
	) {
		return null
	}
	const rows = yield* tenants.forTenant(step.workspace_id).pageListingRows(
		{
			kind: step.phase === "sessions" ? "session" : "deployment_run",
			workspace_id: step.workspace_id,
			agent_id: null,
			order: "asc",
			include_archived: false,
			...(step.phase === "sessions" ? { statuses: ["running"] } : { run_statuses: UNSETTLED_RUNS }),
		},
		step.after ?? undefined,
		STOP_PAGE_SIZE,
	)
	if (step.phase === "sessions") {
		const runner = yield* SessionRunner
		yield* Effect.forEach(
			rows,
			(row) =>
				runner.sendUserInterrupt({
					session_id: SessionId.make(row.id),
					workspace_id: step.workspace_id,
				}),
			{ concurrency: 4, discard: true },
		)
	} else {
		const executor = yield* AutomationRunExecutor
		yield* Effect.forEach(rows, (row) => executor.requestCancel(row.id), {
			concurrency: 4,
			discard: true,
		})
	}
	const last = rows.at(-1)
	if (rows.length === STOP_PAGE_SIZE && last !== undefined) {
		return { ...step, after: { id: last.id, created_at: last.created_at }, step: step.step + 1 }
	}
	if (step.phase === "sessions") {
		return { ...step, phase: "runs" as const, after: null, step: step.step + 1 }
	}
	yield* tenants.directory.completeWorkspaceStop(step.workspace_id, step.requested_at)
	return null
})

/** Carries a workspace stop to its end across restarts. Without one, the request walks every page itself. */
export class WorkspaceStopContinuation extends Context.Service<
	WorkspaceStopContinuation,
	{ readonly start: (step: WorkspaceStopStep) => Effect.Effect<void> }
>()("@checkfu/api/WorkspaceStopContinuation") {}

export const stopWorkspaceInline = (first: WorkspaceStopStep) =>
	Effect.gen(function* () {
		yield* Effect.sleep(Math.max(0, first.not_before - (yield* Clock.currentTimeMillis)))
		let step: WorkspaceStopStep | null = first
		while (step !== null) {
			step = yield* runWorkspaceStopStep(step)
		}
	})

/**
 * Runs one page of a workspace stop with the request's services, for the object that carries the
 * stop. The object is built before those services are, so it reaches them through this.
 */
export class WorkspaceStopDriver extends Context.Service<
	WorkspaceStopDriver,
	{ readonly step: (step: WorkspaceStopStep) => Effect.Effect<WorkspaceStopStep | null> }
>()("@checkfu/api/WorkspaceStopDriver") {}
