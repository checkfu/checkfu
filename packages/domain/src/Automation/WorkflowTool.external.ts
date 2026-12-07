import * as Domain from "@alchemy.run/domain"
import {
	AutomationToolNode,
	ErrorMessage,
	ErrorType,
	ResourceId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const WorkflowToolRequest = Schema.Struct({
	target: AutomationToolNode.fields.target,
	vault_id: ResourceId,
	credential_id: ResourceId,
	arguments: Schema.JsonObject,
})
export type WorkflowToolRequest = typeof WorkflowToolRequest.Type

export const WorkflowToolRefused = Schema.TaggedStruct("WorkflowToolRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Literal(false),
})
export type WorkflowToolRefused = typeof WorkflowToolRefused.Type

export const workflowToolOutcomeUnconfirmed = WorkflowToolRefused.make({
	error_type: "tool_outcome_unconfirmed",
	message: "Check the tool destination to confirm whether the previous request took effect.",
	unrecoverable: false,
})

export class WorkflowTool extends Domain.ExternalSystem("WorkflowTool", {
	call: {
		args: { call_id: ResourceId, workspace_id: WorkspaceId, request: WorkflowToolRequest },
		success: { output: Schema.Json },
		error: [WorkflowToolRefused],
	},
}) {}
