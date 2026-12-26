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
	Schema.isPattern(/^[a-z][a-z0-9_]*$/u, {
		expected: "a node ID: a lowercase letter, then a-z, 0-9 or _",
	}),
	Schema.isMaxLength(MAX_AUTOMATION_NODE_ID_LENGTH),
)
export type AutomationNodeId = typeof AutomationNodeId.Type

export const AutomationRunIncoming = Schema.Struct({
	source: InboundBindingType,
	catalog_source: Schema.optionalKey(Schema.String),
	event: Schema.optionalKey(Schema.String),
})

export const AutomationRunRecoveryBranch = Schema.Struct({
	branch_id: ResourceId,
	node: AutomationNodeId,
	position: PositiveInt,
})

export const AutomationScriptToolName = Schema.String.check(
	Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u, {
		expected: "a name: a letter, then letters, digits or _",
	}),
)

export const AutomationActionAttempt = Schema.Struct({
	attempt: PositiveInt,
	item_index: Schema.optionalKey(NonNegativeInt),
	error_type: Schema.optionalKey(ErrorType),
	http_status: Schema.optionalKey(PositiveInt),
})
export type AutomationActionAttempt = typeof AutomationActionAttempt.Type

export const AutomationScriptCall = Schema.Struct({
	tool: AutomationScriptToolName,
	call: PositiveInt,
	item_index: Schema.optionalKey(NonNegativeInt),
	duration_ms: NonNegativeInt,
	attempts: Schema.optionalKey(Schema.Array(AutomationActionAttempt)),
	error_type: Schema.optionalKey(ErrorType),
})
export type AutomationScriptCall = typeof AutomationScriptCall.Type

export const AutomationStoredOutput = Schema.Struct({
	size_bytes: PositiveInt,
	sha256: Schema.String.check(
		Schema.isPattern(/^[0-9a-f]{64}$/u, { expected: "64 lowercase hexadecimal characters" }),
	),
	preview: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
}).annotate({ identifier: "AutomationStoredOutput" })
export type AutomationStoredOutput = typeof AutomationStoredOutput.Type

export const AutomationCriterionArtifact = Schema.Struct({
	artifact_id: ResourceId,
	path: Schema.String,
	version: PositiveInt,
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
		"transform",
		"run",
		"parallel",
		"memory",
		"file",
		"artifact",
		"sessions",
		"message",
		"model",
		"consolidate",
		"batch",
	]),
	exit: Schema.NullOr(Schema.String),
	started_at: Schema.optionalKey(NonNegativeInt).annotate({
		description: "When the step started, in milliseconds since the Unix epoch.",
	}),
	finished_at: Schema.optionalKey(NonNegativeInt).annotate({
		description: "When the step finished, in milliseconds since the Unix epoch.",
	}),
	visit: Schema.optionalKey(PositiveInt),
	repeat: Schema.optionalKey(Schema.Struct({ attempt: PositiveInt, exhausted: Schema.Boolean })),
	probabilities: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
	probability: Schema.optionalKey(Schema.Finite),
	input_tokens: Schema.optionalKey(NonNegativeInt),
	output_tokens: Schema.optionalKey(NonNegativeInt),
	error: Schema.optionalKey(Schema.Struct({ type: ErrorType, message: ErrorMessage })),
	output: Schema.optionalKey(Schema.Json),
	stored_output: Schema.optionalKey(AutomationStoredOutput),
	script_calls: Schema.optionalKey(Schema.Array(AutomationScriptCall)),
	attempts: Schema.optionalKey(Schema.Array(AutomationActionAttempt)),
	item_exits: Schema.optionalKey(
		Schema.Array(Schema.Literals(["out", "missing", "conflict", "none", "error"])),
	).annotate({
		description: "Resource and child workflow exits in input order for a For each step.",
	}),
	branch_exits: Schema.optionalKey(
		Schema.Record(AutomationNodeId, Schema.Literals(["out", "error"])),
	).annotate({ description: "Outcome by branch name after a parallel workflow step joins." }),
	branch_runs: Schema.optionalKey(Schema.Record(AutomationNodeId, ResourceId)).annotate({
		description: "Trace IDs for inline branches, indexed by branch name.",
	}),
	child_run_id: Schema.optionalKey(ResourceId).annotate({
		description:
			"The run that a `run` step started in the other automation, also when it failed. Left out when none was started, and on steps recorded before this field existed.",
	}),
	reused_branches: Schema.optionalKey(Schema.Array(AutomationNodeId)).annotate({
		description:
			"Branches whose settled results were reused from the original run during recovery.",
	}),
	tool_calls: Schema.optionalKey(PositiveInt).annotate({
		description:
			"Workflow tool invocations recorded in this step, including script calls and each items. Retries count as part of the original invocation.",
	}),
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
				artifact: Schema.optionalKey(AutomationCriterionArtifact),
			}),
		).check(Schema.isMaxLength(MAX_AUTOMATION_CRITERIA_ATTEMPTS)),
	),
})
	.check(
		Schema.makeFilter((step) => step.output === undefined || step.stored_output === undefined, {
			expected: "one output, either inline or stored",
		}),
	)
	.annotate({ identifier: "AutomationRunStep" })
export type AutomationRunStep = typeof AutomationRunStep.Type

export const AutomationStepSamples = Schema.Record(
	AutomationNodeId,
	Schema.Struct({
		answer: Schema.optionalKey(AutomationNodeId),
		probability: AutomationRunStep.fields.probability,
		output: AutomationRunStep.fields.output,
	}),
)

export const AutomationStepPreview = Schema.Struct({
	node: AutomationNodeId,
	samples: Schema.optionalKey(AutomationStepSamples),
	item: Schema.optionalKey(PositiveInt).annotate({
		description:
			"One-based item to display for a For each step with an HTTP or tool action. Preview still validates every item.",
	}),
})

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

export const AutomationRunFirstTurnStatus = Schema.Literals([
	"running",
	"requires_action",
	"completed",
	"failed",
	"interrupted",
	"terminated",
])

export const AutomationRunOutcome = Schema.Literals([
	"queued",
	"session_opened",
	"running",
	"waiting",
	"completed",
	"failed",
	"skipped",
	"cancelled",
	"interrupted",
	"terminated",
])
export type AutomationRunOutcome = typeof AutomationRunOutcome.Type

export const automationRunOutcome = ({
	status,
	first_turn,
}: {
	readonly status: AutomationRunStatus
	readonly first_turn?: { readonly status: typeof AutomationRunFirstTurnStatus.Type } | undefined
}): AutomationRunOutcome => {
	if (status === "started") {
		return first_turn?.status === "requires_action"
			? "waiting"
			: (first_turn?.status ?? "session_opened")
	}
	return status === "succeeded" ? "completed" : status
}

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
