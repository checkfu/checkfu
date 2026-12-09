import { ConsistencyTimeout } from "@alchemy.run/domain"
import type { SessionId } from "@checkfu/sdk/Schemas"
import { AutomationCriterionArtifact, AutomationRunStep, ResourceId } from "@checkfu/sdk/Schemas"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { Activity, DurableClock, DurableDeferred } from "effect/workflow"
import { NonNegativeInt } from "./AutomationTypes.ts"
import { JudgmentBatchAnswer, JudgmentRefused } from "./Judgment.external.ts"
import { WorkflowHttpRefused } from "./WorkflowHttp.external.ts"
import { WorkflowCodeOutput, WorkflowCodeRefused } from "./WorkflowCode.external.ts"
import { WorkflowModelRefused, WorkflowModelUsage } from "./WorkflowModel.external.ts"
import { WorkflowToolRefused } from "./WorkflowTool.external.ts"
import { AutomationWaitResolution } from "./AutomationRunWait.command.ts"
import { WorkflowResourceRefused, WorkflowResourceResult } from "./WorkflowResources.external.ts"
import { WorkflowOutputRefused, WorkflowOutputValue } from "./WorkflowOutputs.external.ts"
import { AutomationChildOutcome } from "./WorkflowChild.ts"
import { AutomationExecutionStop } from "./AutomationRunLifecycle.command.ts"
import { GraphOutcomeCheckpoint } from "./Graph.ts"

const JudgmentAnswer = Schema.Struct({
	probabilities: Schema.Array(Schema.Finite),
	input_tokens: Schema.optionalKey(NonNegativeInt),
})
const CriteriaAnswer = Schema.Struct({
	...JudgmentBatchAnswer.fields,
	artifact: Schema.optionalKey(AutomationCriterionArtifact),
})

export const AutomationAgentCompletion = Schema.Struct({
	exit: Schema.Literals(["done", "needs_action", "error"]),
	output: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.Struct({ type: Schema.String, message: Schema.String })),
})

const StatefulCodeOutput = Schema.Struct({
	output: Schema.Json,
	script_calls: WorkflowCodeOutput.fields.script_calls,
	commit: Schema.optionalKey(Schema.Struct({ revision: NonNegativeInt, values: Schema.String })),
})
export type StatefulCodeOutput = typeof StatefulCodeOutput.Type

const ModelCheckpoint = Schema.Struct({ value: WorkflowOutputValue, ...WorkflowModelUsage.fields })
const RunProgressWaitTimeout = Schema.TaggedStruct("WaitTimeout", {
	view: Schema.String,
	key: Schema.String,
})

// A projection can still be catching up after the run's actions have committed.
const projectionRetrySchedule = Schedule.spaced("30 seconds")
const retryProjectionLag = Activity.retry({ schedule: projectionRetrySchedule })

export const readInlineWorkflowPrefix = <A, R>(
	read: Effect.Effect<A, typeof RunProgressWaitTimeout.Type, R>,
) =>
	read.pipe(
		Activity.retry({ name: "read-inline-workflow-prefix", schedule: projectionRetrySchedule }),
		// Parking the read lets cancellation wake it before the next retry.
		Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero),
		Effect.orDie,
	)

const ResourceCheckpoint = Schema.Struct({
	exit: WorkflowResourceResult.fields.exit,
	position: WorkflowResourceResult.fields.position,
	value: WorkflowOutputValue,
})

const StoredCodeCheckpoint = Schema.Struct({
	value: WorkflowOutputValue,
	script_calls: WorkflowCodeOutput.fields.script_calls,
	commit: StatefulCodeOutput.fields.commit,
})
export type StoredCodeCheckpoint = typeof StoredCodeCheckpoint.Type

const AgentOpening = Schema.Union([
	Schema.Struct({ opened: Schema.Literal(true) }),
	Schema.Struct({
		opened: Schema.Literal(false),
		error_type: Schema.String,
		message: Schema.String,
		unrecoverable: Schema.Boolean,
	}),
])

export const AutomationStepStart = Schema.Struct({
	at: NonNegativeInt,
	stop: Schema.NullOr(Schema.Literals(["cancelled", "timed_out"])),
})
export type AutomationStepStart = typeof AutomationStepStart.Type

