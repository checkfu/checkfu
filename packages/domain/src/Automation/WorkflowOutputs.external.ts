import * as Domain from "@alchemy.run/domain"
import {
	AutomationStoredOutput,
	ErrorMessage,
	ErrorType,
	ResourceId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"

const owner = {
	workspace_id: WorkspaceId,
	automation_id: AutomationId,
}
const run = { ...owner, run_id: ResourceId }

export const WorkflowOutputValue = Schema.Union([
	Schema.Struct({ output: Schema.Json }),
	Schema.Struct({ stored_output: AutomationStoredOutput }),
])
export type WorkflowOutputValue = typeof WorkflowOutputValue.Type

export const WorkflowOutputRefused = Schema.TaggedStruct("WorkflowOutputRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Literal(false),
})
export type WorkflowOutputRefused = typeof WorkflowOutputRefused.Type

export class WorkflowOutputs extends Domain.ExternalSystem("WorkflowOutputs", {
	put: {
		args: { ...run, step: Schema.String, output: Schema.Json },
		success: AutomationStoredOutput.fields,
		error: [WorkflowOutputRefused],
	},
	find: {
		args: { ...run, step: Schema.String },
		success: { reference: Schema.NullOr(AutomationStoredOutput) },
		error: [WorkflowOutputRefused],
	},
	get: {
		args: { ...run, reference: AutomationStoredOutput },
		success: { stored: Schema.NullOr(Schema.Struct({ output: Schema.Json })) },
		error: [WorkflowOutputRefused],
	},
	preview: {
		args: { ...run, reference: AutomationStoredOutput },
		success: { preview: Schema.optionalKey(Schema.String) },
		error: [WorkflowOutputRefused],
	},
	eraseRun: {
		args: run,
		success: {},
		error: [WorkflowOutputRefused],
	},
	eraseAutomation: {
		args: owner,
		success: {},
		error: [WorkflowOutputRefused],
	},
}) {}
