import { sha256Hex } from "../Sha256Hex.ts"
import {
	automationRunPosition,
	decodeGraph,
	workflowForkBranchId,
	workflowForkId,
	workflowRecoveryPoint,
} from "@checkfu/domain/Automation"
import type { AutomationGraph } from "@checkfu/domain/Automation"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { AutomationClientService } from "./AutomationClient.ts"
import type {
	AutomationRunExecutorService,
	RecoverableStepCandidate,
	StartAutomationRunInput,
	StartAutomationRunResult,
	StartRunInternalExtra,
} from "./AutomationRunExecutorService.ts"
import {
	inlineWorkflowRunId,
	parseRunProgress,
	parseRunRecovery,
	parseRunTrigger,
} from "./AutomationRunRecords.ts"
import type { StoredRunRecoveryMeta } from "./AutomationRunRecords.ts"

/** Whether a failed parallel step keeps the result of a branch: a stored output has every one that came out. */
const keepsResult = (step: AutomationRunStep, branch: string) =>
	step.branch_exits?.[branch] === "out" &&
	(step.stored_output !== undefined ||
		(typeof step.output === "object" && step.output !== null && Object.hasOwn(step.output, branch)))

/** Finds the step a failed run can go on from, and starts the run that does. */
export const makeRunRecovery = ({
	automations,
	startRunInternal,
}: {
	readonly automations: AutomationClientService
	readonly startRunInternal: (
		input: StartAutomationRunInput,
		extra: StartRunInternalExtra,
	) => Effect.Effect<StartAutomationRunResult>
}) => {
	const findFailedInlineLeaf = (
		runId: string,
		graph: AutomationGraph,
		steps: ReadonlyArray<AutomationRunStep>,
		depth = 0,
	): Effect.Effect<NonNullable<RecoverableStepCandidate["branch"]> | undefined> =>
		Effect.gen(function* () {
			if (depth > 8) {
				return undefined
			}
			const last = steps.at(-1)
			if (last === undefined || last.type !== "parallel" || last.exit !== "error") {
				return undefined
			}
			const node = graph.nodes[last.node]
			if (node === undefined || node.type !== "parallel") {
				return undefined
			}
			const forkId = workflowForkId(runId, steps.length)
			const failedInline: Array<{
				readonly branchRunId: string
				readonly steps: ReadonlyArray<AutomationRunStep>
			}> = []
			const declared = Object.entries(node.branches)
			for (const [index, [branchName, spec]] of declared.entries()) {
				if (spec === undefined || !("type" in spec) || spec.type !== "inline") {
					if (!keepsResult(last, branchName)) {
						return undefined
					}
					continue
				}
				const branchRunId =
					last.branch_runs?.[branchName] ??
					inlineWorkflowRunId(
						yield* Effect.promise(() => sha256Hex(workflowForkBranchId(forkId, index + 1))),
					)
				const branchStub = automations.forRun(branchRunId)
				const branchMeta = yield* branchStub.getRun()
				if (branchMeta?.status !== "failed") {
					// one that did not finish, as at the run's deadline, would start over
					if (branchMeta?.status !== "completed" && !keepsResult(last, branchName)) {
						return undefined
					}
					continue
				}
				const branchDetails = yield* branchStub.getDetails()
				const branchProgress = parseRunProgress(branchDetails.progress_json)
				failedInline.push({ branchRunId, steps: branchProgress.steps })
			}
			if (failedInline.length !== 1) {
				return undefined
			}
			const failed = failedInline[0]
			if (failed === undefined) {
				return undefined
			}
			const direct = workflowRecoveryPoint(graph, failed.steps)
			if (direct !== undefined) {
				return {
					branch_id: failed.branchRunId,
					node: direct.node,
					position: direct.position,
				}
			}
			return yield* findFailedInlineLeaf(failed.branchRunId, graph, failed.steps, depth + 1)
		})

	const findRecoverableStep: AutomationRunExecutorService["findRecoverableStep"] = ({ run_id }) =>
		Effect.gen(function* () {
			const stub = automations.forRun(run_id)
			const meta = yield* stub.getRun()
			if (meta === null || meta.status !== "failed") {
				return undefined
			}
			const details = yield* stub.getDetails()
			const decodedGraph = decodeGraph(meta.graphJson || undefined)
			if (Option.isNone(decodedGraph)) {
				return undefined
			}
			const progress = parseRunProgress(details.progress_json)
			const direct = workflowRecoveryPoint(decodedGraph.value, progress.steps)
			if (direct !== undefined) {
				return { node: direct.node, position: direct.position }
			}
			const last = progress.steps.at(-1)
			if (last === undefined || last.type !== "parallel" || last.exit !== "error") {
				return undefined
			}
			const leaf = yield* findFailedInlineLeaf(run_id, decodedGraph.value, progress.steps)
			if (leaf === undefined) {
				return undefined
			}
			return {
				node: last.node,
				position: progress.steps.length,
				branch: leaf,
			}
		})

	const recoverRun: AutomationRunExecutorService["recoverRun"] = (input) =>
		Effect.gen(function* () {
			const sourceStub = automations.forRun(input.run_id)
			const sourceMeta = yield* sourceStub.getRun()
			if (
				sourceMeta === null ||
				sourceMeta.automationId !== input.automation_id ||
				sourceMeta.tenantId !== input.workspace_id
			) {
				return { status: "not_found" as const }
			}
			const sourceDetails = yield* sourceStub.getDetails()
			const sourceTrigger = parseRunTrigger(sourceMeta.triggerJson)
			if (
				sourceDetails.delivery_erased ||
				sourceDetails.delivery_sealed ||
				sourceTrigger === null
			) {
				return { status: "paused" as const }
			}
			const existingRecovery = parseRunRecovery(sourceDetails.recovery_json)
			if (existingRecovery.recovery_run_id !== undefined) {
				return { status: "duplicate" as const, run_id: existingRecovery.recovery_run_id }
			}
			const progress = parseRunProgress(sourceDetails.progress_json)
			const candidate = yield* findRecoverableStep({ run_id: input.run_id })
			if (candidate === undefined) {
				return { status: "not_found" as const }
			}
			const recoveryNode = candidate.node
			const recoveryPosition = candidate.position
			const recoveryBranch = candidate.branch
			const started = yield* startRunInternal(
				{
					automation_id: input.automation_id,
					workspace_id: input.workspace_id,
					trigger_type: "replay",
					slot_id: `recover:${input.run_id}`,
					resume_from_run_id: input.run_id,
					start_node: recoveryNode,
					...(sourceTrigger.delivery === undefined ? {} : { delivery: sourceTrigger.delivery }),
				},
				{
					recovery: {
						run_id: input.run_id,
						run: sourceTrigger.run,
						node: recoveryNode,
						position: recoveryPosition,
						...(recoveryBranch === undefined ? {} : { branch: recoveryBranch }),
					},
					...(sourceTrigger.recovery === undefined
						? {}
						: {
								earlier_run_ids: [
									sourceTrigger.recovery.run_id,
									...(sourceTrigger.earlier_run_ids ?? []),
								],
							}),
					priorSteps: [
						...(progress.inherited_steps ?? []),
						...progress.steps.slice(0, Math.max(0, recoveryPosition - 1)),
					],
					overrideGraphJson: sourceMeta.graphJson,
					overrideRevision: sourceDetails.automation_version,
				},
			)
			// A resume cut before it was recorded answers here as a duplicate of the run it started.
			if (started.status === "started" || started.status === "duplicate") {
				const recovery = automationRunPosition(started.run_id)
				yield* sourceStub.patchDetails({
					recovery_json: JSON.stringify({
						...existingRecovery,
						recovery_run_id: started.run_id,
						...(recovery === undefined ? {} : { recovery_run: recovery.run }),
					} satisfies StoredRunRecoveryMeta),
				})
			}
			return started
		})

	return { findRecoverableStep, recoverRun }
}
