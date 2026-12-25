import type { RuntimeContext } from "alchemy/RuntimeContext"
import { WorkflowOutputRefused } from "@checkfu/domain/Automation"
import type {
	AutomationGuardSnapshot,
	AutomationId,
	WorkflowOutputs,
} from "@checkfu/domain/Automation"
import { MAX_AUTOMATION_INLINE_OUTPUT_BYTES } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Result from "effect/Result"
import type * as Schema from "effect/Schema"
import type { AutomationClientService } from "./AutomationClient.ts"
import type {
	AutomationConfigRecord,
	AutomationDetailsRecord,
	AutomationRunDetailsRecord,
} from "./AutomationStore.ts"
import { parseRunPosition, parseRunProgress } from "./AutomationRunRecords.ts"
import type {
	StoredRunRecoverySource,
	StoredRunTrigger,
	StoredRunPosition,
} from "./AutomationRunRecords.ts"

const utf8 = new TextEncoder()

export type WaitResolution =
	| "approved"
	| "declined"
	| "elapsed"
	| "received"
	| "timed_out"
	| "cancelled"

const WAIT_RESOLUTIONS = new Set<string>([
	"approved",
	"declined",
	"elapsed",
	"received",
	"timed_out",
	"cancelled",
])

/** Whether a stored or sent value is one a wait resolves with. */
export const isWaitResolution = (value: unknown): value is WaitResolution =>
	typeof value === "string" && WAIT_RESOLUTIONS.has(value)

