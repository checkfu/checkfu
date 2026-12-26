import { ErrorMessage, ErrorType, NonNegativeInt, ProviderCredentialId } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

const ModelRequest = Schema.Struct({
	model: Schema.String,
	provider_credential_id: ProviderCredentialId,
	prompt: Schema.String,
	output_schema: Schema.optionalKey(Schema.JsonObject),
})
export type WorkflowModelRequest = typeof ModelRequest.Type

/** What a model request used, as the provider reported it; a cost it did not state is absent. */
export const WorkflowModelUsage = Schema.Struct({
	input_tokens: Schema.optionalKey(NonNegativeInt),
	output_tokens: Schema.optionalKey(NonNegativeInt),
	cost_micro_usd: Schema.optionalKey(NonNegativeInt),
})
export type WorkflowModelUsage = typeof WorkflowModelUsage.Type

export const WorkflowModelRefused = Schema.TaggedStruct("WorkflowModelRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Literal(false),
	/** Present when the request was, or may have been, billed: empty when nothing says for how much. */
	usage: Schema.optionalKey(WorkflowModelUsage),
})
export type WorkflowModelRefused = typeof WorkflowModelRefused.Type

export const WORKFLOW_MODEL_OUTCOME_UNCONFIRMED = WorkflowModelRefused.make({
	error_type: "workflow_model_outcome_unconfirmed",
	message: "The model request's outcome could not be confirmed.",
	unrecoverable: false,
})

export interface WorkflowModelService {
	readonly complete: (args: {
		readonly workspace_id: WorkspaceId
		readonly request: WorkflowModelRequest
	}) => Effect.Effect<{ readonly output: Schema.Json } & WorkflowModelUsage, WorkflowModelRefused>
}

export class WorkflowModel extends Context.Service<WorkflowModel, WorkflowModelService>()(
	"@checkfu/domain/WorkflowModel",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<WorkflowModelService, E, R>) =>
		Layer.effect(WorkflowModel, impl)
}
