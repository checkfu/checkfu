import {
	AutomationRunDeadline,
	workflowRunDeadlineSeconds,
	sessionIdOfNextRun,
} from "@checkfu/domain/Automation"
import type { AutomationDelivery } from "@checkfu/domain/Automation"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { isObjectUpdating } from "../Placement.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type { AutomationClientService, AutomationStub } from "./AutomationClient.ts"
import type {
	StartAutomationRunInput,
	StartAutomationRunResult,
	StartRunInternalExtra,
} from "./AutomationRunExecutorService.ts"
import { ADMISSION_CHECK_INTERVAL_MS, deterministicScheduleSlotId } from "./AutomationStore.ts"
import type { RunDetailsPatch } from "./AutomationStore.ts"
import { detailsAtStart, parseRunTrigger } from "./AutomationRunRecords.ts"
import type {
	PublicRunStatus,
	StoredRunTrigger,
	StoredRunPosition,
	StoredRunProgress,
	StoredRunRecoveryMeta,
} from "./AutomationRunRecords.ts"
import type { ExecuteGraphRunParams } from "./AutomationRunDrive.ts"

const runDeliveryFromInput = (input: StartAutomationRunInput): AutomationDelivery | undefined => {
	if (input.delivery !== undefined) {
		return input.delivery
	}
	if (input.trigger_payload === undefined) {
		return undefined
	}
	const body =
		typeof input.trigger_payload === "string"
			? input.trigger_payload
			: JSON.stringify(input.trigger_payload)
	const source =
		input.trigger_type === "webhook"
			? "webhook"
			: input.trigger_type === "mcp"
				? "mcp"
				: input.trigger_type === "poll"
					? "poll"
					: input.trigger_type === "platform"
						? "platform"
						: "manual"
	return { source, body }
}

type PreparedStartRunResult =
	| Exclude<StartAutomationRunResult, { readonly status: "started" }>
	| {
			readonly status: "started"
			readonly run_id: string
			readonly run_number: number
			readonly forkWork: () => Effect.Effect<void>
	  }

const DELETING: ReadonlySet<string> = new Set(["erasing", "erased"])

