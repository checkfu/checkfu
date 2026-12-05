import * as Schema from "effect/Schema"
import { InboundBindingType } from "./InboundSources.ts"
import {
	ErrorMessage,
	ErrorType,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
} from "./SchemaPrimitives.ts"
import type { AutomationGraph, AutomationNode } from "./Schemas.ts"

export const MAX_AUTOMATION_NODE_ID_LENGTH = 40
export const MAX_AUTOMATION_CRITERIA_ATTEMPTS = 5

export const AutomationNodeId = Schema.String.check(
	Schema.isPattern(/^[a-z][a-z0-9_]*$/u),
	Schema.isMaxLength(MAX_AUTOMATION_NODE_ID_LENGTH),
)
export type AutomationNodeId = typeof AutomationNodeId.Type

export const AutomationRunIncoming = Schema.Struct({
	source: InboundBindingType,
	event: Schema.optionalKey(Schema.String),
})

export const AutomationRunStep = Schema.Struct({
	node: AutomationNodeId,
	type: Schema.Literals([
		"agent",
		"if",
		"decide",
		"wait",
		"end",
		"http",
		"approve",
		"code",
		"tool",
		"each",
		"run",
	]),
	exit: Schema.NullOr(Schema.String),
	started_at: Schema.optionalKey(NonNegativeInt),
	finished_at: Schema.optionalKey(NonNegativeInt),
	visit: Schema.optionalKey(PositiveInt),
	repeat: Schema.optionalKey(Schema.Struct({ attempt: PositiveInt, exhausted: Schema.Boolean })),
	probabilities: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
	probability: Schema.optionalKey(Schema.Finite),
	input_tokens: Schema.optionalKey(NonNegativeInt),
	error: Schema.optionalKey(Schema.Struct({ type: ErrorType, message: ErrorMessage })),
	output: Schema.optionalKey(Schema.Json),
	session_id: Schema.optionalKey(ResourceId),
	agent: Schema.optionalKey(
		Schema.Struct({ id: ResourceId, version: PositiveInt }).annotate({
			description: "The pinned Agent revision that opened the step's Session.",
		}),
	),
	guard: Schema.optionalKey(
		Schema.Struct({
			answer: Schema.Literals(["run", "review", "refuse", "unsure"]),
			probabilities: Schema.Record(Schema.String, Schema.Finite),
			input_tokens: Schema.optionalKey(NonNegativeInt),
			approval: Schema.optionalKey(
				Schema.Literals(["approved", "declined", "timed_out", "cancelled"]),
			),
		}),
	),
	criteria: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				attempt: PositiveInt,
				checks: Schema.Record(
					AutomationNodeId,
					Schema.Struct({
						answer: Schema.Literals(["yes", "no", "unsure"]),
						probability: Schema.Finite,
					}),
				),
				input_tokens: Schema.optionalKey(NonNegativeInt),
			}),
		).check(Schema.isMaxLength(MAX_AUTOMATION_CRITERIA_ATTEMPTS)),
	),
}).annotate({ identifier: "AutomationRunStep" })
export type AutomationRunStep = typeof AutomationRunStep.Type

export const AutomationRunStatus = Schema.Literals([
	"queued",
	"running",
	"started",
	"failed",
	"skipped",
	"succeeded",
	"cancelled",
	"waiting",
])
export type AutomationRunStatus = typeof AutomationRunStatus.Type

export const defaultAutomationReplayNode = (
	nodes: Readonly<Record<string, Pick<AutomationNode, "type">>>,
): string | undefined => {
	if (nodes.agent?.type === "agent") {
		return "agent"
	}
	const agents = Object.keys(nodes).filter((id) => nodes[id]?.type === "agent")
	return agents.length === 1 ? agents[0] : undefined
}

export const DEFAULT_AUTOMATION_GRAPH: AutomationGraph = {
	start: "agent",
	nodes: { agent: { type: "agent" } },
}
