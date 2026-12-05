import * as Domain from "@alchemy.run/domain"
import { AutomationToolNode, ErrorMessage, ErrorType, ResourceId } from "@checkfu/sdk/Schemas"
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

export class WorkflowTool extends Domain.ExternalSystem("WorkflowTool", {
	call: {
		args: { call_id: ResourceId, request: WorkflowToolRequest },
		success: { output: Schema.Json },
		error: [WorkflowToolRefused],
	},
}) {}
