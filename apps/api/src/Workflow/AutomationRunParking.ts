import { isBranchSetUp } from "./AutomationRunDrive.ts"
import type {
	AutomationRunExecutorService,
	StartAutomationRunInput,
	StartAutomationRunResult,
	StartRunInternalExtra,
} from "./AutomationRunExecutorService.ts"
import { sha256Hex } from "../Sha256Hex.ts"
import { WORKFLOW_PARKED, workflowForkBranchId, workflowForkId } from "@checkfu/domain/Automation"
import type { AutomationEffects, WorkflowParked } from "@checkfu/domain/Automation"
import { MAX_AUTOMATION_CHILD_DEPTH } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import type * as Schema from "effect/Schema"
import type { AutomationClientService } from "./AutomationClient.ts"
import type { AutomationRunDetailsRecord } from "./AutomationStore.ts"
import { inlineWorkflowRunId, nodeVisitKey, parseRunPosition } from "./AutomationRunRecords.ts"
import type {
	StoredRunTrigger,
	StoredActiveWait,
	StoredPendingJoin,
	StoredPendingParallelBranch,
	StoredEachChildPriorItem,
	StoredRunPosition,
	StoredRunProgress,
} from "./AutomationRunRecords.ts"
import type { ExecuteGraphRunParams, RunDrive } from "./AutomationRunDrive.ts"

const childStartFailure = (
	automationId: string,
	status: Exclude<StartAutomationRunResult["status"], "started">,
) => {
	const child = `Child automation ${automationId}`
	const message = () => {
		switch (status) {
			case "archived":
				return `${child} is archived. Choose another one in this step, then rerun.`
			case "not_found":
				return `${child} no longer exists. Choose another one in this step, then rerun.`
			case "workspace_paused":
				return `${child} could not be started because the workspace is paused. Rerun after it resumes.`
			case "paused":
			case "at_capacity":
			case "starting":
			case "duplicate":
				return `${child} could not be started now. Rerun to try again.`
		}
	}
	return { error_type: "workflow_child_unavailable", message: message(), unrecoverable: false }
}