export const AUTOMATION_RUN_ACTIVITIES = {
	askDecision: { name: "ask-decision", success: JudgmentAnswer, error: JudgmentRefused },
	askCriteria: { name: "ask-criteria", success: CriteriaAnswer, error: JudgmentRefused },
	reviseAgent: { name: "revise-agent", success: Schema.NullOr(NonNegativeInt) },
	sendHttp: { name: "http-request", success: Schema.Json, error: WorkflowHttpRefused },
	runCode: { name: "execute-code", success: Schema.Json, error: WorkflowCodeRefused },
	runScriptTools: {
		name: "execute-code-tools",
		success: WorkflowCodeOutput,
		error: WorkflowCodeRefused,
	},
	runStatefulCode: {
		name: "execute-code-with-state",
		success: StatefulCodeOutput,
		error: WorkflowCodeRefused,
	},
	storedCode: {
		name: "execute-code-stored",
		success: StoredCodeCheckpoint,
		error: Schema.Union([WorkflowCodeRefused, WorkflowOutputRefused]),
	},
	storedTool: {
		name: "call-tool-stored",
		success: WorkflowOutputValue,
		error: Schema.Union([WorkflowToolRefused, WorkflowOutputRefused]),
	},
	storedHttp: {
		name: "http-request-stored",
		success: WorkflowOutputValue,
		error: Schema.Union([WorkflowHttpRefused, WorkflowOutputRefused]),
	},
	stageSessionCursor: {
		name: "stage-session-cursor",
		success: Schema.Void,
		error: WorkflowResourceRefused,
	},
	modelStep: {
		name: "complete-workflow-model",
		success: ModelCheckpoint,
		error: Schema.Union([WorkflowModelRefused, WorkflowOutputRefused]),
	},
	resourceStep: {
		name: "workflow-resource",
		success: ResourceCheckpoint,
		error: Schema.Union([WorkflowResourceRefused, WorkflowOutputRefused]),
	},
	commitState: { name: "commit-script-state", success: Schema.Void, error: WorkflowCodeRefused },
	callTool: { name: "call-tool", success: Schema.Json, error: WorkflowToolRefused },
	openWait: { name: "open-wait", success: Schema.Void },
	openAgent: { name: "open-agent", success: AgentOpening },
	openChild: { name: "open-child", success: Schema.NullOr(ResourceId) },
	joinInlineFork: { name: "join-inline-fork", success: Schema.Boolean },
	openExecution: { name: "open-execution", success: Schema.Boolean },
	closeExecution: { name: "close-execution", success: AutomationExecutionStop },
	startStep: { name: "start-step", success: AutomationStepStart },
	reserveSteps: { name: "reserve-steps", success: Schema.Boolean },
	finishStep: { name: "finish-step", success: AutomationRunStep, error: RunProgressWaitTimeout },
	interruptAgent: { name: "interrupt-agent", success: Schema.Void, error: ConsistencyTimeout },
	stopChild: { name: "stop-child", success: Schema.Void },
	releaseChild: { name: "release-child", success: Schema.Void },
	stopDelegation: { name: "stop-delegation", success: Schema.Void, error: ConsistencyTimeout },
	recordResult: {
		name: "record-run-result",
		success: Schema.Void,
		error: RunProgressWaitTimeout,
	},
} as const

export const askDecision = <R>(
	node: string,
	execute: Effect.Effect<typeof JudgmentAnswer.Type, JudgmentRefused, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.askDecision,
		name: `${AUTOMATION_RUN_ACTIVITIES.askDecision.name}/${node}`,
		execute,
	})

export const recordRunResult = <R>(
	execute: Effect.Effect<void, typeof RunProgressWaitTimeout.Type, R>,
) =>
	Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.recordResult, execute }).pipe(
		retryProjectionLag,
		Effect.orDie,
	)

export const reserveRunSteps = <R>(scope: string, execute: Effect.Effect<boolean, never, R>) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.reserveSteps,
		name: `${AUTOMATION_RUN_ACTIVITIES.reserveSteps.name}/${scope}`,
		execute,
	})

export const askWorkflowCriteria = <R>(
	node: string,
	attempt: number,
	execute: Effect.Effect<typeof CriteriaAnswer.Type, JudgmentRefused, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.askCriteria,
		name: `ask-criteria/${node}/${attempt}`,
		execute,
	})

export const reviseWorkflowAgent = <R>(
	node: string,
	attempt: number,
	execute: Effect.Effect<number | null, never, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.reviseAgent,
		name: `revise-agent/${node}/${attempt}`,
		execute,
	})

export const sendWorkflowHttp = <R>(
	node: string,
	execute: Effect.Effect<Schema.Json, typeof WorkflowHttpRefused.Type, R>,
) => Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.sendHttp, name: `http-request/${node}`, execute })

export const automationWaitSignal = (node: string) =>
	DurableDeferred.make(`wait-resolution/${node}`, { success: AutomationWaitResolution })

export const automationCancelSignal = DurableDeferred.make("cancel-run", { success: Schema.Void })

export const automationInlineBranchSignal = (activity: string) =>
	DurableDeferred.make(`inline-branch/${activity}`, { success: GraphOutcomeCheckpoint })

export const openRunExecution = <R>(execute: Effect.Effect<boolean, never, R>) =>
	Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.openExecution, execute })

export const closeRunExecution = <R>(
	execute: Effect.Effect<typeof AutomationExecutionStop.Type, never, R>,
) => Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.closeExecution, execute })

export const startRunStep = <R>(
	position: number,
	execute: Effect.Effect<AutomationStepStart, never, R>,
) =>
	Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.startStep, name: `start-step/${position}`, execute })

