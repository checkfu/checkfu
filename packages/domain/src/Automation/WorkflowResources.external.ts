import * as Domain from "@alchemy.run/domain"
import {
	AutomationResourceNode,
	ErrorMessage,
	ErrorType,
	ResourceId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { AutomationSessionPosition } from "./AutomationSessionCursors.aggregate.ts"
import { AutomationId } from "./Automation.id.ts"

export const WorkflowResourceResult = Schema.Struct({
	exit: Schema.Literals(["out", "missing", "conflict", "none"]),
	output: Schema.Json,
	position: Schema.optionalKey(AutomationSessionPosition),
})
export type WorkflowResourceResult = typeof WorkflowResourceResult.Type

export const WorkflowResourceRefused = Schema.TaggedStruct("WorkflowResourceRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Literal(false),
})
export type WorkflowResourceRefused = typeof WorkflowResourceRefused.Type

export class WorkflowResources extends Domain.ExternalSystem("WorkflowResources", {
	execute: {
		args: {
			workspace_id: WorkspaceId,
			automation_id: AutomationId,
			run_id: ResourceId,
			step: Schema.String,
			request: AutomationResourceNode,
			position: Schema.optionalKey(AutomationSessionPosition),
		},
		success: WorkflowResourceResult.fields,
		error: [WorkflowResourceRefused],
	},
}) {}
