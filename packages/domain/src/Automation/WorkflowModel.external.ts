import * as Domain from "@alchemy.run/domain"
import {
	ErrorMessage,
	ErrorType,
	NonNegativeInt,
	ProviderCredentialId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

const ModelRequest = Schema.Struct({
	model: Schema.String,
	provider_credential_id: ProviderCredentialId,
	prompt: Schema.String,
	output_schema: Schema.optionalKey(Schema.JsonObject),
})
export type WorkflowModelRequest = typeof ModelRequest.Type

export const WorkflowModelRefused = Schema.TaggedStruct("WorkflowModelRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Literal(false),
})
export type WorkflowModelRefused = typeof WorkflowModelRefused.Type

export const WORKFLOW_MODEL_OUTCOME_UNCONFIRMED = WorkflowModelRefused.make({
	error_type: "workflow_model_outcome_unconfirmed",
	message: "The model request's outcome could not be confirmed.",
	unrecoverable: false,
})

export const WorkflowModelUsage = Schema.Struct({
	input_tokens: Schema.optionalKey(NonNegativeInt),
	output_tokens: Schema.optionalKey(NonNegativeInt),
})

export class WorkflowModel extends Domain.ExternalSystem("WorkflowModel", {
	complete: {
		args: { workspace_id: WorkspaceId, request: ModelRequest },
		success: { output: Schema.Json, ...WorkflowModelUsage.fields },
		error: [WorkflowModelRefused],
	},
}) {}
