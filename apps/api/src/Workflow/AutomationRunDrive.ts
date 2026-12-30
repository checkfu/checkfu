import { parseRunTrigger, parseRunPosition, parseRunProgress } from "./AutomationRunRecords.ts"
import * as Exit from "effect/Exit"
import * as Cause from "effect/Cause"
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
import * as Schema from "effect/Schema"
import type { AutomationClientService } from "./AutomationClient.ts"
import type {
	AutomationConfigRecord,
	AutomationDetailsRecord,
	AutomationRunDetailsRecord,
} from "./AutomationStore.ts"
import type { StoredRunTrigger, StoredRunPosition } from "./AutomationRunRecords.ts"

const utf8 = new TextEncoder()

/** The parent and its inline branches share one position. Retry a conflict only while the change still applies. */
export const changeSharedPosition = (
	run: ReturnType<AutomationClientService["forRun"]>,
	change: (position: StoredRunPosition) => StoredRunPosition | undefined,
	initial?: AutomationRunDetailsRecord,
) =>
	Effect.gen(function* () {
		let current = initial ?? (yield* run.getDetails())
		while (!current.cancel_requested) {
			const next = change(parseRunPosition(current.position_json))
			if (next === undefined) {
				return false
			}
			const position_json = JSON.stringify(next)
			current = yield* run.patchDetails({ expectedPosition: current.position_json, position_json })
			if (current.position_json === position_json) {
				return !current.cancel_requested
			}
		}
		return false
	})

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

const OUTPUT_ERASED = "workflow_output_erased"
/** Why a run failed whose step output could not be read, however often it was tried. */
export const outputUnread = (node: string) => ({
	type: "workflow_output_unavailable",
	message: `The stored output of step "${node}" could not be read.`,
})
/** Why a run failed that needed a step output which is no longer stored. */
export const outputErased = (node: string) => ({
	type: OUTPUT_ERASED,
	message: `The stored output of step "${node}" was erased or is no longer kept.`,
})

/** A finished step's output that a drive needs and did not get. */
export const StepOutputMissing = Schema.TaggedStruct("StepOutputMissing", {
	node: Schema.String,
	erased: Schema.Boolean,
})

/** A finished branch of a resumed run, with the branch run it was done in. */
export interface ReusedBranch {
	readonly output: Schema.Json
	readonly branch_id?: string
}

/** Whether a run has its details, or a branch its inputs: they are stored together with its deadline. */
export const isRunSetUp = (position: StoredRunPosition): boolean =>
	position.execution_deadline !== undefined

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
	readonly recoverySourceRunId?: string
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
		readonly runId: string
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
		readonly reusedBranches?: Readonly<Record<string, ReusedBranch>>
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
	/** The failed branches of the fork this run resumes, each with the steps it took. */
	sourceFork:
		| {
				readonly key: string
				readonly failed: Map<
					string,
					{ readonly run_id: string; readonly steps: ReadonlyArray<AutomationRunStep> }
				>
		  }
		| undefined
}

/** Reads what earlier drives recorded of a run, and holds what this drive adds to it. */
export const makeOpenDrive = ({
	automations,
	withRuntime,
	outputsOpt,
}: {
	readonly automations: AutomationClientService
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
										error_type: OUTPUT_ERASED,
										message: "The stored workflow output is no longer kept.",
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
		const persistedInheritedSteps = existingProgress.inherited_steps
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
		// A resumed run carries the steps finished before it, whose outputs earlier runs stored.
		const earlierStorages = yield* Effect.cached(
			Effect.gen(function* () {
				const storages: Array<NonNullable<typeof outputStorage>> = []
				let source = params.trigger.recovery?.run_id
				while (source !== undefined) {
					const storage = makeOutputStorage(params.workspaceId, params.automationId, source)
					if (storage !== undefined) {
						storages.push(storage)
					}
					const meta = yield* automations.forRun(source).getRun()
					source = meta === null ? undefined : parseRunTrigger(meta.triggerJson)?.recovery?.run_id
				}
				return storages
			}),
		)
		const hydrateSteps = (
			stepsToHydrate: ReadonlyArray<AutomationRunStep>,
		): Effect.Effect<ReadonlyArray<AutomationRunStep>, typeof StepOutputMissing.Type> => {
			if (outputStorage === undefined || stepsToHydrate.length === 0) {
				return Effect.succeed(stepsToHydrate)
			}
			return Effect.forEach(stepsToHydrate, (step) =>
				Effect.gen(function* () {
					const { stored_output } = step
					if (stored_output === undefined || step.output !== undefined) {
						return step
					}
					let erased = true
					for (const storages of [Effect.succeed([outputStorage]), earlierStorages]) {
						for (const storage of yield* storages) {
							const read = yield* Effect.exit(storage.restore({ stored_output }))
							if (Exit.isSuccess(read)) {
								return { ...step, output: read.value.output }
							}
							if (Cause.hasInterrupts(read.cause)) {
								return yield* Effect.interrupt
							}
							const refused = Option.getOrUndefined(Cause.findErrorOption(read.cause))
							if (refused?.error_type !== OUTPUT_ERASED) {
								erased = false
								yield* Effect.logWarning(
									"Step output not read",
									params.runId,
									step.node,
									read.cause,
								)
							}
						}
					}
					// kept without its output: the run fails only at a step that reads it
					return erased
						? step
						: yield* Effect.fail(StepOutputMissing.make({ node: step.node, erased: false }))
				}),
			)
		}
		const hydratedRecordedSteps = yield* hydrateSteps(recordedSteps)
		const hydratedInheritedSteps =
			persistedInheritedSteps === undefined
				? undefined
				: yield* hydrateSteps(persistedInheritedSteps)
		// Every drive counts visits and the step limit from all the steps the run has behind it.
		// A branch counts its own alone; what it inherited are its parent's.
		const effectivePriorSteps = params.isInlineBranch
			? hydratedRecordedSteps
			: [...(hydratedInheritedSteps ?? []), ...hydratedRecordedSteps]
		const stepPositionOffset = recordedSteps.length
		const progress: DriveProgress = {
			totalStepsBudget: effectivePriorSteps.length,
			anyStoredOutputs: recordedSteps.some((step) => step.stored_output !== undefined),
			parkedForWait: false,
			consumedResumedWait: false,
			consumedResumedChild: false,
			consumedResumedEach: false,
			consumedResumedParallel: false,
			currentStep: undefined,
			sourceFork: undefined,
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

		// the visits whose cursor this drive has begun to read from: an `each` reads once per item
		const cursorVisits = new Set<string>()

		/** Stores a step's output if it is large, and gives it back as the next steps read it. */
		const keepOutput = (step: string, output: Schema.Json) =>
			Effect.gen(function* () {
				if (outputStorage === undefined) {
					return { output }
				}
				const compacted = yield* outputStorage.compact(step, output)
				const restored = yield* outputStorage.restore(compacted)
				if ("stored_output" in compacted) {
					progress.anyStoredOutputs = true
				}
				return restored
			})

		return {
			recordedSteps,
			cursorVisits,
			persistedInheritedSteps,
			recordedBranchSteps,
			outputStorage,
			keepOutput,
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
