import {
	INTERNAL_STATS_CURSOR_KEY,
	branchesOf,
	nodeVisitKey,
	parseAutomationStats,
	parseRunTrigger,
	parseRunOutcome,
	parseRunPosition,
	parseRunProgress,
	withEndedRun,
} from "./AutomationRunRecords.ts"
import { AutomationId } from "@checkfu/domain/Automation"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { isObjectUpdating } from "../Placement.ts"
import type { makePlatformEventDispatch } from "./AutomationPlatformEvents.ts"
import type { AutomationClientService } from "./AutomationClient.ts"
import type {
	AutomationRunExecutorService,
	StartAutomationRunInput,
} from "./AutomationRunExecutorService.ts"
import type {
	AutomationRunDetailsRecord,
	AutomationRunFinish,
	AutomationRunSettlement,
} from "./AutomationStore.ts"
import type {
	ChildRunOutcome,
	PublicRunStatus,
	StoredRunTrigger,
	StoredRunOutcome,
	StoredRunPosition,
} from "./AutomationRunRecords.ts"

const runEventType = (status: AutomationRunSettlement["public_status"]) =>
	status === "started" ? "automation_run.succeeded" : (`automation_run.${status}` as const)

interface EndedRun {
	readonly runId: string
	readonly automationId: AutomationId
	readonly workspaceId: WorkspaceId
	readonly trigger: StoredRunTrigger
	readonly createdAt: number
	readonly isInlineBranch: boolean
	readonly status: AutomationRunFinish["status"]
	readonly outcome: StoredRunOutcome
}

// Reads no other object: a path out of reach must not keep a run from ending.
const stepsKnown = (progressJson: string): ReadonlyArray<AutomationRunStep> => {
	const { steps, branch_steps = {} } = parseRunProgress(progressJson)
	return [...steps, ...branchesOf(steps).flatMap((id) => branch_steps[id] ?? [])]
}

