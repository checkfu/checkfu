import { SessionId } from "../Session/Session.id.ts"
import * as Domain from "@alchemy.run/domain"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Schedule from "effect/Schedule"
import { DurableClock, DurableDeferred } from "effect/workflow"
import {
	MAX_AUTOMATION_CHILD_DEPTH,
	MAX_AUTOMATION_CRITERIA_ATTEMPTS,
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	MAX_AUTOMATION_INLINE_OUTPUT_BYTES,
	MAX_AUTOMATION_NODES,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import type {
	AutomationCriteria,
	AutomationNode,
	AutomationRunStep,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import { FenceSessionAdmission } from "../Session/ArchiveSession.command.ts"
import { SendUserInterrupt } from "../Session/SendUserInterrupt.command.ts"
import { Session } from "../Session/Session.aggregate.ts"
import { SessionView } from "../Session/SessionView.view.ts"
import { MessageText } from "../Session/SessionTypes.ts"
import { criteriaArtifactRead, criteriaAttempt, criteriaQuestions } from "./AgentCriteria.ts"
import {
	AutomationId,
	automationRunId,
	inlineWorkflowRunId,
	isInlineWorkflowRunId,
} from "./Automation.id.ts"
import {
	askDecision,
	askWorkflowCriteria,
	automationAgentSignal,
	automationCancelSignal,
	automationChildSignal,
	automationInlineBranchSignal,
	automationWaitSignal,
	callWorkflowTool,
	callStoredTool,
	closeRunExecution,
	commitScriptState,
	completeWorkflowModel,
	executeStatefulCode,
	executeStoredCode,
	executeWorkflowCode,
	executeWorkflowScriptTools,
	executeWorkflowResource,
	finishRunStep,
	interruptWorkflowAgent,
	joinInlineWorkflowFork,
	openRunWait,
	openRunExecution,
	openWorkflowChild,
	readInlineWorkflowPrefix,
	releaseWorkflowChild,
	recordRunResult,
	reserveRunSteps,
	reviseWorkflowAgent,
	sendWorkflowHttp,
	sendStoredHttp,
	startWorkflowAgent,
	startRunStep,
	stageWorkflowSessionCursor,
	stopWorkflowChild,
	stopWorkflowDelegation,
} from "./AutomationRunActivities.ts"
import {
	AutomationState,
	automationStateValues,
	CommitAutomationState,
	fitsAutomationState,
} from "./AutomationState.aggregate.ts"
import {
	AutomationSessionCursors,
	sessionCursorPositions,
	StageAutomationSessionCursor,
} from "./AutomationSessionCursors.aggregate.ts"
import {
	ClaimAutomationSessionCursors,
	ClaimAutomationSessionCursorsDecision,
} from "./ClaimAutomationSessionCursors.decision.ts"
import type { StatefulCodeOutput } from "./AutomationRunActivities.ts"
import {
	AutomationRunControl,
	executionDeadlineReached,
	parallelWorkflowChildren,
} from "./AutomationRunControl.aggregate.ts"
import { AutomationRunDeadline, workflowRunDeadlineSeconds } from "./AutomationRunDeadline.ts"
import {
	makeAutomationRunBranchReader,
	makeAutomationRunProgressReader,
} from "./AutomationRunProgress.view.ts"
import {
	CloseAutomationRunExecution,
	OpenAutomationRunExecution,
	RecordAutomationRunStep,
	RegisterWorkflowAgent,
	RequestAutomationRunCancellation,
	ReleaseWorkflowChild,
	parallelChildActivity,
	decodeRecordedStep,
	encodeRecordedStep,
} from "./AutomationRunLifecycle.command.ts"
import {
	automationWaitTimer,
	OpenAutomationRunWait,
	ResolveAutomationRunWait,
} from "./AutomationRunWait.command.ts"
import {
	evaluateAutomationRun,
	AGENT_UNAVAILABLE,
	AGENT_UNAVAILABLE_MESSAGE,
	automationAgentPin,
	makeAutomationRunExecution,
	resolveAutomationRunJudgment,
} from "./AutomationRunExecution.ts"
import type { AutomationRunTrigger } from "./AutomationRunExecution.ts"
import type { AutomationSnapshot } from "./AutomationView.view.ts"
import { AutomationViewState } from "./AutomationView.view.ts"
import type {
	AutomationAgentResult,
	AutomationEffects,
	GraphOutcome,
	InlineWorkflowBranch,
	JudgmentFailure,
	RenderedAutomationChild,
	RenderedAutomationWait,
} from "./Graph.ts"
import { DEFAULT_DECIDE_MODEL, GraphOutcomeCheckpoint, WORKFLOW_DEADLINE } from "./Graph.ts"
import { JudgmentRefused } from "./Judgment.external.ts"
import { AutomationFired } from "./RunAutomation.command.ts"
import {
	ReserveInlineWorkflowBranch,
	ReserveInlineWorkflowBranchDecision,
	StartParallelWorkflowChild,
	StartParallelWorkflowChildDecision,
	StartWorkflowChild,
	StartWorkflowChildDecision,
	StartWorkflowAgentRevision,
	StartWorkflowAgentRevisionDecision,
} from "./WorkflowDelegation.decisions.ts"
import {
	CancelWorkflowFork,
	JoinWorkflowFork,
	OpenWorkflowFork,
	WorkflowFork,
} from "./WorkflowFork.aggregate.ts"
import {
	SettleWorkflowForkBranch,
	SettleWorkflowForkBranchDecision,
	workflowForkBranchId,
	workflowForkId,
} from "./SettleWorkflowForkBranch.decision.ts"
import { AutomationChildOutcome } from "./WorkflowChild.ts"
import type { PlatformAutomationOrigin } from "./PlatformAutomationTrigger.ts"
import {
	ClaimWorkflowActionDispatch,
	WorkflowActionDispatch,
} from "./WorkflowActionDispatch.aggregate.ts"
import {
	WORKFLOW_MODEL_OUTCOME_UNCONFIRMED,
	WorkflowModel,
	WorkflowModelRefused,
} from "./WorkflowModel.external.ts"
import { WorkflowHttp, WorkflowHttpRefused } from "./WorkflowHttp.external.ts"
import type { WorkflowHttpRequest } from "./WorkflowHttp.external.ts"
import {
	WorkflowCode,
	WorkflowCodeRefused,
	WorkflowScriptDispatch,
} from "./WorkflowCode.external.ts"
import type { WorkflowCodeRequest } from "./WorkflowCode.external.ts"
import {
	WorkflowTool,
	WorkflowToolRefused,
	workflowToolOutcomeUnconfirmed,
} from "./WorkflowTool.external.ts"
import type { WorkflowToolRequest } from "./WorkflowTool.external.ts"
import { WorkflowOutputRefused, WorkflowOutputs } from "./WorkflowOutputs.external.ts"
import type { WorkflowOutputValue } from "./WorkflowOutputs.external.ts"
import {
	makeReadWorkflowRecovery,
	WORKFLOW_RECOVERY_SOURCE_UNAVAILABLE,
} from "./WorkflowRecoveryInputs.ts"
import { WorkflowResourceRefused, WorkflowResources } from "./WorkflowResources.external.ts"
import { ReserveWorkflowSteps, WorkflowStepBudget } from "./WorkflowStepBudget.aggregate.ts"
import { retryWorkflowAction } from "./WorkflowRetry.ts"
import { nodeVisitKey } from "./WorkflowLoop.ts"

const InlineWorkflowRun = Schema.Struct({
	parent_run_id: ResourceId,
	root_run_id: ResourceId,
	activity: Schema.String,
	start: Schema.String,
	prefix: Schema.Array(Schema.Struct({ run_id: ResourceId, steps: NonNegativeInt })).check(
		Schema.isMaxLength(MAX_AUTOMATION_NODES),
	),
	recovery_prefix: Schema.optionalKey(
		NonNegativeInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_NODES)),
	),
	resuming: Schema.optionalKey(Schema.Literal(true)),
})

