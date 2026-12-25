import * as Schema from "effect/Schema"

export const WorkflowStateWrites = Schema.Struct({
	set: Schema.JsonObject,
	delete: Schema.Array(Schema.String),
})
export type WorkflowStateWrites = typeof WorkflowStateWrites.Type
