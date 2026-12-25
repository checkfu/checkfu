import { sha256Hex } from "../Sha256Hex.ts"
import { WORKFLOW_PARKED, workflowForkBranchId, workflowForkId } from "@checkfu/domain/Automation"
import type { AutomationEffects, WorkflowParked } from "@checkfu/domain/Automation"
import { MAX_AUTOMATION_CHILD_DEPTH } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import type * as Schema from "effect/Schema"
import type { AutomationClientService } from "./AutomationClient.ts"
import type {
	StartAutomationRunInput,
	StartAutomationRunResult,
	StartRunInternalExtra,
} from "./AutomationRunExecutorService.ts"
import type { AutomationRunDetailsRecord } from "./AutomationStore.ts"
import {
	inlineWorkflowRunId,
	nodeVisitKey,
	parseRunOutcome,
	parseRunProgress,
} from "./AutomationRunRecords.ts"
import type {
	StoredRunRecoverySource,
	StoredRunTrigger,
	StoredActiveWait,
	StoredPendingJoin,
	StoredPendingParallelBranch,
	StoredEachChildPriorItem,
	StoredRunPosition,
	StoredRunProgress,
} from "./AutomationRunRecords.ts"
import type { ExecuteGraphRunParams, RunDrive } from "./AutomationRunDrive.ts"

/** The steps a run parks on: a wait, a child automation, and the branches of a fork. */
export const makeParkingSteps =
	({
		automations,
		nextUuid,
		announceWaiting,
		startChildRun,
		startInlineBranch,
	}: {
		readonly automations: AutomationClientService
		readonly nextUuid: () => Effect.Effect<string>
		readonly announceWaiting: (params: ExecuteGraphRunParams, waitId: string) => Effect.Effect<void>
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
	}) =>
	({
		params,
		runStub,
		existingDetails,
		executionDeadline,
		childBudget,
		drive: {
			recordedSteps,
			persistedInheritedSteps,
			recordedBranchSteps,
			progress,
			patchPosition,
			markInFlight,
		},
	}: {
		readonly params: ExecuteGraphRunParams
		readonly runStub: ReturnType<AutomationClientService["forRun"]>
		readonly existingDetails: AutomationRunDetailsRecord
		readonly executionDeadline: number
		readonly childBudget: Pick<StartRunInternalExtra, "parent_budget_run_id">
		readonly drive: RunDrive
	}) =>
		({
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
					})
					if (!params.isInlineBranch) {
						yield* announceWaiting(params, waitId)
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
						return yield* Effect.fail({
							error_type: "workflow_child_unavailable",
							message: "The child automation could not be started.",
							unrecoverable: false,
						})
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
								reused_output: branch.reused,
							})
							immediateResults.push({
								name: branch.name,
								result: Result.succeed(branch.reused),
							})
							continue
						}
						if ("start" in branch.spec) {
							let branchStart = branch.spec.start
							let branchPriorSteps: ReadonlyArray<AutomationRunStep> | undefined
							let childRecoverySourceRunId: string | undefined
							let childRecoveryBranchLeaf:
								| NonNullable<StoredRunRecoverySource["branch"]>
								| undefined
							let reusedFromRecovery:
								| { readonly branchRunId: string; readonly output: Schema.Json }
								| undefined
							if (params.recoverySourceRunId !== undefined) {
								const sourceForkId = workflowForkId(params.recoverySourceRunId, forkInput.position)
								const sourceHash = yield* Effect.promise(() =>
									sha256Hex(workflowForkBranchId(sourceForkId, branch.index)),
								)
								const sourceBranchRunId = inlineWorkflowRunId(sourceHash)
								const sourceBranchStub = automations.forRun(sourceBranchRunId)
								const sourceBranchMeta = yield* sourceBranchStub.getRun()
								if (sourceBranchMeta !== null && sourceBranchMeta.status === "completed") {
									const sourceOutcome = parseRunOutcome(sourceBranchMeta.outputsJson)
									const sourceDetails = yield* sourceBranchStub.getDetails()
									const sourceProgress = parseRunProgress(sourceDetails.progress_json)
									recordedBranchSteps.set(sourceBranchRunId, sourceProgress.steps)
									reusedFromRecovery = {
										branchRunId: sourceBranchRunId,
										output:
											sourceOutcome?.public_status === "succeeded"
												? { status: "succeeded", result: sourceOutcome.result ?? null }
												: { status: sourceOutcome?.public_status ?? "succeeded" },
									}
								} else if (sourceBranchMeta !== null && sourceBranchMeta.status === "failed") {
									const sourceDetails = yield* sourceBranchStub.getDetails()
									const sourceProgress = parseRunProgress(sourceDetails.progress_json)
									if (params.recoveryBranchLeaf?.branch_id === sourceBranchRunId) {
										branchStart = params.recoveryBranchLeaf.node
										branchPriorSteps = sourceProgress.steps.slice(
											0,
											Math.max(0, params.recoveryBranchLeaf.position - 1),
										)
									} else {
										childRecoverySourceRunId = sourceBranchRunId
										childRecoveryBranchLeaf = params.recoveryBranchLeaf
									}
								}
							}
							if (reusedFromRecovery !== undefined) {
								storedBranches.push({
									name: branch.name,
									kind: "reused",
									run_id: reusedFromRecovery.branchRunId,
									reused_output: reusedFromRecovery.output,
								})
								immediateResults.push({
									name: branch.name,
									branch_id: reusedFromRecovery.branchRunId,
									result: Result.succeed(reusedFromRecovery.output),
								})
								continue
							}
							const forkId = workflowForkId(params.runId, forkInput.position)
							const hash = yield* Effect.promise(() =>
								sha256Hex(workflowForkBranchId(forkId, branch.index)),
							)
							const branchRunId = inlineWorkflowRunId(hash)
							yield* runStub.openForkBranch(branchRunId, forkWaitId)
							inlineBranchIds.push(branchRunId)
							const branchStub = automations.forRun(branchRunId)
							const branchNow = yield* Clock.currentTimeMillis
							const branchTrigger: StoredRunTrigger = {
								...params.trigger,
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
							yield* branchStub.initRun({
								runId: branchRunId,
								automationId: params.automationId,
								tenantId: params.workspaceId,
								triggerJson: JSON.stringify(branchTrigger),
								graphJson: params.graphJson,
							})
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
								inheritedInputs: branchInputs,
								...(branchPriorSteps === undefined ? {} : { priorSteps: branchPriorSteps }),
								...(childRecoverySourceRunId === undefined
									? {}
									: { recoverySourceRunId: childRecoverySourceRunId }),
								...(childRecoveryBranchLeaf === undefined
									? {}
									: { recoveryBranchLeaf: childRecoveryBranchLeaf }),
							}
							deferredForks.push(() => startInlineBranch(branchParams))
							storedBranches.push({
								name: branch.name,
								kind: "inline",
								run_id: branchRunId,
								deadline_at: executionDeadline,
							})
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
								message:
									"The child automation would repeat an ancestor or exceed the nesting limit.",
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
							const startErr = {
								error_type: "workflow_child_unavailable",
								message: "The child automation could not be started.",
								unrecoverable: false,
							}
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

					if (deferredForks.length === 0) {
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
					for (const startBranch of deferredForks) {
						yield* startBranch()
					}
					progress.parkedForWait = true
					return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
				}),
		}) satisfies Pick<AutomationEffects<never>, "wait" | "child" | "parallelFork">