export const finishRunStep = <R>(
	position: number,
	execute: Effect.Effect<AutomationRunStep, typeof RunProgressWaitTimeout.Type, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.finishStep,
		name: `finish-step/${position}`,
		execute,
	}).pipe(retryProjectionLag, Effect.orDie)

export const automationChildSignal = (node: string) =>
	DurableDeferred.make(`child-completion/${node}`, { success: AutomationChildOutcome })

export const openWorkflowChild = <R>(
	node: string,
	execute: Effect.Effect<string | null, never, R>,
) => Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.openChild, name: `open-child/${node}`, execute })

export const joinInlineWorkflowFork = <R>(
	position: number,
	execute: Effect.Effect<boolean, never, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.joinInlineFork,
		name: `join-inline-fork/${position}`,
		execute,
	})

export const stopWorkflowChild = <R>(node: string, execute: Effect.Effect<void, never, R>) =>
	Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.stopChild, name: `stop-child/${node}`, execute })

export const releaseWorkflowChild = <R>(node: string, execute: Effect.Effect<void, never, R>) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.releaseChild,
		name: `release-child/${node}`,
		execute,
	})

export const stopWorkflowDelegation = <R>(execute: Effect.Effect<void, ConsistencyTimeout, R>) =>
	Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.stopDelegation, execute }).pipe(
		retryProjectionLag,
		Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero),
		Effect.orDie,
	)

export const executeWorkflowCode = <R>(
	node: string,
	execute: Effect.Effect<Schema.Json, WorkflowCodeRefused, R>,
) => Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.runCode, name: `execute-code/${node}`, execute })

export const executeWorkflowScriptTools = <R>(
	node: string,
	execute: Effect.Effect<WorkflowCodeOutput, WorkflowCodeRefused, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.runScriptTools,
		name: `execute-code-tools/${node}`,
		execute,
	})

export const executeStatefulCode = <R>(
	node: string,
	execute: Effect.Effect<StatefulCodeOutput, WorkflowCodeRefused, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.runStatefulCode,
		name: `execute-code-with-state/${node}`,
		execute,
	})

export const executeStoredCode = <R>(
	node: string,
	execute: Effect.Effect<StoredCodeCheckpoint, WorkflowCodeRefused | WorkflowOutputRefused, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.storedCode,
		name: `execute-code-stored/${node}`,
		execute,
	})

export const callStoredTool = <R>(
	node: string,
	execute: Effect.Effect<WorkflowOutputValue, WorkflowToolRefused | WorkflowOutputRefused, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.storedTool,
		name: `call-tool-stored/${node}`,
		execute,
	})

export const sendStoredHttp = <R>(
	node: string,
	execute: Effect.Effect<
		WorkflowOutputValue,
		typeof WorkflowHttpRefused.Type | WorkflowOutputRefused,
		R
	>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.storedHttp,
		name: `http-request-stored/${node}`,
		execute,
	})

export const completeWorkflowModel = <R>(
	node: string,
	execute: Effect.Effect<
		typeof ModelCheckpoint.Type,
		WorkflowModelRefused | WorkflowOutputRefused,
		R
	>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.modelStep,
		name: `complete-workflow-model/${node}`,
		execute,
	})

export const executeWorkflowResource = <R>(
	node: string,
	execute: Effect.Effect<
		typeof ResourceCheckpoint.Type,
		WorkflowResourceRefused | WorkflowOutputRefused,
		R
	>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.resourceStep,
		name: `workflow-resource/${node}`,
		execute,
	})

export const stageWorkflowSessionCursor = <R>(
	step: string,
	execute: Effect.Effect<void, WorkflowResourceRefused, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.stageSessionCursor,
		name: `stage-session-cursor/${step}`,
		execute,
	})

export const commitScriptState = <R>(
	node: string,
	execute: Effect.Effect<void, WorkflowCodeRefused, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.commitState,
		name: `commit-script-state/${node}`,
		execute,
	})

export const callWorkflowTool = <R>(
	node: string,
	execute: Effect.Effect<Schema.Json, WorkflowToolRefused, R>,
) => Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.callTool, name: `call-tool/${node}`, execute })

export const automationAgentSignal = (session: SessionId, turn = 1) =>
	DurableDeferred.make(
		turn === 1 ? `agent-completion/${session}` : `agent-completion/${session}/${turn}`,
		{ success: AutomationAgentCompletion },
	)

export const startWorkflowAgent = <R>(
	node: string,
	execute: Effect.Effect<typeof AgentOpening.Type, never, R>,
) => Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.openAgent, name: `open-agent/${node}`, execute })

export const interruptWorkflowAgent = <R>(
	node: string,
	execute: Effect.Effect<void, ConsistencyTimeout, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.interruptAgent,
		name: `interrupt-agent/${node}`,
		execute,
	}).pipe(
		retryProjectionLag,
		Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero),
		Effect.orDie,
	)

export const openRunWait = <R>(node: string, execute: Effect.Effect<void, never, R>) =>
	Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.openWait, name: `open-wait/${node}`, execute })
