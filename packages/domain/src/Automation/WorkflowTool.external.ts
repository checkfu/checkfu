import * as Domain from "@alchemy.run/domain"
import {
	AutomationToolNode,
	ErrorMessage,
	ErrorType,
	ResolvedAutomationToolTarget,
	ResourceId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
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

export class WorkflowTool extends Domain.ExternalSystem("WorkflowTool", {
	call: {
		args: {
			call_id: ResourceId,
			workspace_id: WorkspaceId,
			request: WorkflowToolRequest,
			large_outputs: Schema.optionalKey(Schema.Literal(true)),
		},
		success: { output: Schema.Json },
		error: [WorkflowToolRefused],
	},
}) {}