export class ExecuteAutomationRun extends Domain.Saga("ExecuteAutomationRun", {
	key: ResourceId,
	input: {
		automation_id: AutomationId,
		snapshot: AutomationViewState,
		firing: AutomationFired,
		inline: Schema.optionalKey(InlineWorkflowRun),
	},
}) {}

const childFailure = (error_type: string, message: string) =>
	Effect.fail({ error_type, message, unrecoverable: false } satisfies JudgmentFailure)

const cancelledRun = { kind: "cancelled" } as const
const expiredRun = {
	kind: "failed",
	...WORKFLOW_DEADLINE,
} as const

const workflowStopFailure = (stop: "cancelled" | "timed_out" | null): JudgmentFailure =>
	stop === "cancelled"
		? {
				error_type: "workflow_cancelled",
				message: "The workflow was cancelled.",
				unrecoverable: false,
			}
		: WORKFLOW_DEADLINE

const stateConflict = (
	error_type: "code_state_conflict" | "code_state_limit",
	message: string,
	result: Pick<StatefulCodeOutput, "script_calls">,
) =>
	WorkflowCodeRefused.make({
		error_type,
		message,
		unrecoverable: false,
		...(result.script_calls === undefined ? {} : { script_calls: result.script_calls }),
	})
const outOfState = (result: Pick<StatefulCodeOutput, "script_calls">) =>
	stateConflict(
		"code_state_limit",
		"Automation state exceeds 32 keys or 64 KiB, or has an invalid key.",
		result,
	)

const cursorBusy = WorkflowResourceRefused.make({
	error_type: "workflow_session_cursor_busy",
	message: "Another run is using the Automation’s Session cursor.",
	unrecoverable: false,
})
const cursorLimit = WorkflowResourceRefused.make({
	error_type: "workflow_session_cursor_limit",
	message: "The Automation has exceeded its Session cursor capacity.",
	unrecoverable: false,
})

const utf8 = new TextEncoder()
const criteriaArtifactContent = Schema.is(
	Schema.Struct({ content: Schema.String, version: PositiveInt }),
)
const criteriaRefusal = (error_type: string, message: string) =>
	JudgmentRefused.make({ error_type, message, unrecoverable: false })

type WorkflowOutputOwner = {
	readonly workspace_id: WorkspaceId
	readonly automation_id: AutomationId
	readonly run_id: string
}

const compactRunOutput = (
	outputs: WorkflowOutputs["Service"],
	owner: WorkflowOutputOwner,
	step: string,
	output: Schema.Json,
) =>
	utf8.encode(JSON.stringify(output)).byteLength <= MAX_AUTOMATION_INLINE_OUTPUT_BYTES
		? Effect.succeed<WorkflowOutputValue>({ output })
		: outputs
				.put({ ...owner, step, output })
				.pipe(Effect.map((stored_output): WorkflowOutputValue => ({ stored_output })))

const runOutputStorage = (
	outputs: WorkflowOutputs["Service"],
	owner: WorkflowOutputOwner,
	namespace?: string,
) => {
	const scoped = (step: string) => (namespace === undefined ? step : `${namespace}/${step}`)
	return {
		compact: (step: string, output: Schema.Json) =>
			compactRunOutput(outputs, owner, scoped(step), output),
		reference: (step: string) =>
			outputs.find({ ...owner, step: scoped(step) }).pipe(Effect.map(({ reference }) => reference)),
		beforeDispatch: <E, R>(step: string, send: Effect.Effect<Schema.Json, E, R>) =>
			Effect.gen(function* () {
				const { reference } = yield* outputs.find({ ...owner, step: scoped(step) })
				if (reference !== null) {
					return { stored_output: reference }
				}
				const output = yield* send
				return yield* compactRunOutput(outputs, owner, scoped(step), output)
			}),
		restore: Effect.fnUntraced(function* (value: WorkflowOutputValue) {
			if ("output" in value) {
				return value
			}
			const { stored_output } = value
			const { stored } = yield* outputs.get({ ...owner, reference: stored_output })
			if (stored === null) {
				return yield* Effect.fail(
					WorkflowOutputRefused.make({
						error_type: "workflow_output_unavailable",
						message: "The stored workflow output is unavailable.",
						unrecoverable: false,
					}),
				)
			}
			return { ...stored, stored_output }
		}),
	}
}

type RunOutputStorage = ReturnType<typeof runOutputStorage>

const retryBackoff = (node: string) => (attempt: number, seconds: number) =>
	DurableClock.sleep({
		name: `retry/${node}/${attempt}`,
		duration: seconds * 1000,
		inMemoryThreshold: 0,
	})

const runAction = <E extends WorkflowToolRefused | typeof WorkflowHttpRefused.Type, R>(
	id: string,
	retry: WorkflowToolRequest["retry"],
	run: (attemptId: string) => Effect.Effect<WorkflowOutputValue, E | WorkflowOutputRefused, R>,
	storage: RunOutputStorage | undefined,
) =>
	Effect.gen(function* () {
		const result =
			retry === undefined
				? { output: yield* run(id) }
				: yield* retryWorkflowAction(
						retry,
						(attempt) => run(`${id}/attempt-${attempt}`),
						retryBackoff(id),
					)
		const { output: value, ...trace } = result
		if (storage !== undefined) {
			return { ...trace, ...(yield* storage.restore(value)) }
		}
		if ("output" in value) {
			return { ...trace, output: value.output }
		}
		return yield* Effect.die("An inline workflow action returned a stored output.")
	})