/** Admits a run and makes its run object; `forkWork` then sets it going. */
export const makeRunStart = ({
	automations,
	tenants,
	nextUuid,
	syncRunListing,
	driveInBackground,
}: {
	readonly automations: AutomationClientService
	readonly tenants: TenantClientService
	readonly nextUuid: () => Effect.Effect<string>
	readonly syncRunListing: (
		workspaceId: string,
		runId: string,
		automationId: string,
		createdAt: number,
		triggerType: StartAutomationRunInput["trigger_type"],
		runStatus: PublicRunStatus,
		hasError: boolean,
	) => Effect.Effect<unknown>
	readonly driveInBackground: (params: ExecuteGraphRunParams) => Effect.Effect<unknown>
}) => {
	// A start cut between its admission and its run object leaves a slot that nothing gives back. An
	// automation object still on the release before this one names no runs to check.
	const releaseEndedRuns = (
		autoStub: AutomationStub,
		runIds: ReadonlyArray<string> | undefined = [],
	) =>
		Effect.map(
			Effect.forEach(
				runIds,
				(runId) =>
					Effect.gen(function* () {
						const meta = yield* automations.forRun(runId).getRun()
						return meta === null
							? yield* autoStub.releaseRun(runId, "unstarted")
							: meta.status === "running" || meta.status === "waiting"
								? false
								: yield* autoStub.releaseRun(runId, meta.status)
					}),
				{ concurrency: 8 },
			),
			(released) => released.includes(true),
		)

	return (
		input: StartAutomationRunInput,
		extra?: StartRunInternalExtra,
	): Effect.Effect<PreparedStartRunResult> => {
		const autoStub = automations.forAutomation(input.automation_id)
		// initRun may commit before its reply is lost. Check the run before giving its slot back.
		let pendingRunId: string | undefined
		return Effect.gen(function* () {
			const { config, details: current } = yield* autoStub.getRecord([]).pipe(
				Effect.catchDefect((defect) => {
					if (!isObjectUpdating(defect) || defect.method !== "getRecord") {
						return Effect.die(defect)
					}
					// The previous release wrote config, details and the published version in separate calls.
					return Effect.gen(function* () {
						const before = yield* autoStub.getConfig()
						const details = yield* autoStub.getDetails()
						const config = yield* autoStub.getConfig()
						if (config === null || config.tenantId !== input.workspace_id) {
							return { config, details }
						}
						const published = yield* autoStub.getVersion(details.revision)
						if (
							before?.version !== config.version ||
							published === null ||
							published.name !== config.name ||
							published.graph_json !== config.graphJson
						) {
							return yield* Effect.die(defect)
						}
						return { config, details: { ...details, ...published } }
					})
				}),
			)
			if (config === null || config.tenantId !== input.workspace_id) {
				return { status: "not_found" as const }
			}
			const scheduledAt = input.scheduled_at
			const slotId =
				scheduledAt === undefined
					? (input.slot_id ?? null)
					: deterministicScheduleSlotId(input.automation_id, scheduledAt)
			// An existing run still answers its own slot after publication or a pause.
			const existing = Effect.gen(function* () {
				const held = slotId === null ? null : yield* autoStub.runOfSlot(slotId)
				return held !== null && (yield* automations.forRun(held).getRun()) !== null
					? { status: "duplicate" as const, run_id: held }
					: undefined
			})
			const changed = Effect.gen(function* () {
				return (
					(yield* existing) ?? {
						status: "starting" as const,
						revisionChanged: true as const,
						retry_at_ms: (yield* Clock.currentTimeMillis) + 5000,
					}
				)
			})
			if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
				return yield* changed
			}
			const allowPaused = input.trigger_type === "manual" || input.trigger_type === "replay"
			const refusal =
				config.status === "archived"
					? { status: "archived" as const }
					: config.status === "paused" && !allowPaused
						? { status: "paused" as const }
						: (yield* tenants.workspacePaused(input.workspace_id))
							? {
									status: "workspace_paused" as const,
									deleting: DELETING.has(
										(yield* tenants.directory.getWorkspace(input.workspace_id))?.status ?? "erased",
									),
								}
							: undefined
			if (refusal !== undefined) {
				return (yield* existing) ?? refusal
			}
			const source = extra?.source
			const saved = source === undefined ? current : detailsAtStart(current, source.trigger)
			const pin = saved.agent_profile
				? (yield* tenants
						.forTenant(input.workspace_id)
						.agentProfiles(input.workspace_id, saved.agent_id, saved.agent_profile))[0]
				: undefined
			const details = saved.agent_profile ? { ...saved, agent_version: pin?.version ?? 0 } : saved
			const nowMs = yield* Clock.currentTimeMillis
			if (input.run_id !== undefined) {
				const existingRun = yield* automations.forRun(input.run_id).getRun()
				if (existingRun !== null) {
					return { status: "duplicate" as const, run_id: input.run_id }
				}
			}
			const attempt =
				input.trigger_type === "platform" && input.slot_id !== null && input.slot_id !== undefined
					? (input.platformAttempt ?? (yield* nextUuid()))
					: undefined
			const request = {
				...(input.expectedRevision === undefined
					? {}
					: { expectedRevision: input.expectedRevision }),
				...(attempt === undefined ? {} : { platformAttempt: attempt }),
				...(input.run_id === undefined ? {} : { runId: input.run_id }),
				slotId,
				...(allowPaused ? { allowPaused: true } : {}),
			}
			const admit = autoStub.admitRun(request)
			// A lost response can only reclaim this attempt’s own admission.
			const admitOnce = attempt === undefined ? admit : admit.pipe(Effect.catchDefect(() => admit))
			let admission = yield* admitOnce
			if (
				!admission.admitted &&
				admission.reason === "at_capacity" &&
				(yield* releaseEndedRuns(autoStub, admission.unchecked))
			) {
				admission = yield* admitOnce
			}
			// The run that holds the slot may not exist: its start is still making it, or was cut.
			if (
				!admission.admitted &&
				admission.reason === "duplicate" &&
				admission.admittedAt !== undefined &&
				(yield* automations.forRun(admission.runId).getRun()) === null
			) {
				// only its parent starts a child, so a start that is not this one was cut
				if (
					extra?.parent_run_id !== undefined ||
					nowMs - admission.admittedAt >= ADMISSION_CHECK_INTERVAL_MS
				) {
					admission = yield* autoStub.admitRun({ ...request, cutAdmittedAt: admission.admittedAt })
				}
				if (!admission.admitted && admission.reason === "duplicate") {
					return { status: "starting" as const, retry_at_ms: nowMs + 5000 }
				}
			}
			if (!admission.admitted) {
				if (admission.reason === "changed") {
					return yield* changed
				}
				if (admission.reason === "paused") {
					return { status: "paused" as const }
				}
				if (admission.reason === "duplicate") {
					return { status: "duplicate" as const, run_id: admission.runId }
				}
				return { status: "at_capacity" as const, retry_at_ms: nowMs + 5000 }
			}
			const runId = admission.runId
			if (
				(input.platformAttempt !== undefined || admission.restarted === true) &&
				(yield* automations.forRun(runId).getRun()) !== null
			) {
				return { status: "duplicate" as const, run_id: runId }
			}
			pendingRunId = runId
			const runNumber = admission.runNumber ?? details.runs_count + 1

			let sourceDelivery = runDeliveryFromInput(input)
			const priorSteps = extra?.priorSteps
			let rerunOf = extra?.rerun_of
			const graphJson = source?.graphJson ?? config.graphJson
			const { revision } = details

			if (input.resume_from_run_id !== undefined) {
				const sourceStub = automations.forRun(input.resume_from_run_id)
				const sourceMeta = yield* sourceStub.getRun()
				const sourceDetails = yield* sourceStub.getDetails()
				if (sourceMeta !== null) {
					const sourceTrigger = parseRunTrigger(sourceMeta.triggerJson)
					if (sourceTrigger !== null) {
						if (extra?.recovery === undefined) {
							rerunOf ??= sourceTrigger.run
						}
						if (
							sourceDelivery === undefined &&
							!sourceDetails.delivery_erased &&
							sourceTrigger.delivery !== undefined
						) {
							sourceDelivery = sourceTrigger.delivery
						}
					}
				}
			}

			if (admission.runNumber === undefined) {
				yield* autoStub.patchDetails({ runs_count: runNumber })
			}

			const sessionId = sessionIdOfNextRun(input.automation_id, runNumber - 1)
			const storedTrigger: StoredRunTrigger = {
				run: runNumber,
				automation_name: config.name,
				automation_revision: revision,
				trigger_type: input.trigger_type,
				scheduled_at:
					extra?.scheduled_at ?? scheduledAt ?? (input.trigger_type === "schedule" ? nowMs : null),
				...(sourceDelivery === undefined ? {} : { delivery: sourceDelivery }),
				...(input.trigger_payload === undefined ? {} : { trigger_payload: input.trigger_payload }),
				session_id: sessionId,
				agent_id: details.agent_id === "" ? null : details.agent_id,
				agent_version: details.agent_version > 0 ? details.agent_version : null,
				environment_id: details.environment_id === "" ? null : details.environment_id,
				text: details.text === "" ? null : details.text,
				...(details.session_inputs_json !== "" && details.session_inputs_json !== "{}"
					? { session_inputs: details.session_inputs_json }
					: {}),
				...(rerunOf === undefined ? {} : { rerun_of: rerunOf }),
				...(extra?.parent_run_id === undefined ? {} : { parent_run_id: extra.parent_run_id }),
				...(extra?.parent_wait_id === undefined ? {} : { parent_wait_id: extra.parent_wait_id }),
				...(extra?.parent_fork_node === undefined
					? {}
					: { parent_fork_node: extra.parent_fork_node }),
				...(extra?.parent_branch_name === undefined
					? {}
					: { parent_branch_name: extra.parent_branch_name }),
				...(extra?.parent_join_kind === undefined
					? {}
					: { parent_join_kind: extra.parent_join_kind }),
				...(extra?.ancestors === undefined ? {} : { ancestors: extra.ancestors }),
				...(extra?.parent_budget_run_id === undefined
					? {}
					: { parent_budget_run_id: extra.parent_budget_run_id }),
				...(input.start_node === undefined ? {} : { start_node: input.start_node }),
				...(input.done_items === undefined ? {} : { done_items: input.done_items }),
				...(extra?.recovery === undefined ? {} : { recovery: extra.recovery }),
				...(input.platform_origin === undefined ? {} : { platform_origin: input.platform_origin }),
			}

			const runStub = automations.forRun(runId)
			const normalDeadline = yield* AutomationRunDeadline
			const deadlineSeconds = workflowRunDeadlineSeconds(graphJson || undefined, normalDeadline)
			const runDetails = {
				automation_version: revision,
				trigger_type: input.trigger_type,
				delivery_body: sourceDelivery === undefined ? null : JSON.stringify(sourceDelivery),
				delivery_sealed: false,
				delivery_erased: false,
				cancel_requested: false,
				position_json: JSON.stringify({
					public_status: "queued",
					execution_deadline: nowMs + deadlineSeconds * 1000,
				} satisfies StoredRunPosition),
				progress_json: JSON.stringify({
					steps: [],
					...(priorSteps === undefined || priorSteps.length === 0
						? {}
						: { inherited_steps: priorSteps }),
				} satisfies StoredRunProgress),
				...(input.resume_from_run_id === undefined
					? {}
					: {
							recovery_json: JSON.stringify({
								source_run_id: input.resume_from_run_id,
							} satisfies StoredRunRecoveryMeta),
						}),
			} satisfies RunDetailsPatch
			const meta = yield* runStub.initRun({
				runId,
				automationId: input.automation_id,
				tenantId: input.workspace_id,
				triggerJson: JSON.stringify(storedTrigger),
				graphJson,
				details: runDetails,
			})
			pendingRunId = undefined
			if (meta.detailsStored !== true) {
				yield* runStub.patchDetails(runDetails)
			}
			yield* syncRunListing(
				input.workspace_id,
				runId,
				input.automation_id,
				meta.createdAt,
				input.trigger_type,
				"queued",
				false,
			)

			const drive: ExecuteGraphRunParams = {
				runId,
				rootRunId: runId,
				automationId: input.automation_id,
				workspaceId: input.workspace_id,
				config,
				details,
				trigger: storedTrigger,
				graphJson,
				createdAt: meta.createdAt,
				isInlineBranch: false,
				...(extra?.recovery?.branch === undefined
					? {}
					: { recoverySourceRunId: extra.recovery.run_id }),
			}

			// A plain start rings its run object's alarm, which drives the run in pieces; a run its
			// object cannot drive so is driven here.
			const forkWork = () =>
				Effect.gen(function* () {
					if (
						priorSteps === undefined &&
						extra?.recovery === undefined &&
						(yield* automations.forRun(runId).armDrive(0))
					) {
						return
					}
					yield* driveInBackground(drive)
				})

			return { status: "started" as const, run_id: runId, run_number: runNumber, forkWork }
		}).pipe(
			Effect.onError(() =>
				pendingRunId === undefined
					? Effect.void
					: Effect.ignoreCause(releaseEndedRuns(autoStub, [pendingRunId])),
			),
		)
	}
}
