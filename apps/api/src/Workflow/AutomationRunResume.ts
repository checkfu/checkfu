import { isRunSetUp, isWaitResolution } from "./AutomationRunDrive.ts"
import type { ReusedBranch, ExecuteGraphRunParams, WaitResolution } from "./AutomationRunDrive.ts"
import { AutomationId } from "@checkfu/domain/Automation"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import type * as Schema from "effect/Schema"
import type { AutomationClientService } from "./AutomationClient.ts"
import type { AutomationRunExecutorService } from "./AutomationRunExecutorService.ts"
import type {
	AutomationDetailsRecord,
	AutomationRunMeta,
	RunForkBranchRecord,
} from "./AutomationStore.ts"
import {
	decodeChildRunOutcomeJson,
	parseRunTrigger,
	parseRunPosition,
	parseRunProgress,
	withOpeningError,
} from "./AutomationRunRecords.ts"
import type {
	ChildRunOutcome,
	StoredRunTrigger,
	StoredPendingJoin,
	StoredPendingParallelBranch,
	StoredRunPosition,
} from "./AutomationRunRecords.ts"

const priorItemsOf = (join: Extract<StoredPendingJoin, { readonly kind: "each_child" }>) =>
	join.prior_items.map((item) =>
		item.ok
			? Result.succeed({ output: item.output })
			: Result.fail({
					error_type: item.error_type,
					message: item.message,
					unrecoverable: item.unrecoverable,
				}),
	)

/** The Automation as the run's start read it, whatever was edited since. */
const detailsAtStart = (
	current: AutomationDetailsRecord,
	trigger: StoredRunTrigger,
): AutomationDetailsRecord => ({
	...current,
	revision: trigger.automation_revision,
	agent_id: trigger.agent_id ?? "",
	agent_version: trigger.agent_version ?? 0,
	environment_id: trigger.environment_id ?? "",
	text: trigger.text ?? "",
	session_inputs_json: trigger.session_inputs ?? "{}",
})

