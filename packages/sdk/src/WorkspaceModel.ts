import * as Schema from "effect/Schema"

export const WORKSPACE_DEFAULT_MODEL = "workspace-default"
export const WORKSPACE_FAST_MODEL = "workspace-fast"
export type WorkspaceModelAlias = typeof WORKSPACE_DEFAULT_MODEL | typeof WORKSPACE_FAST_MODEL

/** Whether an agent's model id names its workspace's model instead of a model. */
export const isWorkspaceModelAlias = (modelId: string): modelId is WorkspaceModelAlias =>
	modelId === WORKSPACE_DEFAULT_MODEL || modelId === WORKSPACE_FAST_MODEL

/** The ID of a model itself, never the name of a workspace's setting. */
export const ConcreteModelId = Schema.String.check(Schema.isMinLength(1))
	.annotate({
		description: "Model ID, as an agent names one.",
	})
	.check(Schema.makeFilter((id: string) => !isWorkspaceModelAlias(id) || "Name a model."))
	.pipe(Schema.brand("ConcreteModelId"))

export const WorkspaceModel = Schema.Struct({
	id: ConcreteModelId,
	provider_credential_id: Schema.NullOr(Schema.String).annotate({
		description: "The saved credential the model runs on. Null uses deployment credentials.",
	}),
})
export type WorkspaceModel = typeof WorkspaceModel.Type