/** Ends a run, and tells everything that follows its end. */
export const makeRunSettlement = ({
	automations,
	recordRunListing,
	publishWebhook,
	notifyParentOfSettlement,
	sendPlatformEvent,
	requestCancel,
}: {
	readonly automations: AutomationClientService
	readonly recordRunListing: (
		workspaceId: string,
		runId: string,
		automationId: string,
		createdAt: number,
		triggerType: StartAutomationRunInput["trigger_type"],
		runStatus: PublicRunStatus,
		hasError: boolean,
	) => Effect.Effect<unknown>
	readonly publishWebhook: (event: {
		readonly event_id: string
		readonly event_type: WebhookPublicationEventType
		readonly resource_type: "automation" | "automation_run"
		readonly resource_id: string
		readonly workspace_id: WorkspaceId
		readonly automation_id: string
	}) => Effect.Effect<void>
	readonly notifyParentOfSettlement: (
		runId: string,
		trigger: StoredRunTrigger,
		outcome: ChildRunOutcome,
	) => Effect.Effect<void>
	readonly sendPlatformEvent: ReturnType<typeof makePlatformEventDispatch>["sendPlatformEvent"]
	readonly requestCancel: AutomationRunExecutorService["requestCancel"]
}) => {
	const settleRunOutcome = (
		params: {
			readonly runId: string
			readonly automationId: AutomationId
			readonly workspaceId: WorkspaceId
			readonly trigger: StoredRunTrigger
			readonly createdAt: number
			readonly isInlineBranch: boolean
		},
		doStatus: AutomationRunFinish["status"],
		publicStatus: AutomationRunSettlement["public_status"],
		outcome: StoredRunOutcome,
		error: string | null,
		metaOptions?: {
			readonly steps?: ReadonlyArray<AutomationRunStep>
			readonly unrecoverableErrorType?: string
			/** the run's details, when its drive has just read them */
			readonly details?: AutomationRunDetailsRecord
		},
	) =>
		Effect.gen(function* () {
			const runStub = automations.forRun(params.runId)
			const details = metaOptions?.details ?? (yield* runStub.getDetails())
			const pos = parseRunPosition(details.position_json)
			if (!params.isInlineBranch && doStatus === "completed" && pos.session_cursors !== undefined) {
				const autoStub = automations.forAutomation(params.automationId)
				for (const [cursorKey, position] of Object.entries(pos.session_cursors)) {
					yield* autoStub.setSessionCursor(cursorKey, JSON.stringify(position))
				}
			}
			const meteredSteps = params.isInlineBranch
				? undefined
				: (metaOptions?.steps ?? stepsKnown(details.progress_json))
			const settlement: AutomationRunSettlement = {
				public_status: publicStatus,
				...(meteredSteps === undefined
					? {}
					: {
							usage: {
								steps: Math.max(1, meteredSteps.length),
								tool_calls: meteredSteps.reduce((total, step) => total + (step.tool_calls ?? 0), 0),
							},
						}),
				...(metaOptions?.unrecoverableErrorType === undefined
					? {}
					: { pause_reason: metaOptions.unrecoverableErrorType }),
			}
			const {
				session_cursors: _settled,
				session_cursor_starts: _starts,
				script_result: _applied,
				decision: _decided,
				...settledPos
			} = pos
			const ended = yield* runStub.endRun({
				status: doStatus,
				outputsJson: JSON.stringify(outcome),
				error,
				positionJson: JSON.stringify({
					...settledPos,
					active_wait: null,
					// names the children the settlement of a cancelled run still has to stop
					pending_join: publicStatus === "cancelled" ? (pos.pending_join ?? null) : null,
					active_session: null,
					active_batch: null,
					public_status: publicStatus,
				} satisfies StoredRunPosition),
				settlement,
			})
			if (ended) {
				yield* settleNow({ ...params, status: doStatus, outcome }, settlement)
			}
			return ended
		})

	// The run has ended whatever becomes of its settlement, which the run object's alarm delivers
	// again when this does not get through.
	const settleNow = (run: EndedRun, settlement: AutomationRunSettlement) =>
		deliverSettlement(run, settlement).pipe(
			Effect.andThen(automations.forRun(run.runId).settled()),
			Effect.catchDefect((defect) =>
				Effect.logWarning("Automation run not settled yet", run.runId, defect),
			),
		)

	// An object of v0.0.9 has marked the run finished by now, and its upgrade marks finished runs
	// counted, so a settlement repeated after the upgrade does not count this one again.
	const countRunV009 = (run: EndedRun, settlement: AutomationRunSettlement) =>
		Effect.gen(function* () {
			const automation = automations.forAutomation(run.automationId)
			const stats = parseAutomationStats(
				yield* automation.getPollingCursor(INTERNAL_STATS_CURSOR_KEY),
			)
			yield* automation.setPollingCursor(
				INTERNAL_STATS_CURSOR_KEY,
				JSON.stringify({
					...withEndedRun(stats, settlement),
					last_run_at: Math.max(stats.last_run_at ?? 0, run.createdAt),
				}),
			)
		})

	// Each step can be repeated: a slot is released once, and events and joins are named by the run.
	const deliverSettlement = (run: EndedRun, settlement: AutomationRunSettlement) =>
		Effect.gen(function* () {
			const { public_status: publicStatus, pause_reason: pauseReason } = settlement
			const { outcome } = run
			if (!run.isInlineBranch) {
				const autoStub = automations.forAutomation(run.automationId)
				yield* autoStub.releaseRun(run.runId, run.status)
				// A run that ended by opening its last session ends as that session's first turn does.
				if (publicStatus !== "started" && publicStatus !== "skipped") {
					yield* autoStub.recordRunEnd(run.runId, publicStatus)
				}
				yield* recordRunListing(
					run.workspaceId,
					run.runId,
					run.automationId,
					run.createdAt,
					run.trigger.trigger_type,
					publicStatus,
					publicStatus === "failed",
				)
				const eventType = runEventType(publicStatus)
				yield* publishWebhook({
					event_id: `evt_${run.runId}_${eventType.slice("automation_run.".length)}`,
					event_type: eventType,
					resource_type: "automation_run",
					resource_id: run.runId,
					workspace_id: run.workspaceId,
					automation_id: run.automationId,
				})
			}
			yield* notifyParentOfSettlement(run.runId, run.trigger, {
				status: publicStatus,
				...(outcome.result === undefined ? {} : { result: outcome.result }),
				...(outcome.error?.message === undefined ? {} : { error: outcome.error.message }),
				// An inline path fails its join with its own error, as a step of the parent would.
				...(run.isInlineBranch && outcome.error?.type !== undefined
					? { error_type: outcome.error.type }
					: {}),
				...(run.isInlineBranch && pauseReason !== undefined ? { unrecoverable: true } : {}),
			})
			// Last, so that an Automation object still on the release before this one, which cannot pause
			// itself, holds back neither the parent nor the webhooks. The run object's alarm asks again.
			if (
				!run.isInlineBranch &&
				pauseReason !== undefined &&
				(yield* automations.forAutomation(run.automationId).pauseAfterRun(run.runId, pauseReason))
			) {
				yield* publishWebhook({
					event_id: `evt_automation_${run.automationId}_paused_${run.runId}`,
					event_type: "automation.paused",
					resource_type: "automation",
					resource_id: run.automationId,
					workspace_id: run.workspaceId,
					automation_id: run.automationId,
				})
			}
			if (publicStatus === "cancelled") {
				yield* cancelChildren(run.runId)
			}
			if (!run.isInlineBranch) {
				const eventType = runEventType(publicStatus)
				// Starts the Automations that follow this run's outcome, each once per event id.
				yield* sendPlatformEvent({
					workspaceId: run.workspaceId,
					eventId: `evt_${run.runId}_${eventType}`,
					eventType,
					resourceId: run.runId,
					resourceType: "automation_run",
					occurredAt: yield* Clock.currentTimeMillis,
					automationId: run.automationId,
				})
				yield* automations
					.forAutomation(run.automationId)
					.countRun(run.runId, settlement)
					.pipe(
						Effect.catchDefect((defect) =>
							isObjectUpdating(defect) ? countRunV009(run, settlement) : Effect.die(defect),
						),
					)
			}
		})

	// Tries every child before it fails, so that one out of reach leaves no other running. The run
	// object's alarm then settles the run again.
	const cancelChildren = (runId: string): Effect.Effect<void> =>
		Effect.gen(function* () {
			const stub = automations.forRun(runId)
			const details = yield* stub.getDetails()
			const { branch_ids, in_flight, pending_join: join } = parseRunPosition(details.position_json)
			const childIds = new Set(branch_ids)
			// a fork cut before it stored its join is known by the rows of its branches alone
			if (in_flight !== undefined) {
				const forked = yield* stub.listForkBranches(nodeVisitKey(in_flight.node, in_flight.visit))
				for (const { branchId } of forked) {
					childIds.add(branchId)
				}
			}
			if (join?.kind === "parallel") {
				for (const branch of join.branches) {
					if (branch.kind !== "reused" && branch.run_id !== undefined) {
						childIds.add(branch.run_id)
					}
				}
			} else if (join !== undefined && join !== null) {
				childIds.add(join.child_run_id)
			}
			const exits = yield* Effect.forEach(childIds, (id) => Effect.exit(requestCancel(id)))
			yield* Exit.asVoidAll(exits)
		})

	const settleRun: AutomationRunExecutorService["settleRun"] = ({ runId, settlement }) =>
		Effect.gen(function* () {
			const meta = yield* automations.forRun(runId).getRun()
			const trigger = meta === null ? null : parseRunTrigger(meta.triggerJson)
			const outcome = meta === null ? null : parseRunOutcome(meta.outputsJson)
			if (
				meta === null ||
				trigger === null ||
				outcome === null ||
				(meta.status !== "completed" && meta.status !== "failed" && meta.status !== "cancelled")
			) {
				return
			}
			yield* deliverSettlement(
				{
					runId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					trigger,
					createdAt: meta.createdAt,
					isInlineBranch: trigger.is_inline_branch === true || runId.startsWith("wfbranch_"),
					status: meta.status,
					outcome,
				},
				settlement,
			)
		})

	return { settleRunOutcome, settleRun }
}
