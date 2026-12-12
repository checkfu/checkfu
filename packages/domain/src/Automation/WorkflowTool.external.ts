import {
	AutomationToolNode,
	ErrorMessage,
	ErrorType,
	ResolvedAutomationToolTarget,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

export const WorkflowToolRequest = Schema.Struct({
	target: ResolvedAutomationToolTarget,
	vault_id: ResourceId,
	credential_id: ResourceId,
	arguments: Schema.JsonObject,
	idempotent: AutomationToolNode.fields.idempotent,
	retry: AutomationToolNode.fields.retry,
})
export type WorkflowToolRequest = typeof WorkflowToolRequest.Type

export const WorkflowToolRefused = Schema.TaggedStruct("WorkflowToolRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Literal(false),
	retryable: Schema.optionalKey(Schema.Literal(true)),
	http_status: Schema.optionalKey(Schema.Int),
})
export type WorkflowToolRefused = typeof WorkflowToolRefused.Type

export const workflowToolOutcomeUnconfirmed = WorkflowToolRefused.make({
	error_type: "tool_outcome_unconfirmed",
	message: "Check the tool destination to confirm whether the previous request took effect.",
	unrecoverable: false,
	retryable: true,
})

export interface WorkflowToolService {
	readonly call: (args: {
		readonly call_id: string
		readonly workspace_id: WorkspaceId
		readonly request: WorkflowToolRequest
		readonly large_outputs?: true
	}) => Effect.Effect<{ readonly output: Schema.Json }, WorkflowToolRefused>
}

export class WorkflowTool extends Context.Service<WorkflowTool, WorkflowToolService>()(
	"@checkfu/domain/WorkflowTool",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<WorkflowToolService, E, R>) =>
		Layer.effect(WorkflowTool, impl)
}