/** The steps a run parks on: a wait, a child automation, and the branches of a fork. */
export const makeParkingSteps =
	({
		automations,
		nextUuid,
		tellWait,
		startChildRun,
		startInlineBranch,
		resumeAfterWait,
	}: {
		readonly automations: AutomationClientService
		readonly nextUuid: () => Effect.Effect<string>
		readonly tellWait: (run: ExecuteGraphRunParams, waitId: string) => Effect.Effect<void>
		/** Makes the child's run; `forkWork` starts it, once its parent has stored what it waits for. */
		readonly startChildRun: (
			input: StartAutomationRunInput,
			extra: StartRunInternalExtra,
		) => Effect.Effect<
			| {
					readonly status: "started"
					readonly run_id: string
					readonly forkWork: () => Effect.Effect<void>
			  }
			| { readonly status: Exclude<StartAutomationRunResult["status"], "started"> }
		>
		readonly startInlineBranch: (branch: ExecuteGraphRunParams) => Effect.Effect<void>
		readonly resumeAfterWait: AutomationRunExecutorService["resumeAfterWait"]
	}) =>
	({
		params,
		runStub,
		existingDetails,
		executionDeadline,
		childBudget,
		drive: { recordedSteps, persistedInheritedSteps, progress, patchPosition, markInFlight },
	}: {
		readonly params: ExecuteGraphRunParams
		readonly runStub: ReturnType<AutomationClientService["forRun"]>
		readonly existingDetails: AutomationRunDetailsRecord
		readonly executionDeadline: number
		readonly childBudget: Pick<StartRunInternalExtra, "parent_budget_run_id">
		readonly drive: RunDrive
	}): Pick<AutomationEffects<never>, "wait" | "child" | "parallelFork"> => ({
		wait: (id, request, visit, waitCtx) =>
			Effect.gen(function* () {
				if (
					!progress.consumedResumedWait &&
					params.resumedWait !== undefined &&
					params.resumedWait.node === id &&
					params.resumedWait.visit === visit
				) {
					progress.consumedResumedWait = true
					return params.resumedWait.resolution
				}
				const nowMs = yield* Clock.currentTimeMillis
				const waitId = nodeVisitKey(id, visit)
				const deadlineAt = Math.min(nowMs + request.seconds * 1000, executionDeadline)
				const token = request.kind === "signal" ? yield* nextUuid() : undefined
				const activeWait: StoredActiveWait = {
					wait_id: waitId,
					node: id,
					kind: request.kind,
					...(visit === 1 ? {} : { visit }),
					message: request.message,
					deadline_at: deadlineAt,
					...(token === undefined ? {} : { token }),
					started_at: waitCtx?.startedAt ?? nowMs,
					...(waitCtx?.guard === undefined ? {} : { guard: waitCtx.guard }),
				}
				yield* patchPosition((cur) => ({
					...cur,
					public_status: "waiting",
					active_wait: activeWait,
					in_flight: { node: id, visit, since: nowMs },
				}))
				yield* runStub.openWait({
					waitId,
					nodeId: id,
					kind: request.kind,
					deadlineAt,
					announce: !params.isInlineBranch,
				})
				if (!params.isInlineBranch) {
					yield* tellWait(params, waitId)
				}
				progress.parkedForWait = true
				return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
			}),
		child: (id, request, _position, mode, childCtx) =>
			Effect.gen(function* () {
				const nodeName = childCtx?.node ?? id
				const visitNum = childCtx?.visit ?? 1
				if (
					mode === undefined &&
					!progress.consumedResumedChild &&
					params.resumedChild !== undefined &&
					params.resumedChild.node === nodeName &&
					params.resumedChild.visit === visitNum
				) {
					progress.consumedResumedChild = true
					return { join: Effect.fromResult(params.resumedChild.result) }
				}
				yield* markInFlight
				const ancestors = [...(params.trigger.ancestors ?? []), params.automationId]
				if (
					ancestors.length > MAX_AUTOMATION_CHILD_DEPTH ||
					ancestors.includes(request.automation_id)
				) {
					return yield* Effect.fail({
						error_type: "workflow_child_cycle_or_depth",
						message: "The child automation would repeat an ancestor or exceed the nesting limit.",
						unrecoverable: false,
					})
				}
				const nowMs = yield* Clock.currentTimeMillis
				const startedAt = childCtx?.startedAt ?? nowMs
				const childDeadlineAt = Math.min(nowMs + request.timeout * 1000, executionDeadline)
				const joinKind = mode === "iterate" ? ("each_child" as const) : ("child" as const)
				const waitId =
					mode === "iterate"
						? `${nodeVisitKey(nodeName, visitNum)}/${childCtx?.itemIndex ?? 0}`
						: nodeVisitKey(nodeName, visitNum)
				const prepared = yield* startChildRun(
					{
						automation_id: request.automation_id,
						workspace_id: params.workspaceId,
						trigger_type: "manual",
						slot_id: `child:${params.runId}/${waitId}`,
						delivery: { source: "manual", body: request.body },
					},
					{
						parent_run_id: params.runId,
						parent_wait_id: waitId,
						parent_join_kind: joinKind,
						ancestors,
						...childBudget,
					},
				)
				if (prepared.status !== "started") {
					return yield* Effect.fail(childStartFailure(request.automation_id, prepared.status))
				}
				const childRunId = prepared.run_id
				const pendingJoin: StoredPendingJoin =
					joinKind === "each_child"
						? {
								kind: "each_child",
								wait_id: waitId,
								node: nodeName,
								visit: visitNum,
								started_at: startedAt,
								item_index: childCtx?.itemIndex ?? 0,
								child_run_id: childRunId,
								deadline_at: childDeadlineAt,
								prior_items: (childCtx?.priorItems ?? []).map((item): StoredEachChildPriorItem =>
									Result.isSuccess(item)
										? { ok: true, output: item.success.output }
										: {
												ok: false,
												error_type: item.failure.error_type,
												message: item.failure.message,
												unrecoverable: item.failure.unrecoverable,
											},
								),
							}
						: {
								kind: "child",
								wait_id: waitId,
								node: nodeName,
								visit: visitNum,
								started_at: startedAt,
								child_run_id: childRunId,
								deadline_at: childDeadlineAt,
							}
				yield* patchPosition((cur) => ({
					...cur,
					public_status: "running",
					pending_join: pendingJoin,
				}))
				yield* runStub.openWait({
					waitId,
					nodeId: nodeName,
					kind: joinKind,
					deadlineAt: childDeadlineAt,
				})
				yield* prepared.forkWork()
				progress.parkedForWait = true
				return { join: Effect.succeed({ [WORKFLOW_PARKED]: true } satisfies WorkflowParked) }
			}),
		parallelFork: (forkInput) =>
			Effect.gen(function* () {
				if (
					!progress.consumedResumedParallel &&
					params.resumedParallel !== undefined &&
					params.resumedParallel.node === forkInput.node &&
					params.resumedParallel.visit === forkInput.visit
				) {
					progress.consumedResumedParallel = true
					return params.resumedParallel.branches
				}
				yield* markInFlight
				const nowMs = yield* Clock.currentTimeMillis
				const forkWaitId = nodeVisitKey(forkInput.node, forkInput.visit)
				const storedBranches: Array<StoredPendingParallelBranch> = []
				const inlineBranchIds: Array<string> = []
				// A cut drive may have forked before: its branches have alarms of their own.
				const forkedBefore = new Set(
					(yield* runStub.listForkBranches(forkWaitId)).map((row) => row.branchId),
				)
				const deferredForks: Array<() => Effect.Effect<void>> = []
				const immediateResults: Array<{
					readonly name: string
					readonly result: Result.Result<
						Schema.Json,
						{
							readonly error_type: string
							readonly message: string
							readonly unrecoverable: boolean
						}
					>
					readonly branch_id?: string
				}> = []

				for (const branch of forkInput.branches) {
					if (branch.reused !== undefined) {
						storedBranches.push({
							name: branch.name,
							kind: "reused",
							...(branch.reused.branch_id === undefined ? {} : { run_id: branch.reused.branch_id }),
							reused_output: branch.reused.output,
						})
						immediateResults.push({
							name: branch.name,
							...(branch.reused.branch_id === undefined
								? {}
								: { branch_id: branch.reused.branch_id }),
							result: Result.succeed(branch.reused.output),
						})
						continue
					}
					if ("start" in branch.spec) {
						// a branch that failed in the run this one resumes goes on at the step it failed at
						const source =
							progress.sourceFork?.key === forkWaitId
								? progress.sourceFork.failed.get(branch.name)
								: undefined
						const failedAt = source?.steps.at(-1)
						const resumesBranch = failedAt?.exit === "error"
						const branchStart = resumesBranch ? failedAt.node : branch.spec.start
						const branchPriorSteps = resumesBranch ? source?.steps.slice(0, -1) : undefined
						const childRecoverySourceRunId =
							resumesBranch && failedAt.type === "parallel" ? source?.run_id : undefined
						const forkId = workflowForkId(params.runId, forkInput.position)
						const hash = yield* Effect.promise(() =>
							sha256Hex(workflowForkBranchId(forkId, branch.index)),
						)
						const branchRunId = inlineWorkflowRunId(hash)
						yield* runStub.openForkBranch(branchRunId, forkWaitId)
						inlineBranchIds.push(branchRunId)
						const branchStub = automations.forRun(branchRunId)
						const branchNow = yield* Clock.currentTimeMillis
						const { fork_source_run_id: _parents, ...parentTrigger } = params.trigger
						const branchTrigger: StoredRunTrigger = {
							...parentTrigger,
							...(childRecoverySourceRunId === undefined
								? {}
								: { fork_source_run_id: childRecoverySourceRunId }),
							parent_run_id: params.runId,
							parent_wait_id: forkWaitId,
							parent_fork_node: forkWaitId,
							parent_branch_name: branch.name,
							parent_join_kind: "parallel",
							is_inline_branch: true,
							root_run_id: params.rootRunId,
							start_node: branchStart,
						}
						const branchInputs = [...(persistedInheritedSteps ?? []), ...recordedSteps]
						const branchMeta = yield* branchStub.initRun({
							runId: branchRunId,
							automationId: params.automationId,
							tenantId: params.workspaceId,
							triggerJson: JSON.stringify(branchTrigger),
							graphJson: params.graphJson,
						})
						storedBranches.push({
							name: branch.name,
							kind: "inline",
							run_id: branchRunId,
							deadline_at: executionDeadline,
						})
						if (
							branchMeta.status !== "running" ||
							(forkedBefore.has(branchRunId) &&
								isBranchSetUp(parseRunPosition((yield* branchStub.getDetails()).position_json)))
						) {
							continue
						}
						yield* branchStub.patchDetails({
							automation_version: params.details.revision,
							trigger_type: params.trigger.trigger_type,
							delivery_body: existingDetails.delivery_body,
							delivery_sealed: false,
							delivery_erased: false,
							cancel_requested: false,
							position_json: JSON.stringify({
								public_status: "running",
								execution_deadline: executionDeadline,
							} satisfies StoredRunPosition),
							progress_json: JSON.stringify({
								steps: branchPriorSteps ?? [],
								...(branchPriorSteps === undefined ? {} : { next: branchStart }),
								...(branchInputs.length === 0 ? {} : { inherited_steps: branchInputs }),
							} satisfies StoredRunProgress),
						})
						const branchParams: ExecuteGraphRunParams = {
							runId: branchRunId,
							rootRunId: params.rootRunId,
							automationId: params.automationId,
							workspaceId: params.workspaceId,
							config: params.config,
							details: params.details,
							trigger: branchTrigger,
							graphJson: params.graphJson,
							createdAt: branchNow,
							isInlineBranch: true,
							branchStart,
							...(childRecoverySourceRunId === undefined
								? {}
								: { recoverySourceRunId: childRecoverySourceRunId }),
						}
						deferredForks.push(() => startInlineBranch(branchParams))
						continue
					}
					if (branch.childError !== undefined) {
						storedBranches.push({
							name: branch.name,
							kind: "child",
							start_error: branch.childError,
						})
						immediateResults.push({
							name: branch.name,
							result: Result.fail(branch.childError),
						})
						continue
					}
					const childRequest = branch.childRequest
					if (childRequest === undefined) {
						const unavailable = {
							error_type: "workflow_child_unavailable",
							message: "The child automation could not be started.",
							unrecoverable: false,
						}
						storedBranches.push({
							name: branch.name,
							kind: "child",
							start_error: unavailable,
						})
						immediateResults.push({
							name: branch.name,
							result: Result.fail(unavailable),
						})
						continue
					}
					const ancestors = [...(params.trigger.ancestors ?? []), params.automationId]
					if (
						ancestors.length > MAX_AUTOMATION_CHILD_DEPTH ||
						ancestors.includes(childRequest.automation_id)
					) {
						const cycleErr = {
							error_type: "workflow_child_cycle_or_depth",
							message: "The child automation would repeat an ancestor or exceed the nesting limit.",
							unrecoverable: false,
						}
						storedBranches.push({
							name: branch.name,
							kind: "child",
							start_error: cycleErr,
						})
						immediateResults.push({
							name: branch.name,
							result: Result.fail(cycleErr),
						})
						continue
					}
					const prepared = yield* startChildRun(
						{
							automation_id: childRequest.automation_id,
							workspace_id: params.workspaceId,
							trigger_type: "manual",
							slot_id: `child:${params.runId}/${forkWaitId}/${branch.name}`,
							delivery: { source: "manual", body: childRequest.body },
						},
						{
							parent_run_id: params.runId,
							parent_wait_id: forkWaitId,
							parent_fork_node: forkWaitId,
							parent_branch_name: branch.name,
							parent_join_kind: "parallel",
							ancestors,
							...childBudget,
						},
					)
					if (prepared.status !== "started") {
						const startErr = childStartFailure(childRequest.automation_id, prepared.status)
						storedBranches.push({
							name: branch.name,
							kind: "child",
							start_error: startErr,
						})
						immediateResults.push({
							name: branch.name,
							result: Result.fail(startErr),
						})
						continue
					}
					yield* runStub.openForkBranch(prepared.run_id, forkWaitId)
					deferredForks.push(prepared.forkWork)
					storedBranches.push({
						name: branch.name,
						kind: "child",
						run_id: prepared.run_id,
						deadline_at: Math.min(nowMs + childRequest.timeout * 1000, executionDeadline),
					})
				}

				if (deferredForks.length === 0 && inlineBranchIds.length === 0) {
					return immediateResults
				}

				const earliestDeadline = storedBranches.reduce(
					(min, b) =>
						b.deadline_at !== undefined && b.run_id !== undefined && b.kind !== "reused"
							? Math.min(min, b.deadline_at)
							: min,
					executionDeadline,
				)
				const pendingJoin: StoredPendingJoin = {
					kind: "parallel",
					wait_id: forkWaitId,
					fork_node_id: forkWaitId,
					node: forkInput.node,
					visit: forkInput.visit,
					started_at: forkInput.startedAt,
					timeout_round: 0,
					branches: storedBranches,
				}
				yield* patchPosition((cur) => ({
					...cur,
					public_status: "running",
					pending_join: pendingJoin,
					...(inlineBranchIds.length === 0
						? {}
						: { branch_ids: [...new Set([...(cur.branch_ids ?? []), ...inlineBranchIds])] }),
				}))
				yield* runStub.openWait({
					waitId: forkWaitId,
					nodeId: forkInput.node,
					kind: "parallel",
					deadlineAt: earliestDeadline,
				})
				// Branches that all ended before the wait was open found nothing to answer.
				const joined =
					forkedBefore.size > 0 &&
					(yield* runStub.listForkBranches(forkWaitId)).every((row) => row.status !== "running")
				if (
					joined &&
					(yield* runStub.resolveWait(forkWaitId, JSON.stringify({ resolution: "settled" })))
				) {
					yield* resumeAfterWait({
						runId: params.runId,
						waitId: forkWaitId,
						resolution: "settled",
						timedOut: false,
					})
				}
				for (const startBranch of deferredForks) {
					yield* startBranch()
				}
				progress.parkedForWait = true
				return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
			}),
	})
