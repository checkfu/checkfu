import { sha256Hex } from "../Sha256Hex.ts"
import { workflowForkBranchId, workflowForkId } from "@checkfu/domain/Automation"
import type { AutomationGraph, AutomationEffects } from "@checkfu/domain/Automation"
import { MAX_AUTOMATION_RUN_STEPS } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import type { AutomationClientService } from "./AutomationClient.ts"
import type { RunDetailsPatch } from "./AutomationStore.ts"
import {
	nodeVisitKey,
	parseRunOutcome,
	parseRunPosition,
	parseRunProgress,
	inlineWorkflowRunId,
} from "./AutomationRunRecords.ts"
import type { StoredRunPosition, StoredRunProgress } from "./AutomationRunRecords.ts"
import type { ExecuteGraphRunParams, RunDrive } from "./AutomationRunDrive.ts"

/** What a drive tells the walk of steps that ran before it, and how it records each step that ends. */
export const makeStepRecording = ({
	automations,
}: {
	readonly automations: AutomationClientService
}) =>
	Effect.fnUntraced(function* ({
		params,
		runStub,
		graph,
		existingPos,
		resumedFrom,
		drive: {
			recordedSteps,
			persistedInheritedSteps,
			recordedBranchSteps,
			outputStorage,
			effectivePriorSteps,
			stepPositionOffset,
			progress,
			checkStopStatus,
		},
	}: {
		readonly params: ExecuteGraphRunParams
		readonly runStub: ReturnType<AutomationClientService["forRun"]>
		readonly graph: AutomationGraph
		readonly existingPos: StoredRunPosition
		readonly resumedFrom:
			| { readonly waitId: string; readonly node: string; readonly visit: number }
			| undefined
		readonly drive: RunDrive
	}) {
		const settledBranchesByNode = new Map<string, Record<string, Schema.Json>>()
		if (
			params.resumedParallel?.reusedBranches !== undefined &&
			Object.keys(params.resumedParallel.reusedBranches).length > 0
		) {
			settledBranchesByNode.set(
				nodeVisitKey(params.resumedParallel.node, params.resumedParallel.visit),
				{
					...params.resumedParallel.reusedBranches,
				},
			)
		}
		if (params.recoverySourceRunId !== undefined) {
			const sourceStub = automations.forRun(params.recoverySourceRunId)
			const sourceDetails = yield* sourceStub.getDetails()
			const sourceProgress = parseRunProgress(sourceDetails.progress_json)
			const failedParallel = sourceProgress.steps.at(-1)
			if (
				failedParallel !== undefined &&
				failedParallel.type === "parallel" &&
				failedParallel.exit === "error"
			) {
				const parallelNode = graph.nodes[failedParallel.node]
				if (parallelNode !== undefined && parallelNode.type === "parallel") {
					const sourceForkId = workflowForkId(
						params.recoverySourceRunId,
						sourceProgress.steps.length,
					)
					const settledMap: Record<string, Schema.Json> = {}
					for (const [idx, [branchName, spec]] of Object.entries(parallelNode.branches).entries()) {
						if (spec === undefined || !("type" in spec) || spec.type !== "inline") {
							continue
						}
						const sourceBranchRunId =
							failedParallel.branch_runs?.[branchName] ??
							inlineWorkflowRunId(
								yield* Effect.promise(() => sha256Hex(workflowForkBranchId(sourceForkId, idx + 1))),
							)
						const sourceBranchStub = automations.forRun(sourceBranchRunId)
						const sourceBranchMeta = yield* sourceBranchStub.getRun()
						if (sourceBranchMeta !== null && sourceBranchMeta.status === "completed") {
							const sourceOutcome = parseRunOutcome(sourceBranchMeta.outputsJson)
							const sourceBranchDetails = yield* sourceBranchStub.getDetails()
							const sourceBranchProgress = parseRunProgress(sourceBranchDetails.progress_json)
							recordedBranchSteps.set(sourceBranchRunId, sourceBranchProgress.steps)
							settledMap[branchName] =
								sourceOutcome?.public_status === "succeeded"
									? { status: "succeeded", result: sourceOutcome.result ?? null }
									: { status: sourceOutcome?.public_status ?? "succeeded" }
						}
					}
					if (Object.keys(settledMap).length > 0) {
						settledBranchesByNode.set(failedParallel.node, settledMap)
					}
				}
			}
		}

		return {
			recordToolCalls: true,
			...(settledBranchesByNode.size === 0
				? {}
				: {
						settledParallelBranches: (nodeId) => settledBranchesByNode.get(nodeId),
					}),
			...(effectivePriorSteps === undefined ? {} : { priorSteps: effectivePriorSteps }),
			...(params.ended === true ? { ended: true } : {}),
			...(stepPositionOffset === 0 ? {} : { stepPositionOffset }),
			resumeStepStartedAt: (id, visit) => {
				progress.currentStep = { node: id, visit }
				if (
					!progress.consumedResumedWait &&
					params.resumedWait !== undefined &&
					params.resumedWait.node === id &&
					params.resumedWait.visit === visit
				) {
					return params.resumedWait.startedAt
				}
				if (
					!progress.consumedResumedChild &&
					params.resumedChild !== undefined &&
					params.resumedChild.node === id &&
					params.resumedChild.visit === visit
				) {
					return params.resumedChild.startedAt
				}
				if (
					!progress.consumedResumedEach &&
					params.resumedEachChild !== undefined &&
					params.resumedEachChild.node === id &&
					params.resumedEachChild.visit === visit
				) {
					return params.resumedEachChild.startedAt
				}
				if (
					!progress.consumedResumedParallel &&
					params.resumedParallel !== undefined &&
					params.resumedParallel.node === id &&
					params.resumedParallel.visit === visit
				) {
					return params.resumedParallel.startedAt
				}
				// a drive that takes up a step an earlier drive began and did not record, as after
				// a drive cut mid-step: the step began when its node was first marked
				const begun = existingPos.in_flight
				if (begun?.node === id && begun.visit === visit && begun.since !== undefined) {
					return begun.since
				}
				// a node marked before marks kept their time has none: an agent step then began
				// when its turn was sent, not when this drive came back to ask after it
				const sent = existingPos.active_session
				if (
					sent !== undefined &&
					sent !== null &&
					sent.node === id &&
					sent.visit === visit &&
					sent.since !== undefined
				) {
					return sent.since
				}
				return undefined
			},
			resumeGuard: (id, visit) => {
				if (
					!progress.consumedResumedWait &&
					params.resumedWait !== undefined &&
					params.resumedWait.node === id &&
					params.resumedWait.visit === visit &&
					params.resumedWait.guard !== undefined
				) {
					progress.consumedResumedWait = true
					return {
						guard: params.resumedWait.guard,
						resolution: params.resumedWait.resolution,
					}
				}
				return undefined
			},
			resumedEachChild: (nodeId, visit) => {
				if (
					!progress.consumedResumedEach &&
					params.resumedEachChild !== undefined &&
					params.resumedEachChild.node === nodeId &&
					params.resumedEachChild.visit === visit
				) {
					progress.consumedResumedEach = true
					return {
						itemIndex: params.resumedEachChild.itemIndex,
						priorItems: params.resumedEachChild.priorItems,
						...(params.resumedEachChild.currentResult === undefined
							? {}
							: { currentResult: params.resumedEachChild.currentResult }),
					}
				}
				return undefined
			},
			reserveSteps: (_activity, count) =>
				Effect.sync(() => {
					if (progress.totalStepsBudget + count > MAX_AUTOMATION_RUN_STEPS) {
						return false
					}
					progress.totalStepsBudget += count
					return true
				}),
			...(outputStorage === undefined
				? {}
				: {
						storeOutput: (id, output) =>
							outputStorage.compact(id, output).pipe(
								Effect.map((val) => {
									if ("stored_output" in val) {
										progress.anyStoredOutputs = true
										return val.stored_output
									}
									return undefined
								}),
							),
					}),
			startStep: () => checkStopStatus(),
			finishStep: (position, startedAt, step, next) =>
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis
					const completed: AutomationRunStep = {
						...step,
						started_at: startedAt,
						finished_at: Math.max(startedAt, nowMs),
					}
					if (completed.stored_output !== undefined) {
						progress.anyStoredOutputs = true
					}
					recordedSteps.push(completed)
					const row = {
						nodeId: completed.node,
						status: completed.exit === "error" ? "failed" : "completed",
						inputJson: JSON.stringify({
							position,
							type: completed.type,
							visit: completed.visit ?? 1,
						}),
						outputJson: JSON.stringify(completed),
						error: completed.error?.message ?? null,
					} as const
					// what the run parked on stays in its position until the step it became is recorded
					const consuming =
						resumedFrom !== undefined &&
						resumedFrom.node === completed.node &&
						resumedFrom.visit === (completed.visit ?? 1)
					let checkpoint: RunDetailsPatch | undefined
					if (consuming) {
						const current = yield* runStub.getDetails()
						const pos = parseRunPosition(current.position_json)
						if (
							(pos.active_wait ?? pos.pending_join)?.wait_id !== resumedFrom.waitId ||
							current.cancel_requested
						) {
							return yield* Effect.interrupt
						}
						checkpoint = {
							completedWait: { expectedPosition: current.position_json, step: row },
							position_json: JSON.stringify({
								...pos,
								active_wait: null,
								pending_join: null,
							}),
						}
					} else {
						yield* runStub.recordStep(row)
					}
					const saved = yield* runStub.patchDetails({
						...checkpoint,
						progress_json: JSON.stringify({
							steps: recordedSteps,
							...(recordedBranchSteps.size === 0
								? {}
								: { branch_steps: Object.fromEntries(recordedBranchSteps) }),
							...(persistedInheritedSteps === undefined
								? {}
								: { inherited_steps: persistedInheritedSteps }),
							...(next === undefined ? {} : { next }),
						} satisfies StoredRunProgress),
					})
					if (checkpoint !== undefined && saved.position_json !== checkpoint.position_json) {
						return yield* Effect.interrupt
					}
					return completed
				}),
		} satisfies Partial<AutomationEffects<never>>
	})
