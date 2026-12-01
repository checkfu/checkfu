import type * as Effect from "effect/Effect"
import type { SessionId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { Activity, DurableDeferred } from "effect/workflow"
import { NonNegativeInt } from "./AutomationTypes.ts"
import { JudgmentRefused } from "./Judgment.external.ts"
import { WorkflowHttpRefused } from "./WorkflowHttp.external.ts"
import { AutomationWaitResolution } from "./AutomationRunWait.command.ts"

const JudgmentAnswer = Schema.Struct({
	probabilities: Schema.Array(Schema.Finite),
	input_tokens: Schema.optionalKey(NonNegativeInt),
})

export const AutomationAgentCompletion = Schema.Struct({
	exit: Schema.Literals(["done", "needs_action", "error"]),
	output: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.Struct({ type: Schema.String, message: Schema.String })),
})

const AgentOpening = Schema.Union([
	Schema.Struct({ opened: Schema.Literal(true) }),
	Schema.Struct({
		opened: Schema.Literal(false),
		error_type: Schema.String,
		message: Schema.String,
		unrecoverable: Schema.Boolean,
	}),
])

export const AUTOMATION_RUN_ACTIVITIES = {
	awaitEarlierReport: { name: "check-earlier-firing", success: Schema.Boolean },
	askDecision: { name: "ask-decision", success: JudgmentAnswer, error: JudgmentRefused },
	sendHttp: { name: "http-request", success: Schema.Json, error: WorkflowHttpRefused },
	openWait: { name: "open-wait", success: Schema.Void },
	openAgent: { name: "open-agent", success: AgentOpening },
	interruptAgent: { name: "interrupt-agent", success: Schema.Void },
	settleTimer: { name: "settle-wait-timer", success: Schema.NullOr(AutomationWaitResolution) },
	recordResult: { name: "record-run-result", success: Schema.Void },
} as const

export const checkEarlierFiring = <R>(attempt: number, execute: Effect.Effect<boolean, never, R>) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.awaitEarlierReport,
		name: `${AUTOMATION_RUN_ACTIVITIES.awaitEarlierReport.name}/${attempt}`,
		execute,
	})

export const askDecision = <R>(
	node: string,
	execute: Effect.Effect<typeof JudgmentAnswer.Type, JudgmentRefused, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.askDecision,
		name: `${AUTOMATION_RUN_ACTIVITIES.askDecision.name}/${node}`,
		execute,
	})

export const recordRunResult = <R>(execute: Effect.Effect<void, never, R>) =>
	Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.recordResult, execute })

export const sendWorkflowHttp = <R>(
	node: string,
	execute: Effect.Effect<Schema.Json, typeof WorkflowHttpRefused.Type, R>,
) => Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.sendHttp, name: `http-request/${node}`, execute })

export const automationWaitSignal = (node: string) =>
	DurableDeferred.make(`wait-resolution/${node}`, { success: AutomationWaitResolution })

export const automationAgentSignal = (session: SessionId) =>
	DurableDeferred.make(`agent-completion/${session}`, { success: AutomationAgentCompletion })

export const startWorkflowAgent = <R>(
	node: string,
	execute: Effect.Effect<typeof AgentOpening.Type, never, R>,
) => Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.openAgent, name: `open-agent/${node}`, execute })

export const interruptWorkflowAgent = <R>(node: string, execute: Effect.Effect<void, never, R>) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.interruptAgent,
		name: `interrupt-agent/${node}`,
		execute,
	})

export const openRunWait = <R>(node: string, execute: Effect.Effect<void, never, R>) =>
	Activity.make({ ...AUTOMATION_RUN_ACTIVITIES.openWait, name: `open-wait/${node}`, execute })

export const settleWaitTimer = <R>(
	node: string,
	execute: Effect.Effect<AutomationWaitResolution | null, never, R>,
) =>
	Activity.make({
		...AUTOMATION_RUN_ACTIVITIES.settleTimer,
		name: `settle-wait-timer/${node}`,
		execute,
	})