const childOutcomeToResult = (
	childRunId: string,
	outcome: ChildRunOutcome,
	timedOut: boolean,
	failedStep?: string,
): Result.Result<
	Schema.Json,
	{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
> => {
	if (timedOut) {
		return Result.fail({
			error_type: "workflow_child_timeout",
			message: `Child run ${childRunId} did not finish before the deadline.`,
			unrecoverable: false,
		})
	}
	if (outcome.status === "failed" || outcome.status === "cancelled") {
		return Result.fail({
			error_type: outcome.error_type ?? "workflow_child_failed",
			message:
				outcome.error_type !== undefined && outcome.error !== undefined
					? outcome.error
					: `Child run ${childRunId} ${outcome.status}${failedStep === undefined ? "" : ` at step ${failedStep}`}${outcome.error === undefined ? "." : `: ${outcome.error}`}`,
			unrecoverable: outcome.unrecoverable ?? false,
		})
	}
	return Result.succeed({
		run_id: childRunId,
		status: outcome.status,
		...(outcome.result === undefined ? {} : { result: outcome.result }),
	})
}

const inlineOutcomeToResult = (
	path: string,
	outcome: ChildRunOutcome,
	failedStep: string | undefined,
): Result.Result<
	Schema.Json,
	{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
> => {
	if (outcome.status === "failed") {
		return Result.fail({
			error_type: outcome.error_type ?? "workflow_branch_failed",
			message: `Path ${path}${failedStep === undefined ? "" : `, step ${failedStep}`}: ${outcome.error ?? "The path failed."}`,
			unrecoverable: outcome.unrecoverable ?? false,
		})
	}
	if (outcome.status === "cancelled") {
		return Result.fail({
			error_type: "workflow_branch_incomplete",
			message: "The branch did not finish.",
			unrecoverable: false,
		})
	}
	return Result.succeed(
		outcome.status === "succeeded"
			? { status: "succeeded", result: outcome.result ?? null }
			: { status: outcome.status },
	)
}

const stepsOf = (progressJson: string, { error, error_type }: ChildRunOutcome) =>
	withOpeningError(
		parseRunProgress(progressJson).steps,
		error === undefined ? undefined : { type: error_type ?? "workflow_error", message: error },
	)

const failedStepOf = (steps: ReadonlyArray<AutomationRunStep>): string | undefined => {
	const last = steps.at(-1)
	return last?.error === undefined ? undefined : last.node
}

/** Takes a run up again: after what it waited for, or where a drive of it was cut. */
export const makeRunResume = ({
	automations,
	driveInBackground,
	readChildRunOutcome,
	requestCancel,
	eraseRun,
}: {
	readonly automations: AutomationClientService
	readonly driveInBackground: (
		params: ExecuteGraphRunParams,
	) => Effect.Effect<Fiber.Fiber<void, never>>
	readonly readChildRunOutcome: (runId: string) => Effect.Effect<ChildRunOutcome>
	readonly requestCancel: AutomationRunExecutorService["requestCancel"]
	readonly eraseRun: AutomationRunExecutorService["eraseRun"]
}) => {
	const failedStepOfChild = (childRunId: string, outcome: ChildRunOutcome) =>
		automations
			.forRun(childRunId)
			.getDetails()
			.pipe(
				Effect.map(({ progress_json }) => failedStepOf(stepsOf(progress_json, outcome))),
				// The name only adds to the text: an unreachable or unreadable child must not hold its parent.
				Effect.catchDefect(() => Effect.undefined),
			)

	const childResult = (childRunId: string, outcome: ChildRunOutcome, timedOut = false) =>
		Effect.map(
			outcome.status === "failed" ? failedStepOfChild(childRunId, outcome) : Effect.undefined,
			(failedStep) => childOutcomeToResult(childRunId, outcome, timedOut, failedStep),
		)

	const readJoinedBranches = (
		branches: ReadonlyArray<StoredPendingParallelBranch>,
		rowByBranchId: ReadonlyMap<string, RunForkBranchRecord>,
	) =>
		Effect.gen(function* () {
			const branchStepsMap: Record<string, ReadonlyArray<AutomationRunStep>> = {}
			const reusedBranchesMap: Record<string, ReusedBranch> = {}
			const resumedBranches: Array<{
				readonly name: string
				readonly result: Result.Result<
					Schema.Json,
					{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
				>
				readonly branch_id?: string
			}> = []

			for (const branch of branches) {
				if (branch.kind === "reused") {
					const reusedOutput = branch.reused_output ?? null
					const doneIn = branch.run_id === undefined ? {} : { branch_id: branch.run_id }
					reusedBranchesMap[branch.name] = { output: reusedOutput, ...doneIn }
					resumedBranches.push({
						name: branch.name,
						...doneIn,
						result: Result.succeed(reusedOutput),
					})
					continue
				}
				if (branch.start_error !== undefined || branch.run_id === undefined) {
					resumedBranches.push({
						name: branch.name,
						result: Result.fail(
							branch.start_error ?? {
								error_type: "workflow_child_unavailable",
								message: "The child automation could not be started.",
								unrecoverable: false,
							},
						),
					})
					continue
				}
				const row = rowByBranchId.get(branch.run_id)
				const parsedOutcome =
					row?.outputJson === undefined || row.outputJson === null
						? undefined
						: Option.getOrUndefined(decodeChildRunOutcomeJson(row.outputJson))
				const outcome = parsedOutcome ?? (yield* readChildRunOutcome(branch.run_id))
				if (branch.kind === "inline") {
					const branchDetails = yield* automations.forRun(branch.run_id).getDetails()
					const branchSteps = stepsOf(branchDetails.progress_json, outcome)
					branchStepsMap[branch.run_id] = branchSteps
					resumedBranches.push({
						name: branch.name,
						branch_id: branch.run_id,
						result: inlineOutcomeToResult(branch.name, outcome, failedStepOf(branchSteps)),
					})
				} else {
					resumedBranches.push({
						name: branch.name,
						result: yield* childResult(branch.run_id, outcome),
					})
				}
			}
			return { branchStepsMap, reusedBranchesMap, resumedBranches }
		})

	const resumeAfterWait = (input: {
		readonly runId: string
		readonly waitId: string
		readonly resolution: string
		readonly timedOut: boolean
		readonly awaitCancellation?: boolean
	}): Effect.Effect<void> =>
		Effect.gen(function* () {
			const runStub = automations.forRun(input.runId)
			const meta = yield* runStub.getRun()
			if (
				meta === null ||
				meta.status === "completed" ||
				meta.status === "failed" ||
				meta.status === "cancelled"
			) {
				return
			}
			const details = yield* runStub.getDetails()
			const position = parseRunPosition(details.position_json)
			const trigger = parseRunTrigger(meta.triggerJson)
			const autoStub = automations.forAutomation(meta.automationId)
			const config = yield* autoStub.getConfig()
			if (trigger === null || config === null) {
				return
			}
			const autoDetails = detailsAtStart(yield* autoStub.getDetails(), trigger)
			const isInlineBranch =
				trigger.is_inline_branch === true || input.runId.startsWith("wfbranch_")
			const rootRunId = trigger.root_run_id ?? input.runId

			const activeWait = position.active_wait
			if (activeWait !== undefined && activeWait !== null && activeWait.wait_id === input.waitId) {
				const resolution: WaitResolution = isWaitResolution(input.resolution)
					? input.resolution
					: input.timedOut
						? activeWait.kind === "delay"
							? "elapsed"
							: "timed_out"
						: "received"
				const fiber = yield* driveInBackground({
					runId: input.runId,
					rootRunId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					config,
					details: autoDetails,
					trigger: { ...trigger, start_node: activeWait.node },
					graphJson: meta.graphJson,
					createdAt: meta.createdAt,
					isInlineBranch,
					resumedWait: {
						waitId: activeWait.wait_id,
						node: activeWait.node,
						visit: activeWait.visit ?? 1,
						resolution,
						...(activeWait.started_at === undefined ? {} : { startedAt: activeWait.started_at }),
						...(activeWait.guard === undefined ? {} : { guard: activeWait.guard }),
					},
				})
				if (input.awaitCancellation === true) {
					yield* Fiber.await(fiber).pipe(Effect.ignore)
				}
				return
			}

			const pendingJoin = position.pending_join
			if (
				pendingJoin === undefined ||
				pendingJoin === null ||
				pendingJoin.wait_id !== input.waitId ||
				input.resolution === "cancelled"
			) {
				return
			}

			if (pendingJoin.kind === "child") {
				if (input.timedOut) {
					yield* requestCancel(pendingJoin.child_run_id).pipe(Effect.ignore)
				}
				const childOutcome = input.timedOut
					? ({ status: "cancelled" } satisfies ChildRunOutcome)
					: yield* readChildRunOutcome(pendingJoin.child_run_id)
				const result = yield* childResult(pendingJoin.child_run_id, childOutcome, input.timedOut)
				yield* driveInBackground({
					runId: input.runId,
					rootRunId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					config,
					details: autoDetails,
					trigger: { ...trigger, start_node: pendingJoin.node },
					graphJson: meta.graphJson,
					createdAt: meta.createdAt,
					isInlineBranch,
					resumedChild: {
						waitId: pendingJoin.wait_id,
						runId: pendingJoin.child_run_id,
						node: pendingJoin.node,
						visit: pendingJoin.visit,
						startedAt: pendingJoin.started_at,
						result,
					},
				})
				return
			}

			if (pendingJoin.kind === "each_child") {
				if (input.timedOut) {
					yield* requestCancel(pendingJoin.child_run_id).pipe(Effect.ignore)
				}
				const childOutcome = input.timedOut
					? ({ status: "cancelled" } satisfies ChildRunOutcome)
					: yield* readChildRunOutcome(pendingJoin.child_run_id)
				const currentChildRes = yield* childResult(
					pendingJoin.child_run_id,
					childOutcome,
					input.timedOut,
				)
				const currentResult = Result.isSuccess(currentChildRes)
					? Result.succeed({ output: currentChildRes.success })
					: Result.fail(currentChildRes.failure)
				yield* driveInBackground({
					runId: input.runId,
					rootRunId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					config,
					details: autoDetails,
					trigger: { ...trigger, start_node: pendingJoin.node },
					graphJson: meta.graphJson,
					createdAt: meta.createdAt,
					isInlineBranch,
					resumedEachChild: {
						waitId: pendingJoin.wait_id,
						node: pendingJoin.node,
						visit: pendingJoin.visit,
						startedAt: pendingJoin.started_at,
						itemIndex: pendingJoin.item_index,
						priorItems: priorItemsOf(pendingJoin),
						currentResult,
					},
				})
				return
			}

			// Parallel fork join resumption (and per-branch timeout handling).
			const nowMs = yield* Clock.currentTimeMillis
			const executionDeadline = position.execution_deadline
			let forkRows = yield* runStub.listForkBranches(pendingJoin.fork_node_id)
			let rowByBranchId = new Map(forkRows.map((r) => [r.branchId, r] as const))

			let waitId = pendingJoin.wait_id
			if (input.timedOut) {
				for (const branch of pendingJoin.branches) {
					if (branch.kind === "reused" || branch.run_id === undefined) {
						continue
					}
					const row = rowByBranchId.get(branch.run_id)
					if (row === undefined || row.status !== "running") {
						continue
					}
					const runExpired = executionDeadline !== undefined && nowMs >= executionDeadline
					const branchExpired = branch.deadline_at !== undefined && nowMs >= branch.deadline_at
					if (runExpired || branchExpired) {
						yield* requestCancel(branch.run_id).pipe(Effect.ignore)
						yield* runStub
							.settleForkBranch(
								branch.run_id,
								"failed",
								JSON.stringify({
									status: "failed",
									error_type:
										branch.kind === "child"
											? "workflow_child_timeout"
											: "workflow_branch_incomplete",
									error:
										branch.kind === "child"
											? `Child run ${branch.run_id} did not finish before the deadline.`
											: "The branch did not finish.",
									unrecoverable: false,
								} satisfies ChildRunOutcome),
							)
							.pipe(Effect.ignore)
					}
				}
				forkRows = yield* runStub.listForkBranches(pendingJoin.fork_node_id)
				rowByBranchId = new Map(forkRows.map((r) => [r.branchId, r] as const))
				const stillRunning = pendingJoin.branches.filter((b) => {
					if (b.kind === "reused" || b.run_id === undefined) {
						return false
					}
					return rowByBranchId.get(b.run_id)?.status === "running"
				})
				if (stillRunning.length > 0) {
					const nextRound = pendingJoin.timeout_round + 1
					const nextWaitId = `${pendingJoin.fork_node_id}:t${nextRound}`
					const nextDeadline = stillRunning.reduce(
						(min, b) => (b.deadline_at !== undefined ? Math.min(min, b.deadline_at) : min),
						executionDeadline ?? nowMs + 60_000,
					)
					yield* runStub.patchDetails({
						position_json: JSON.stringify({
							...position,
							pending_join: {
								...pendingJoin,
								wait_id: nextWaitId,
								timeout_round: nextRound,
							},
						} satisfies StoredRunPosition),
					})
					yield* runStub.openWait({
						waitId: nextWaitId,
						nodeId: pendingJoin.node,
						kind: "parallel",
						deadlineAt: nextDeadline,
					})
					const rechecked = yield* runStub.listForkBranches(pendingJoin.fork_node_id)
					if (rechecked.some((r) => r.status === "running")) {
						return
					}
					const won = yield* runStub.resolveWait(
						nextWaitId,
						JSON.stringify({ resolution: "settled" }),
					)
					if (!won) {
						return
					}
					waitId = nextWaitId
					forkRows = rechecked
					rowByBranchId = new Map(forkRows.map((r) => [r.branchId, r] as const))
				}
			}

			const { branchStepsMap, reusedBranchesMap, resumedBranches } = yield* readJoinedBranches(
				pendingJoin.branches,
				rowByBranchId,
			)

			yield* driveInBackground({
				runId: input.runId,
				rootRunId,
				automationId: AutomationId.make(meta.automationId),
				workspaceId: WorkspaceId.make(meta.tenantId),
				config,
				details: autoDetails,
				trigger: { ...trigger, start_node: pendingJoin.node },
				graphJson: meta.graphJson,
				createdAt: meta.createdAt,
				isInlineBranch,
				resumedParallel: {
					waitId,
					node: pendingJoin.node,
					visit: pendingJoin.visit,
					startedAt: pendingJoin.started_at,
					...(Object.keys(reusedBranchesMap).length === 0
						? {}
						: { reusedBranches: reusedBranchesMap }),
					branches: resumedBranches,
				},
				...(Object.keys(branchStepsMap).length === 0 ? {} : { resumedBranchSteps: branchStepsMap }),
			})
		})

	// What drives a running run on from the node it had in flight or the one after its last step, or
	// from its start when `fresh` allows one not yet begun. A node in flight is taken up when it waits
	// on an agent's turn, which any drive can ask after; whatever else a cut drive left is taken up
	// only when `recovering`, by the recovery tick, as a run silent for its interval. Undefined when
	// the run is parked or ended.
	const continueRun = (
		runId: string,
		how: {
			readonly fresh: boolean
			readonly recovering: boolean
			readonly meta?: AutomationRunMeta
		},
	) =>
		Effect.gen(function* () {
			const runStub = automations.forRun(runId)
			const meta = how.meta ?? (yield* runStub.getRun())
			if (meta === null || meta.status !== "running") {
				return undefined
			}
			const trigger = parseRunTrigger(meta.triggerJson)
			const autoStub = automations.forAutomation(meta.automationId)
			const config = yield* autoStub.getConfig()
			if (config === null) {
				// The run was admitted just before its automation was erased, after the runs were walked.
				yield* eraseRun(runId)
				return undefined
			}
			if (trigger === null) {
				return undefined
			}
			const autoDetails = detailsAtStart(yield* autoStub.getDetails(), trigger)
			// read last: a piece starts from these details without reading them again
			const details = yield* runStub.getDetails()
			const position = parseRunPosition(details.position_json)
			const sent = position.active_session
			const progress = parseRunProgress(details.progress_json)
			const isInlineBranch = trigger.is_inline_branch === true || runId.startsWith("wfbranch_")
			// Its start was cut before the run had its details, as v0.0.9 stores them on their own. A
			// fork gives its branch them when it is taken up; any other run ends by its strikes.
			if (!isRunSetUp(position)) {
				return undefined
			}
			const marked = position.in_flight
			const recorded = progress.steps.some(
				(step) => step.node === marked?.node && (step.visit ?? 1) === marked.visit,
			)
			const inFlight = recorded ? undefined : marked
			const node = inFlight === undefined ? progress.next : inFlight.node
			// a drive cut before it opened the wait it is parked on takes its node up again
			const parkedOn = (position.active_wait ?? position.pending_join)?.wait_id
			const parked =
				parkedOn !== undefined && !(how.recovering && (yield* runStub.getWait(parkedOn)) === null)
			if (
				details.cancel_requested ||
				(node === undefined
					? progress.steps.length > 0 || !how.fresh
					: !how.recovering &&
						(inFlight === undefined ||
							(!(sent?.node === inFlight.node && sent.visit === inFlight.visit) &&
								!(
									position.active_batch?.node === inFlight.node &&
									position.active_batch.visit === inFlight.visit
								)))) ||
				parked
			) {
				return undefined
			}
			const join = position.pending_join
			const forkSourceRunId = isInlineBranch
				? trigger.fork_source_run_id
				: trigger.recovery?.branch && trigger.recovery.run_id
			const params: ExecuteGraphRunParams = {
				runId,
				rootRunId: trigger.root_run_id ?? runId,
				automationId: AutomationId.make(meta.automationId),
				workspaceId: WorkspaceId.make(meta.tenantId),
				config,
				details: autoDetails,
				trigger: typeof node === "string" ? { ...trigger, start_node: node } : trigger,
				...(node === null ? { ended: true } : {}),
				graphJson: meta.graphJson,
				createdAt: meta.createdAt,
				isInlineBranch,
				...(forkSourceRunId === undefined ? {} : { recoverySourceRunId: forkSourceRunId }),
				...(join?.kind === "each_child" && join.node === node
					? {
							resumedEachChild: {
								waitId: join.wait_id,
								node: join.node,
								visit: join.visit,
								startedAt: join.started_at,
								itemIndex: join.item_index,
								priorItems: priorItemsOf(join),
							},
						}
					: {}),
			}
			return { params, details }
		})

	return { resumeAfterWait, continueRun }
}