export const ExecuteAutomationRunLive = ExecuteAutomationRun.toLayer(
	Effect.gen(function* () {
		const executions = yield* ExecuteAutomationRun
		const controls = yield* AutomationRunControl
		const forks = yield* WorkflowFork
		const settleFork = yield* SettleWorkflowForkBranchDecision
		const reserveBranch = yield* ReserveInlineWorkflowBranchDecision
		const stepBudgets = yield* WorkflowStepBudget
		const digest = yield* Digest.Digest
		const dispatches = yield* WorkflowActionDispatch
		const automationStates = yield* AutomationState
		const sessionCursors = yield* AutomationSessionCursors
		const claimSessionCursors = yield* ClaimAutomationSessionCursorsDecision
		const readProgress = yield* makeAutomationRunProgressReader
		const readRecovery = yield* makeReadWorkflowRecovery
		const readBranches = yield* makeAutomationRunBranchReader
		const sessions = yield* Session
		const sessionViews = yield* SessionView
		const children = yield* StartWorkflowChildDecision
		const parallelChildren = yield* StartParallelWorkflowChildDecision
		const revisions = yield* StartWorkflowAgentRevisionDecision
		const random = yield* SecureRandom.SecureRandom
		const judgment = yield* resolveAutomationRunJudgment
		const execution = yield* makeAutomationRunExecution(judgment)
		const normalDeadline = yield* AutomationRunDeadline
		const http = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowHttp))
		const code = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowCode))
		const tools = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowTool))
		const model = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowModel))
		const outputs = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowOutputs))
		const resources = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowResources))
		const cancelChild = (run_id: string) =>
			controls.send(new RequestAutomationRunCancellation({ run_id })).pipe(Effect.asVoid)
		const stopAgent = Effect.fnUntraced(function* (
			key: string,
			session_id: SessionId,
			turn: number,
		) {
			// A first admission and its fence contend on the same session stream.
			const { stream, version, events } = yield* sessions.send(
				new FenceSessionAdmission({ session_id }),
			)
			if (events.length > 0) {
				return
			}
			const ref = Session.ref(session_id)
			// The workflow ownership link is set at admission. Later turns cannot change it.
			const projected = yield* sessionViews.get(ref)
			const view = Option.isSome(projected)
				? projected
				: yield* sessionViews.get(ref, { atLeast: { stream, version } })
			const link = Option.getOrUndefined(view)?.automation_run
			if ((link?.branch_id ?? link?.run_id) !== key) {
				return
			}
			yield* sessions
				.send(new SendUserInterrupt({ session_id, expected_turn: turn }), {
					commandId: `workflow-stop/${key}/${turn}`,
				})
				.pipe(Effect.ignore)
		})
		const executionStatus = Effect.fnUntraced(function* (key: string) {
			const state = yield* controls.get(key)
			const at = yield* Clock.currentTimeMillis
			const stop =
				state.cancellation_requested === true || state.stop === "cancelled"
					? ("cancelled" as const)
					: executionDeadlineReached(state.execution_deadline, at)
						? ("timed_out" as const)
						: null
			return { at, stop }
		})
		const interruptibleAction = <A, E, R>(
			key: string,
			action: Effect.Effect<A, E, R>,
			refused: (failure: JudgmentFailure) => E,
		) =>
			Effect.gen(function* () {
				// A durable wake can arrive after a cancellation has already committed.
				const current = yield* executionStatus(key)
				if (current.stop !== null) {
					return yield* Effect.fail(refused(workflowStopFailure(current.stop)))
				}
				return yield* Effect.raceFirst(
					action,
					executionStatus(key).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("350 millis"),
							until: ({ stop }) => stop !== null,
						}),
						Effect.flatMap(({ stop }) => Effect.fail(refused(workflowStopFailure(stop)))),
					),
				)
			})
		const claimDispatch = Effect.fn(function* (action_id: string) {
			// A replay has a fresh command identity and cannot reuse an earlier claim receipt.
			const commandId = yield* random.uuidV4()
			return yield* dispatches
				.send(new ClaimWorkflowActionDispatch({ action_id }), { commandId })
				.pipe(
					Effect.map(({ events }) => events.length > 0),
					Effect.catchTag("CommandIdReused", () => Effect.succeed(false)),
				)
		})
		const dispatchOnce = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>, unconfirmed: E) =>
			Effect.flatMap(claimDispatch(key), (claimed) => (claimed ? effect : Effect.fail(unconfirmed)))

		const executeCode = (
			key: string,
			id: string,
			workspace_id: WorkspaceId,
			request: WorkflowCodeRequest,
		) => {
			if (code === undefined) {
				return Effect.fail(
					WorkflowCodeRefused.make({
						error_type: "code_unavailable",
						message: "The workflow script sandbox is unavailable.",
						unrecoverable: false,
					}),
				)
			}
			const call_id = `${key}/${id}`
			const operation = interruptibleAction(
				key,
				code.run({ call_id, workspace_id, request }),
				(failure) => WorkflowCodeRefused.make(failure),
			)
			if (Object.keys(request.tools ?? {}).length === 0) {
				return operation
			}
			const marker = `${call_id}/script-writes`
			return operation.pipe(
				Effect.provideService(WorkflowScriptDispatch, {
					claimed: Effect.map(dispatches.get(marker), ({ claimed }) => claimed),
					claim: claimDispatch(marker),
				}),
			)
		}

		const runCode = (
			key: string,
			id: string,
			workspace: WorkspaceId,
			request: WorkflowCodeRequest,
		) => {
			const operation = executeCode(key, id, workspace, request)
			return Object.keys(request.tools ?? {}).length === 0
				? executeWorkflowCode(
						id,
						Effect.map(operation, ({ output }) => output),
					).pipe(Effect.map((output) => ({ output })))
				: executeWorkflowScriptTools(id, operation)
		}

		const runStatefulCode = Effect.fnUntraced(function* (
			key: string,
			id: string,
			automation: { readonly id: AutomationId; readonly workspace_id: WorkspaceId },
			request: WorkflowCodeRequest,
			storage: RunOutputStorage | undefined,
		) {
			const automation_id = automation.id
			const execute = Effect.gen(function* () {
				const current = yield* automationStates.get(automation_id)
				if (current.sealed) {
					return yield* Effect.fail(
						stateConflict("code_state_conflict", "Automation state was erased.", {}),
					)
				}
				const state = automationStateValues(current.values)
				const { state_writes, ...output } = yield* executeCode(key, id, automation.workspace_id, {
					...request,
					...(storage === undefined ? {} : { large_outputs: true as const }),
					state,
				})
				if (
					state_writes === undefined ||
					(Object.keys(state_writes.set).length === 0 && state_writes.delete.length === 0)
				) {
					return output
				}
				const next = new Map(Object.entries(state))
				for (const deleted of state_writes.delete) {
					next.delete(deleted)
				}
				for (const [name, value] of Object.entries(state_writes.set)) {
					next.set(name, value)
				}
				const values = JSON.stringify(Object.fromEntries(next))
				if (!fitsAutomationState(values)) {
					return yield* Effect.fail(outOfState(output))
				}
				return { ...output, commit: { revision: current.revision, values } }
			})
			const { commit, ...result } =
				storage === undefined
					? yield* executeStatefulCode(id, execute)
					: yield* executeStoredCode(
							id,
							execute.pipe(
								Effect.flatMap(({ output, ...meta }) =>
									storage.compact(id, output).pipe(Effect.map((value) => ({ ...meta, value }))),
								),
							),
						).pipe(
							Effect.flatMap(({ value, ...meta }) =>
								storage.restore(value).pipe(Effect.map((restored) => ({ ...meta, ...restored }))),
							),
						)
			if (commit !== undefined) {
				yield* commitScriptState(
					id,
					Effect.gen(function* () {
						const { stop } = yield* executionStatus(key)
						if (stop !== null) {
							return yield* Effect.fail(WorkflowCodeRefused.make(workflowStopFailure(stop)))
						}
						yield* automationStates
							.send(
								new CommitAutomationState({
									automation_id,
									expected_revision: commit.revision,
									values: commit.values,
								}),
								{ commandId: `script-state/${key}/${id}` },
							)
							.pipe(
								Effect.catchTags({
									AutomationStateOverBudget: () => Effect.fail(outOfState(result)),
									AutomationStateConflict: () =>
										Effect.fail(
											stateConflict(
												"code_state_conflict",
												"Automation state changed while the script was running.",
												result,
											),
										),
									CommandIdReused: Effect.die,
								}),
							)
					}),
				)
			}
			return result
		})

		const runTool = (
			key: string,
			id: string,
			workspace_id: WorkspaceId,
			request: WorkflowToolRequest,
			large_outputs?: true,
		) => {
			if (tools === undefined) {
				return Effect.fail(
					WorkflowToolRefused.make({
						error_type: "tool_unavailable",
						message: "Workflow tools are unavailable on this deployment.",
						unrecoverable: false,
					}),
				)
			}
			const call_id = `${key}/${id}`
			const execute = interruptibleAction(
				key,
				tools.call({
					call_id,
					workspace_id,
					request,
					...(large_outputs === undefined ? {} : { large_outputs }),
				}),
				(failure) => WorkflowToolRefused.make({ ...failure, unrecoverable: false }),
			)
			return Effect.map(
				request.idempotent === true
					? execute
					: dispatchOnce(call_id, execute, workflowToolOutcomeUnconfirmed),
				({ output }) => output,
			)
		}
		const sendHttp = (
			key: string,
			id: string,
			workspace_id: WorkspaceId,
			request: typeof WorkflowHttpRequest.Type,
			large_outputs?: true,
		) => {
			if (http === undefined) {
				return Effect.fail(
					WorkflowHttpRefused.make({
						error_type: "http_unavailable",
						message: "HTTP workflow actions are unavailable on this deployment.",
						unrecoverable: false,
					}),
				)
			}
			const call_id = `${key}/${id}`
			const execute = interruptibleAction(
				key,
				http.send({
					call_id,
					workspace_id,
					request,
					...(large_outputs === undefined ? {} : { large_outputs }),
				}),
				(failure) => WorkflowHttpRefused.make({ ...failure, unrecoverable: false }),
			)
			return Effect.map(
				request.method === "GET" || request.method === "HEAD"
					? execute
					: dispatchOnce(
							call_id,
							execute,
							WorkflowHttpRefused.make({
								error_type: "http_outcome_unconfirmed",
								message:
									"Check the HTTP destination to confirm whether the previous request took effect.",
								unrecoverable: false,
							}),
						),
				({ output }) => output,
			)
		}
		const toolAction = (
			key: string,
			id: string,
			workspace: WorkspaceId,
			options: WorkflowToolRequest,
			storage: RunOutputStorage | undefined,
		) => {
			const { retry, ...request } = options
			return runAction(
				id,
				request.idempotent === true ? retry : undefined,
				(attempt) =>
					storage === undefined
						? callWorkflowTool(attempt, runTool(key, attempt, workspace, request)).pipe(
								Effect.map((output) => ({ output })),
							)
						: callStoredTool(
								attempt,
								storage.beforeDispatch(attempt, runTool(key, attempt, workspace, request, true)),
							),
				storage,
			)
		}
		const httpAction = (
			key: string,
			id: string,
			workspace: WorkspaceId,
			options: typeof WorkflowHttpRequest.Type,
			storage: RunOutputStorage | undefined,
		) => {
			const { retry, ...request } = options
			return runAction(
				id,
				request.method === "GET" || request.method === "HEAD" ? retry : undefined,
				(attempt) =>
					storage === undefined
						? sendWorkflowHttp(attempt, sendHttp(key, attempt, workspace, request)).pipe(
								Effect.map((output) => ({ output })),
							)
						: sendStoredHttp(
								attempt,
								storage.beforeDispatch(attempt, sendHttp(key, attempt, workspace, request, true)),
							),
				storage,
			)
		}

		const awaitWorkflowChild = Effect.fn(function* (
			key: string,
			id: string,
			child: string,
			timeout: number,
			release: boolean,
		) {
			const outcome = yield* DurableDeferred.raceAll({
				name: `child-resolution/${id}`,
				success: Schema.NullOr(AutomationChildOutcome),
				error: Schema.Never,
				effects: [
					DurableDeferred.await(automationChildSignal(id)),
					DurableClock.sleep({
						name: `child-timeout/${id}`,
						duration: timeout * 1000,
						inMemoryThreshold: 0,
					}).pipe(Effect.as(null)),
				],
			})
			if (outcome === null) {
				yield* stopWorkflowChild(id, cancelChild(child))
			}
			if (release) {
				yield* releaseWorkflowChild(
					id,
					controls
						.send(new ReleaseWorkflowChild({ run_id: key, child_run_id: child }))
						.pipe(Effect.asVoid),
				)
			}
			if (outcome === null) {
				return yield* childFailure(
					"workflow_child_timeout",
					`Child run ${child} did not finish before the deadline.`,
				)
			}
			if (outcome.status === "failed" || outcome.status === "cancelled") {
				return yield* childFailure(
					"workflow_child_failed",
					`Child run ${child} ${outcome.status}${outcome.error === undefined ? "." : ` (${outcome.error}).`}`,
				)
			}
			return { run_id: child, ...outcome }
		})
		const startChild = Effect.fn(function* (
			key: string,
			workspaceId: WorkspaceId,
			ancestors: ReadonlyArray<AutomationId>,
			activity: string,
			request: RenderedAutomationChild,
			position: number,
			platform_origin?: PlatformAutomationOrigin,
			mode?: "iterate" | { readonly branch: number },
		) {
			if (
				ancestors.length > MAX_AUTOMATION_CHILD_DEPTH ||
				ancestors.includes(request.automation_id) ||
				platform_origin?.ancestors.includes(request.automation_id)
			) {
				return yield* childFailure(
					"workflow_child_cycle_or_depth",
					"The child automation would repeat an ancestor or exceed the nesting limit.",
				)
			}
			const branch = typeof mode === "object" ? mode.branch : undefined
			const id = branch === undefined ? activity : parallelChildActivity(position, branch)
			const input = {
				automation_id: request.automation_id,
				workspace_id: workspaceId,
				position,
				delivery: { source: "manual", body: request.body },
				...(platform_origin === undefined ? {} : { platform_origin }),
			}
			const options = { commandId: `workflow-child/${key}/${id}` }
			const start =
				branch === undefined
					? children.send(
							new StartWorkflowChild({
								...input,
								parent: { run_id: key, activity: id, ancestors },
							}),
							options,
						)
					: parallelChildren.send(
							new StartParallelWorkflowChild({
								...input,
								branch,
								parent: { run_id: key, ancestors },
							}),
							options,
						)
			const child = yield* openWorkflowChild(
				id,
				Effect.gen(function* () {
					const { events } = yield* start
					const firing = events.find((event) => event._tag === "automation.fired")
					return firing === undefined ? null : automationRunId(request.automation_id, firing.run)
				}),
			)
			if (child === null) {
				return yield* childFailure(
					"workflow_child_unavailable",
					"The child automation could not be started.",
				)
			}
			return { join: awaitWorkflowChild(key, id, child, request.timeout, mode === "iterate") }
		})
		const prepareWait = Effect.fn(function* (
			run_id: string,
			automation_id: AutomationId,
			trigger: AutomationFired["trigger"],
			node: string,
			request: RenderedAutomationWait,
			visit: number,
		) {
			const duration = request.seconds * 1000
			const token = request.kind === "signal" ? yield* random.uuidV4() : undefined
			const occurrence = visit === 1 ? {} : { visit }
			yield* controls
				.send(
					new OpenAutomationRunWait({
						run_id,
						automation_id,
						trigger,
						duration,
						wait: {
							node,
							...occurrence,
							kind: request.kind,
							message: request.message,
							deadline: 0,
							...(token === undefined ? {} : { token }),
						},
					}),
					{ commandId: `wait:${nodeVisitKey(node, visit)}` },
				)
				.pipe(
					Effect.catchTag("CommandIdReused", (error) =>
						Effect.flatMap(controls.get(run_id), ({ wait }) =>
							wait?.node === node &&
							(wait.visit ?? 1) === visit &&
							wait.kind === request.kind &&
							wait.message === request.message
								? Effect.void
								: Effect.die(error),
						),
					),
				)
			const { wait, resolution } = yield* controls.get(run_id)
			if (wait?.node === node && (wait.visit ?? 1) === visit && resolution === null) {
				yield* controls.schedule(
					new ResolveAutomationRunWait({
						run_id,
						node,
						...occurrence,
						resolution: wait.kind === "delay" ? "elapsed" : "timed_out",
						at: wait.deadline,
					}),
					{ at: DateTime.makeUnsafe(wait.deadline), commandId: automationWaitTimer(node, visit) },
				)
			}
		})
		const waitFor = Effect.fn(function* (
			run_id: string,
			automation_id: AutomationId,
			trigger: AutomationFired["trigger"],
			node: string,
			request: RenderedAutomationWait,
			visit: number,
		) {
			const activity = nodeVisitKey(node, visit)
			yield* openRunWait(
				activity,
				prepareWait(run_id, automation_id, trigger, node, request, visit),
			)
			return yield* DurableDeferred.await(automationWaitSignal(activity))
		})
		const waitForAgentTurn = Effect.fn(function* (
			key: string,
			label: string,
			session_id: SessionId,
			turn: number,
			timeoutSeconds: number,
		) {
			const signal = automationAgentSignal(session_id, turn)
			const timeout = Effect.gen(function* () {
				yield* DurableClock.sleep({
					name: `agent-timeout/${label}`,
					duration: timeoutSeconds * 1000,
					inMemoryThreshold: 0,
				})
				return {
					exit: "error" as const,
					error: {
						type: "workflow_agent_timeout",
						message: "The agent did not finish before its timeout.",
					},
				}
			})
			const settled = yield* DurableDeferred.raceAll({
				name: `agent-resolution/${label}`,
				success: signal.successSchema,
				error: Schema.Never,
				effects: [DurableDeferred.await(signal), timeout],
			})
			if (settled.error?.type === "workflow_agent_timeout") {
				yield* interruptWorkflowAgent(label, stopAgent(key, session_id, turn))
			}
			return settled
		})
		const readCriteriaArtifact = Effect.fnUntraced(function* (
			key: string,
			snapshot: AutomationSnapshot,
			step: string,
			source: NonNullable<AutomationCriteria["source"]>,
		) {
			if (resources === undefined) {
				return yield* Effect.fail(
					criteriaRefusal(
						"workflow_criteria_artifact_unavailable",
						"Artifact criteria are unavailable.",
					),
				)
			}
			if (
				!Schema.is(ResourceId)(source.artifact_id) ||
				!Schema.is(MessageText)(source.revision_prompt)
			) {
				return yield* Effect.fail(
					criteriaRefusal(
						"workflow_criteria_artifact_invalid",
						"Render a valid Artifact ID and revision prompt for criteria.",
					),
				)
			}
			const { exit, output } = yield* resources
				.execute({
					workspace_id: snapshot.workspace_id,
					automation_id: snapshot.id,
					run_id: key,
					step,
					request: criteriaArtifactRead(source),
				})
				.pipe(Effect.mapError((failure) => criteriaRefusal(failure.error_type, failure.message)))
			if (exit !== "out" || !criteriaArtifactContent(output)) {
				return yield* Effect.fail(
					criteriaRefusal(
						"workflow_criteria_artifact_missing",
						"The Artifact file for criteria is missing.",
					),
				)
			}
			if (utf8.encode(output.content).byteLength > MAX_AUTOMATION_DECISION_INPUT_BYTES) {
				return yield* Effect.fail(
					criteriaRefusal(
						"workflow_criteria_artifact_too_large",
						"The Artifact file for criteria exceeds 64 KiB.",
					),
				)
			}
			return {
				state: output.content,
				artifact: { artifact_id: source.artifact_id, path: source.path, version: output.version },
			}
		})
		const runAgent = Effect.fn(function* (
			key: string,
			trigger: AutomationRunTrigger & { readonly state: AutomationSnapshot },
			id: string,
			node: Extract<AutomationNode, { readonly type: "agent" }>,
			steps: ReadonlyArray<AutomationRunStep>,
			visit: number,
			prefixLength: number,
			rootRunId: string | undefined,
		) {
			const agent = automationAgentPin(trigger.state, node)
			if (agent === null) {
				return {
					exit: "error",
					error: { type: AGENT_UNAVAILABLE, message: AGENT_UNAVAILABLE_MESSAGE },
				} satisfies AutomationAgentResult
			}
			const activity = nodeVisitKey(id, visit)
			const position = steps.length + 1 - prefixLength
			const sessionPrefix = rootRunId === undefined ? trigger.event.session_id : `sess_${key}`
			const session_id = SessionId.make(`${sessionPrefix}${visit === 1 ? "" : `_${visit}`}_${id}`)
			const open = yield* startWorkflowAgent(
				activity,
				Effect.gen(function* () {
					const { events } = yield* controls
						.send(new RegisterWorkflowAgent({ run_id: key, position, session_id }), {
							commandId: `workflow-agent/${activity}`,
						})
						.pipe(Effect.catchTag("CommandIdReused", () => Effect.succeed({ events: [] })))
					if (events.length === 0) {
						return {
							opened: false as const,
							error_type: "workflow_stopped",
							message: "The workflow no longer owns this step.",
							unrecoverable: false,
						}
					}
					return yield* execution.openAgent(trigger, session_id, node, steps, {
						run_id: rootRunId ?? key,
						automation_id: trigger.source.id,
						...(rootRunId === undefined ? {} : { branch_id: key }),
						node: id,
					})
				}),
			)
			if (!open.opened) {
				return {
					exit: "error",
					error: { type: open.error_type, message: open.message },
				} satisfies AutomationAgentResult
			}
			const admitted = { session_id, agent }
			const criteria = node.criteria
			const trace: Array<NonNullable<AutomationRunStep["criteria"]>[number]> = []
			let turn = 1
			let attempt = 1
			for (;;) {
				// A repeated visit includes a turn suffix even on its first turn, so
				// it cannot reuse an earlier visit's revision outcome.
				const turnActivity = visit === 1 && turn === 1 ? activity : `${activity}/${turn}`
				const reply = yield* waitForAgentTurn(
					key,
					turnActivity,
					session_id,
					turn,
					node.timeout ?? 3600,
				)
				if (reply.exit !== "done" || criteria === undefined) {
					return {
						...reply,
						...admitted,
						...(trace.length === 0 ? {} : { criteria: trace }),
					} satisfies AutomationAgentResult
				}
				const review = interruptibleAction(
					key,
					Effect.gen(function* () {
						const { state, ...source } =
							criteria.source === undefined
								? { state: reply.output ?? "" }
								: yield* readCriteriaArtifact(
										key,
										trigger.state,
										`${activity}/criteria/${attempt}`,
										criteria.source,
									)
						const answer = yield* judgment.askMany({
							automation_id: trigger.source.id,
							run: trigger.event.run,
							node: id,
							model: DEFAULT_DECIDE_MODEL,
							state,
							questions: criteriaQuestions(criteria),
							...(criteria.provider_credential_id === undefined
								? {}
								: { provider_credential_id: criteria.provider_credential_id }),
						})
						return { ...answer, ...source }
					}),
					(failure) => JudgmentRefused.make(failure),
				)
				const answer = yield* Effect.result(askWorkflowCriteria(activity, attempt, review))
				if (Result.isFailure(answer)) {
					return {
						...reply,
						exit: "error",
						...admitted,
						criteria: trace,
						error: { type: answer.failure.error_type, message: answer.failure.message },
					} satisfies AutomationAgentResult
				}
				const reviewed = criteriaAttempt(criteria, attempt, answer.success)
				if (reviewed === null) {
					return {
						...reply,
						exit: "error",
						...admitted,
						criteria: trace,
						error: {
							type: "judgment_invalid",
							message: "The model did not return a probability for every criterion.",
						},
					} satisfies AutomationAgentResult
				}
				trace.push(reviewed.trace)
				if (reviewed.revise.length === 0) {
					return { ...reply, ...admitted, criteria: trace } satisfies AutomationAgentResult
				}
				if (attempt >= (criteria.max_attempts ?? 3)) {
					return {
						...reply,
						exit: "not_met",
						...admitted,
						criteria: trace,
					} satisfies AutomationAgentResult
				}
				const message = [
					criteria.source?.revision_prompt ?? "Revise your previous reply to meet these checks.",
					...reviewed.revise,
				].join("\n")
				if (!Schema.is(MessageText)(message)) {
					return {
						...reply,
						exit: "error",
						...admitted,
						criteria: trace,
						error: {
							type: "workflow_criteria_revision_invalid",
							message: "The rendered revision prompt and checks exceed the Session message limit.",
						},
					} satisfies AutomationAgentResult
				}
				const next = yield* reviseWorkflowAgent(
					activity,
					attempt,
					revisions
						.send(
							new StartWorkflowAgentRevision({
								run_id: key,
								position,
								session_id,
								previous_turn: turn,
								message,
							}),
							{
								commandId: `workflow-revision/${key}/${activity}/${attempt}`,
							},
						)
						.pipe(
							Effect.map(
								({ events }) =>
									events.find((event) => event._tag === "session.status_running")?.turn ?? null,
							),
						),
				)
				if (next === null || next !== turn + 1 || next > MAX_AUTOMATION_CRITERIA_ATTEMPTS) {
					return {
						...reply,
						exit: "error",
						...admitted,
						criteria: trace,
						error: {
							type: "workflow_agent_revision_failed",
							message: "The agent session could not accept the revision.",
						},
					} satisfies AutomationAgentResult
				}
				attempt += 1
				turn = next
			}
		})
		return Effect.fn(function* ({
			key,
			automation_id,
			snapshot: firingSnapshot,
			firing,
			inline,
		}: typeof ExecuteAutomationRun.workflow.payloadSchema.Type) {
			// On replay, reload the source so a cached activity cannot restore erased inputs.
			const recovery =
				firing.recovery === undefined
					? undefined
					: yield* readRecovery(automation_id, firingSnapshot, firing)
			const snapshot = recovery?.snapshot ?? firingSnapshot
			const path = recovery?.path
			const scopes = path === undefined ? undefined : [...path.path, path.leaf]
			const inheritedRecovery = inline?.recovery_prefix ?? 0
			const resuming = inline === undefined || inline.resuming === true
			const resumed = resuming ? scopes?.[inheritedRecovery] : undefined
			const resumeFork = resuming ? path?.path[inheritedRecovery] : undefined
			const recoveryPrefix = inheritedRecovery + (resumed === undefined ? 0 : 1)
			const priorSteps =
				scopes === undefined
					? recovery?.priorSteps
					: scopes.slice(0, recoveryPrefix).flatMap((scope) => scope.priorSteps)
			const trigger = {
				source: { id: automation_id },
				state: snapshot,
				event: firing,
				...(recovery === undefined
					? {}
					: {
							inputEvent: recovery.inputEvent,
							...(priorSteps === undefined ? {} : { priorSteps }),
						}),
			}
			if (
				snapshot.graph === undefined &&
				firing.replay === undefined &&
				firing.recovery === undefined &&
				firing.parent === undefined &&
				inline === undefined
			) {
				yield* recordRunResult(execution.execute(trigger))
				return
			}
			const deadline = workflowRunDeadlineSeconds(snapshot.graph, normalDeadline)
			const mayRun = yield* openRunExecution(
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					const parent =
						inline === undefined ? undefined : yield* controls.get(inline.parent_run_id)
					if (
						parent !== undefined &&
						(parent.stop !== undefined || parent.cancellation_requested === true)
					) {
						return false
					}
					yield* controls.send(
						new OpenAutomationRunExecution({
							run_id: key,
							automation_id,
							trigger: firing.trigger,
							deadline: Math.min(
								now + deadline * 1000,
								parent?.execution_deadline ?? Number.POSITIVE_INFINITY,
							),
						}),
					)
					return !(yield* controls.get(key)).cancellation_requested
				}),
			)
			const storage =
				outputs === undefined || firing.stored_outputs !== true
					? undefined
					: runOutputStorage(
							outputs,
							{
								workspace_id: snapshot.workspace_id,
								automation_id,
								run_id: inline?.root_run_id ?? key,
							},
							inline === undefined ? undefined : key,
						)
			const inherited =
				inline === undefined
					? Effect.succeed([])
					: Effect.gen(function* () {
							const prefixes = yield* readInlineWorkflowPrefix(
								Effect.forEach(inline.prefix, ({ run_id, steps }) => readProgress(run_id, steps)),
							)
							return yield* Effect.forEach(prefixes.flat(), (step) =>
								step.stored_output === undefined || storage === undefined
									? Effect.succeed(step)
									: storage
											.restore({ stored_output: step.stored_output })
											.pipe(Effect.map(({ output }) => ({ ...step, output }))),
							)
						})
			const cursorOwner = inline?.root_run_id ?? key
			const toForkId = (position: number) => workflowForkId(key, position)
			const startInline = Effect.fnUntraced(function* (branch: InlineWorkflowBranch) {
				const resumeBranch =
					resumeFork?.node === branch.activity && branch.name === resumeFork.branch
				const resumeAt = resumeBranch ? scopes?.[recoveryPrefix]?.node : undefined
				if (resumeBranch && resumeAt === undefined) {
					return yield* childFailure(
						WORKFLOW_RECOVERY_SOURCE_UNAVAILABLE.error_type,
						WORKFLOW_RECOVERY_SOURCE_UNAVAILABLE.message,
					)
				}
				const fork_id = toForkId(branch.position)
				const activity = parallelChildActivity(branch.position, branch.branch)
				const child = yield* openWorkflowChild(
					activity,
					Effect.gen(function* () {
						const hash = yield* digest.digestHex(
							Digest.sha256,
							utf8.encode(workflowForkBranchId(fork_id, branch.branch)),
						)
						const branch_run_id = inlineWorkflowRunId(hash)
						const receipt = yield* reserveBranch
							.send(
								new ReserveInlineWorkflowBranch({
									run_id: key,
									position: branch.position,
									branch: branch.branch,
									branch_run_id,
								}),
								{ commandId: `inline-workflow-branch/${activity}` },
							)
							.pipe(Effect.orDie)
						if (receipt.events.length === 0) {
							return null
						}
						yield* forks.send(new OpenWorkflowFork({ fork_id, expected: branch.expected }))
						if ((yield* forks.get(fork_id)).phase !== "open") {
							return null
						}
						yield* executions.start(branch_run_id, {
							automation_id,
							snapshot: firingSnapshot,
							firing,
							inline: {
								parent_run_id: key,
								root_run_id: inline?.root_run_id ?? key,
								activity,
								start: resumeAt ?? branch.start,
								prefix: [...(inline?.prefix ?? []), { run_id: key, steps: branch.position - 1 }],
								...(scopes === undefined ? {} : { recovery_prefix: recoveryPrefix }),
								...(resumeAt === undefined ? {} : { resuming: true as const }),
							},
						})
						return branch_run_id
					}),
				)
				if (child === null) {
					return yield* childFailure("workflow_branch_unavailable", "The branch could not start.")
				}
				const join = Effect.gen(function* () {
					const outcome = yield* DurableDeferred.await(automationInlineBranchSignal(activity))
					if (outcome.kind === "failed") {
						return yield* Effect.fail(outcome)
					}
					if (outcome.kind === "cancelled" || outcome.kind === "waiting") {
						return yield* childFailure("workflow_branch_incomplete", "The branch did not finish.")
					}
					return outcome.kind === "completed"
						? { status: "succeeded", result: outcome.result ?? null }
						: { status: outcome.kind === "agent" ? "started" : "skipped" }
				})
				return { join, branch_id: child }
			})
			const ask = (input: Parameters<typeof judgment.ask>[0], activity: string) =>
				askDecision(
					activity,
					interruptibleAction(key, judgment.ask(input), (failure) => JudgmentRefused.make(failure)),
				)
			const workflowEffects = (prefixStepCount: number) =>
				({
					...(priorSteps === undefined ? {} : { priorSteps }),
					reserveSteps: (activity, count) =>
						reserveRunSteps(
							activity,
							stepBudgets
								.send(
									new ReserveWorkflowSteps({ run_id: inline?.root_run_id ?? key, steps: count }),
									{
										commandId: `workflow-step-budget/${key}/${activity}`,
									},
								)
								.pipe(
									Effect.map(({ events }) => events.length > 0),
									Effect.orDie,
								),
						),
					...(storage === undefined
						? {}
						: {
								storeOutput: (id, output) =>
									storage
										.compact(id, output)
										.pipe(
											Effect.map((value) =>
												"stored_output" in value ? value.stored_output : undefined,
											),
										),
							}),
					model: (step, request) =>
						Effect.gen(function* () {
							if (model === undefined || storage === undefined) {
								return yield* Effect.fail(
									WorkflowModelRefused.make({
										error_type: "workflow_model_unavailable",
										message: "Workflow model steps are unavailable.",
										unrecoverable: false,
									}),
								)
							}
							const complete = interruptibleAction(
								key,
								model.complete({ workspace_id: snapshot.workspace_id, request }),
								(failure) => WorkflowModelRefused.make({ ...failure, unrecoverable: false }),
							)
							const guarded = dispatchOnce(
								`${key}/${step}`,
								complete,
								WORKFLOW_MODEL_OUTCOME_UNCONFIRMED,
							)
							const { value, ...usage } = yield* completeWorkflowModel(
								step,
								Effect.gen(function* () {
									const reference = yield* storage.reference(step)
									if (reference !== null) {
										return { value: { stored_output: reference } }
									}
									const { output, ...usage } = yield* guarded
									return { value: yield* storage.compact(step, output), ...usage }
								}),
							)
							return { ...(yield* storage.restore(value)), ...usage }
						}),
					resource: (node, step, request) =>
						Effect.gen(function* () {
							if (resources === undefined || storage === undefined) {
								return yield* Effect.fail(
									WorkflowResourceRefused.make({
										error_type: "workflow_resource_unavailable",
										message: "Workflow resource steps are unavailable.",
										unrecoverable: false,
									}),
								)
							}
							const cursor =
								request.type === "sessions"
									? JSON.stringify([node, request.agent_id, request.status ?? null])
									: null

							const action = interruptibleAction(
								key,
								Effect.gen(function* () {
									if (cursor !== null) {
										yield* claimSessionCursors
											.send(
												new ClaimAutomationSessionCursors({
													automation_id,
													run_id: cursorOwner,
												}),
											)
											.pipe(
												Effect.retry({
													times: 10,
													schedule: Schedule.spaced("100 millis"),
													while: (error) => error._tag === "AutomationSessionCursorBusy",
												}),
												Effect.catchTag("AutomationSessionCursorBusy", () =>
													Effect.fail(cursorBusy),
												),
											)
									}
									const position =
										cursor === null
											? undefined
											: sessionCursorPositions((yield* sessionCursors.get(automation_id)).staged)[
													cursor
												]
									return yield* resources.execute({
										workspace_id: snapshot.workspace_id,
										automation_id,
										run_id: key,
										step,
										request,
										...(position === undefined ? {} : { position }),
									})
								}),
								(failure) => WorkflowResourceRefused.make({ ...failure, unrecoverable: false }),
							)
							const guarded =
								(request.type === "file" && request.action === "write") ||
								(request.type === "memory" && request.action !== "read")
									? dispatchOnce(
											`${key}/${step}`,
											action,
											WorkflowResourceRefused.make({
												error_type: "workflow_resource_write_unconfirmed",
												message:
													"Check the resource to confirm whether the previous write took effect.",
												unrecoverable: false,
											}),
										)
									: action
							const { exit, value, position } = yield* executeWorkflowResource(
								step,
								guarded.pipe(
									Effect.flatMap(({ exit, output, position }) => {
										const bytes = utf8.encode(JSON.stringify(output)).byteLength
										if (bytes > MAX_AUTOMATION_STORED_OUTPUT_BYTES) {
											return Effect.fail<WorkflowResourceRefused | WorkflowOutputRefused>(
												WorkflowResourceRefused.make({
													error_type: "workflow_resource_output_too_large",
													message: "The resource step result exceeds 256 KiB.",
													unrecoverable: false,
												}),
											)
										}
										return storage.compact(step, output).pipe(
											Effect.map((value) => ({
												exit,
												value,
												...(position === undefined ? {} : { position }),
											})),
										)
									}),
								),
							)
							const hydrated = yield* storage.restore(value)
							if (cursor !== null && position !== undefined) {
								yield* stageWorkflowSessionCursor(
									step,
									sessionCursors
										.send(
											new StageAutomationSessionCursor({
												automation_id,
												run_id: cursorOwner,
												cursor,
												position,
											}),
											{ commandId: `session-cursor/${key}/${step}` },
										)
										.pipe(
											Effect.catchTags({
												AutomationSessionCursorBusy: () => Effect.fail(cursorBusy),
												AutomationSessionCursorLimit: () => Effect.fail(cursorLimit),
												CommandIdReused: Effect.die,
											}),
											Effect.asVoid,
										),
								)
							}
							return { exit, ...hydrated }
						}),

					recordToolCalls: firing.workflow_metering === true,
					startStep: (position) => startRunStep(position, executionStatus(key)),
					finishStep: (position, startedAt, step) =>
						finishRunStep(
							position,
							Effect.gen(function* () {
								const completed = {
									...step,
									started_at: startedAt,
									finished_at: Math.max(startedAt, yield* Clock.currentTimeMillis),
								}
								return yield* controls
									.send(
										new RecordAutomationRunStep({
											run_id: key,
											position,
											step: encodeRecordedStep(completed),
										}),
										{ commandId: `workflow-step/${position}` },
									)
									.pipe(
										Effect.map(({ events: [event] }) =>
											event?._tag === "automation_run.step_recorded"
												? Option.getOrElse(decodeRecordedStep(event.step), () => completed)
												: completed,
										),
										Effect.catchTag("CommandIdReused", (error) =>
											readProgress(key, position).pipe(
												Effect.flatMap((steps) => {
													const recorded = steps[position - 1]
													return recorded === undefined
														? Effect.die(error)
														: Effect.succeed(recorded)
												}),
											),
										),
									)
							}),
						),
					agent: (id, node, steps, visit) =>
						runAgent(
							key,
							trigger,
							id,
							node,
							steps,
							visit,
							prefixStepCount + (priorSteps?.length ?? 0),
							inline?.root_run_id,
						),
					inlineBranch: startInline,
					settledParallelBranches: (node) =>
						resumeFork?.node === node ? resumeFork.siblings : undefined,
					finishInlineFork: (position, exits) =>
						joinInlineWorkflowFork(
							position,
							Effect.gen(function* () {
								const fork_id = toForkId(position)
								for (const [index, exit] of exits.entries()) {
									const branch = index + 1
									yield* settleFork
										.send(
											new SettleWorkflowForkBranch({
												fork_id,
												branch_id: workflowForkBranchId(fork_id, branch),
												branch,
												exit,
											}),
											{ commandId: `inline-fork-settlement/${fork_id}/${branch}` },
										)
										.pipe(Effect.orDie)
								}
								yield* forks.send(new JoinWorkflowFork({ fork_id }))
								return (yield* forks.get(fork_id)).phase === "joined"
							}),
						).pipe(
							Effect.flatMap((joined) =>
								joined
									? Effect.void
									: childFailure(
											"workflow_fork_incomplete",
											"The workflow could not confirm all branch results.",
										),
							),
						),
					wait: (id, request, visit) =>
						waitFor(key, automation_id, firing.trigger, id, request, visit),
					child: (id, request, position, mode) =>
						startChild(
							key,
							snapshot.workspace_id,
							[...(firing.parent?.ancestors ?? []), automation_id],
							id,
							request,
							position,
							recovery?.inputEvent.platform_origin ?? firing.platform_origin,
							mode,
						),
					tool: (id, request) => toolAction(key, id, snapshot.workspace_id, request, storage),
					code: (id, request) =>
						firing.stateful_scripts === true
							? runStatefulCode(key, id, snapshot, request, storage)
							: runCode(key, id, snapshot.workspace_id, request),
					http: (id, request) => httpAction(key, id, snapshot.workspace_id, request, storage),
				}) satisfies AutomationEffects<Effect.Services<ReturnType<typeof ask>>>
			const evaluateReady = Effect.gen(function* () {
				const readyInputs = yield* Effect.result(inherited)
				if (Result.isSuccess(readyInputs)) {
					return yield* evaluateAutomationRun(
						trigger,
						ask,
						workflowEffects(readyInputs.success.length),
						inline === undefined ? undefined : { start: inline.start, inputs: readyInputs.success },
					)
				}
				return {
					kind: "failed",
					steps: [],
					error_type: readyInputs.failure.error_type,
					message: readyInputs.failure.message,
					unrecoverable: readyInputs.failure.unrecoverable,
				} satisfies GraphOutcome
			})
			const duration =
				inline === undefined
					? deadline * 1000
					: Math.max(
							0,
							((yield* controls.get(key)).execution_deadline ?? 0) -
								(yield* Clock.currentTimeMillis),
						)
			const outcome =
				mayRun &&
				((firing.recovery !== undefined && recovery === undefined) ||
					(inline?.resuming === true && resumed?.node !== inline.start))
					? WORKFLOW_RECOVERY_SOURCE_UNAVAILABLE
					: mayRun
						? yield* DurableDeferred.raceAll({
								name: "run-outcome",
								success: GraphOutcomeCheckpoint,
								error: Schema.Never,
								effects: [
									// Each step is durable already. The accumulated output can exceed a single journal row.
									evaluateReady.pipe(
										Effect.map(
											({ steps: _steps, ...outcome }): typeof GraphOutcomeCheckpoint.Type =>
												outcome,
										),
									),
									DurableDeferred.await(automationCancelSignal).pipe(Effect.as(cancelledRun)),
									DurableClock.sleep({
										name: "run-deadline",
										duration,
										inMemoryThreshold: 0,
									}).pipe(Effect.as(expiredRun)),
								],
							})
						: cancelledRun
			const stop = yield* closeRunExecution(
				Effect.gen(function* () {
					const latest = yield* executionStatus(key)
					const desired =
						latest.stop ??
						(outcome.kind === "cancelled"
							? "cancelled"
							: outcome.kind === "failed" && outcome.error_type === expiredRun.error_type
								? "timed_out"
								: "finished")
					yield* controls.send(new CloseAutomationRunExecution({ run_id: key, stop: desired }))
					return (yield* controls.get(key)).stop ?? desired
				}),
			)
			if (stop !== "finished") {
				yield* stopWorkflowDelegation(
					Effect.gen(function* () {
						const { delegation, step_count } = yield* controls.get(key)
						const children = parallelWorkflowChildren(delegation)
						if (children.some(({ child_run_id }) => isInlineWorkflowRunId(child_run_id))) {
							yield* forks.send(
								new CancelWorkflowFork({ fork_id: toForkId((step_count ?? 0) + 1) }),
							)
						}
						yield* Effect.forEach(children, ({ child_run_id }) => cancelChild(child_run_id), {
							discard: true,
						})
						if (delegation?.type === "child") {
							yield* cancelChild(delegation.run_id)
						}
						if (delegation?.type === "agent") {
							yield* stopAgent(key, delegation.session_id, delegation.turn)
						}
					}),
				)
			}
			const record = Effect.gen(function* () {
				const steps = yield* readProgress(key, (yield* controls.get(key)).step_count ?? 0)
				const final =
					stop === "cancelled" ? cancelledRun : stop === "timed_out" ? expiredRun : outcome
				if (inline !== undefined) {
					yield* executions
						.get(inline.parent_run_id)
						.signal(automationInlineBranchSignal(inline.activity), final)
					return
				}
				const metered =
					firing.workflow_metering !== true
						? undefined
						: [...steps, ...(yield* readBranches(key, steps)).flatMap((branch) => branch.steps)]
				yield* execution.execute(trigger, { ...final, steps }, metered)
			})
			yield* recordRunResult(record)
		})
	}),
).pipe(Layer.provide(Layer.merge(SecureRandom.layerWebCrypto, Digest.layerWebCrypto)))