/** What starts or goes on with one drive of a run: the run as stored, and the result it waited for. */
export interface ExecuteGraphRunParams {
	readonly runId: string
	readonly rootRunId: string
	readonly automationId: AutomationId
	readonly workspaceId: WorkspaceId
	readonly config: AutomationConfigRecord
	readonly details: AutomationDetailsRecord
	/** The run's own details, when the piece that starts this drive has just read them. */
	readonly runDetails?: AutomationRunDetailsRecord
	readonly trigger: StoredRunTrigger
	readonly graphJson: string
	readonly createdAt: number
	readonly isInlineBranch: boolean
	/** Every step of the run is recorded, and only its outcome is left to settle. */
	readonly ended?: boolean
	readonly branchStart?: string
	readonly inheritedInputs?: ReadonlyArray<AutomationRunStep>
	readonly priorSteps?: ReadonlyArray<AutomationRunStep>
	readonly recoverySourceRunId?: string
	readonly recoveryBranchLeaf?: NonNullable<StoredRunRecoverySource["branch"]>
	readonly resumedWait?: {
		readonly waitId: string
		readonly node: string
		readonly visit: number
		readonly resolution: WaitResolution
		readonly startedAt?: number
		readonly guard?: AutomationGuardSnapshot
	}
	readonly resumedChild?: {
		readonly waitId: string
		readonly node: string
		readonly visit: number
		readonly startedAt: number
		readonly result: Result.Result<
			Schema.Json,
			{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
		>
	}
	readonly resumedEachChild?: {
		readonly waitId: string
		readonly node: string
		readonly visit: number
		readonly startedAt: number
		readonly itemIndex: number
		readonly priorItems: ReadonlyArray<
			Result.Result<
				{ readonly output: Schema.Json },
				{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
			>
		>
		readonly currentResult?: Result.Result<
			{ readonly output: Schema.Json },
			{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
		>
	}
	readonly resumedParallel?: {
		readonly waitId: string
		readonly node: string
		readonly visit: number
		readonly startedAt: number
		readonly reusedBranches?: Readonly<Record<string, Schema.Json>>
		readonly branches: ReadonlyArray<{
			readonly name: string
			readonly result: Result.Result<
				Schema.Json,
				{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
			>
			readonly branch_id?: string
		}>
	}
	readonly resumedBranchSteps?: Readonly<Record<string, ReadonlyArray<AutomationRunStep>>>
}

/** What changes while a drive walks the run's graph. */
interface DriveProgress {
	totalStepsBudget: number
	anyStoredOutputs: boolean
	parkedForWait: boolean
	consumedResumedWait: boolean
	consumedResumedChild: boolean
	consumedResumedEach: boolean
	consumedResumedParallel: boolean
	/** walkGraph asks resumeStepStartedAt once per node, just before the node runs its action. */
	currentStep: { readonly node: string; readonly visit: number } | undefined
}

/** Reads what earlier drives recorded of a run, and holds what this drive adds to it. */
export const makeOpenDrive = ({
	withRuntime,
	outputsOpt,
}: {
	readonly withRuntime: <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) => Effect.Effect<A, E>
	readonly outputsOpt: Option.Option<WorkflowOutputs["Service"]>
}) => {
	const makeOutputStorage = (
		workspaceId: WorkspaceId,
		automationId: AutomationId,
		rootRunId: string,
		namespace?: string,
	) => {
		const outputs = Option.getOrUndefined(outputsOpt)
		if (outputs === undefined) {
			return undefined
		}
		const owner = { workspace_id: workspaceId, automation_id: automationId, run_id: rootRunId }
		const scoped = (step: string) => (namespace === undefined ? step : `${namespace}/${step}`)
		type CompactOutput =
			| { readonly output: Schema.Json }
			| { readonly stored_output: NonNullable<AutomationRunStep["stored_output"]> }
		return {
			compact: (
				step: string,
				output: Schema.Json,
			): Effect.Effect<CompactOutput, WorkflowOutputRefused> =>
				utf8.encode(JSON.stringify(output)).byteLength <= MAX_AUTOMATION_INLINE_OUTPUT_BYTES
					? Effect.succeed<CompactOutput>({ output })
					: withRuntime(outputs.put({ ...owner, step: scoped(step), output })).pipe(
							Effect.map((stored_output): CompactOutput => ({ stored_output })),
						),
			restore: (
				value: CompactOutput,
			): Effect.Effect<
				{
					readonly output: Schema.Json
					readonly stored_output?: NonNullable<AutomationRunStep["stored_output"]>
				},
				WorkflowOutputRefused
			> => {
				if ("output" in value) {
					return Effect.succeed(value)
				}
				return withRuntime(outputs.get({ ...owner, reference: value.stored_output })).pipe(
					Effect.flatMap(({ stored }) =>
						stored === null
							? Effect.fail(
									WorkflowOutputRefused.make({
										error_type: "workflow_output_unavailable",
										message: "The stored workflow output is unavailable.",
										unrecoverable: false,
									}),
								)
							: Effect.succeed({ ...stored, stored_output: value.stored_output }),
					),
				)
			},
		}
	}

	return Effect.fnUntraced(function* ({
		params,
		runStub,
		existingDetails,
		executionDeadline,
	}: {
		readonly params: ExecuteGraphRunParams
		readonly runStub: ReturnType<AutomationClientService["forRun"]>
		readonly existingDetails: AutomationRunDetailsRecord
		readonly executionDeadline: number
	}) {
		const existingProgress = parseRunProgress(existingDetails.progress_json)
		const recordedSteps: Array<AutomationRunStep> = [...existingProgress.steps]
		const persistedInheritedSteps = params.inheritedInputs ?? existingProgress.inherited_steps
		const recordedBranchSteps = new Map<string, ReadonlyArray<AutomationRunStep>>([
			...Object.entries(existingProgress.branch_steps ?? {}),
			...Object.entries(params.resumedBranchSteps ?? {}),
		])
		const outputStorage = makeOutputStorage(
			params.workspaceId,
			params.automationId,
			params.rootRunId,
			params.isInlineBranch ? params.runId : undefined,
		)
		// A recovery run carries the steps before its recovery point, whose outputs the source run stored.
		const recoverySource =
			params.trigger.recovery === undefined
				? undefined
				: makeOutputStorage(params.workspaceId, params.automationId, params.trigger.recovery.run_id)
		const hydrateSteps = (
			stepsToHydrate: ReadonlyArray<AutomationRunStep>,
		): Effect.Effect<ReadonlyArray<AutomationRunStep>> => {
			if (outputStorage === undefined || stepsToHydrate.length === 0) {
				return Effect.succeed(stepsToHydrate)
			}
			return Effect.forEach(stepsToHydrate, (step) => {
				const stored = step.stored_output
				if (stored === undefined || step.output !== undefined) {
					return Effect.succeed(step)
				}
				const own = outputStorage.restore({ stored_output: stored })
				return (
					recoverySource === undefined
						? own
						: own.pipe(Effect.catch(() => recoverySource.restore({ stored_output: stored })))
				).pipe(
					Effect.map((restored): AutomationRunStep => ({ ...step, output: restored.output })),
					Effect.orElseSucceed(() => step),
				)
			})
		}
		const hydratedRecordedSteps = yield* hydrateSteps(recordedSteps)
		const hydratedInheritedSteps =
			persistedInheritedSteps === undefined
				? undefined
				: yield* hydrateSteps(persistedInheritedSteps)
		const effectivePriorSteps =
			recordedSteps.length > 0
				? hydratedRecordedSteps
				: params.priorSteps === undefined
					? undefined
					: yield* hydrateSteps(params.priorSteps)
		const stepPositionOffset = recordedSteps.length
		const progress: DriveProgress = {
			totalStepsBudget: Math.max(recordedSteps.length, params.priorSteps?.length ?? 0),
			anyStoredOutputs: recordedSteps.some((step) => step.stored_output !== undefined),
			parkedForWait: false,
			consumedResumedWait: false,
			consumedResumedChild: false,
			consumedResumedEach: false,
			consumedResumedParallel: false,
			currentStep: undefined,
		}

		const checkStopStatus = () =>
			Effect.gen(function* () {
				const at = yield* Clock.currentTimeMillis
				const d = yield* runStub.getDetails()
				if (d.cancel_requested) {
					return { at, stop: "cancelled" as const }
				}
				if (at >= executionDeadline) {
					return { at, stop: "timed_out" as const }
				}
				if (d.spend_stopped) {
					return { at, stop: "budget_exceeded" as const }
				}
				return { at, stop: null }
			})

		const patchPosition = (update: (cur: StoredRunPosition) => StoredRunPosition) =>
			Effect.gen(function* () {
				const d = yield* runStub.getDetails()
				const next = update(parseRunPosition(d.position_json))
				yield* runStub.patchDetails({ position_json: JSON.stringify(next) })
				return next
			})

		let recordedInFlight: { readonly node: string; readonly visit: number } | undefined
		// Records the running node before its action is sent. A run re-driven after a Worker crash
		// resumes at that node, where a claimed write reports its outcome as unconfirmed.
		const markInFlight = Effect.suspend(() => {
			const step = progress.currentStep
			if (
				step === undefined ||
				(recordedInFlight?.node === step.node && recordedInFlight.visit === step.visit)
			) {
				return Effect.void
			}
			recordedInFlight = step
			return Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
				patchPosition((cur) => ({
					...cur,
					// a drive that takes the node up again keeps when it was first marked
					in_flight:
						cur.in_flight?.node === step.node &&
						cur.in_flight.visit === step.visit &&
						cur.in_flight.since !== undefined
							? cur.in_flight
							: { ...step, since: nowMs },
				})),
			)
		})
		const dispatchOnce = <A, E>(
			marker: string,
			effect: Effect.Effect<A, E>,
			unconfirmed: E,
		): Effect.Effect<A, E> =>
			Effect.flatMap(runStub.claimDispatch(`${params.runId}/${marker}`), (claimed) =>
				claimed ? effect : Effect.fail(unconfirmed),
			)

		return {
			recordedSteps,
			persistedInheritedSteps,
			recordedBranchSteps,
			outputStorage,
			hydrateSteps,
			hydratedInheritedSteps,
			effectivePriorSteps,
			stepPositionOffset,
			progress,
			checkStopStatus,
			patchPosition,
			markInFlight,
			dispatchOnce,
		}
	})
}

/** One drive of a run. */
export type RunDrive = Effect.Success<ReturnType<ReturnType<typeof makeOpenDrive>>>
