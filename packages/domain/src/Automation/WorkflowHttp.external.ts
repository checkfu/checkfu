import { AutomationHttpMethod, AutomationHttpNode } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { ErrorMessage, ErrorType } from "../Session/SessionTypes.ts"

export const WorkflowHttpRequest = Schema.Struct({
	url: Schema.String,
	method: AutomationHttpMethod,
	headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
	body: Schema.optionalKey(Schema.String),
	credential: AutomationHttpNode.fields.credential,
	retry: AutomationHttpNode.fields.retry,
})
export type WorkflowHttpRequest = typeof WorkflowHttpRequest.Type

export const WorkflowHttpRefused = Schema.TaggedStruct("WorkflowHttpRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Literal(false),
	retryable: Schema.optionalKey(Schema.Literal(true)),
	http_status: Schema.optionalKey(Schema.Int),
})
export type WorkflowHttpRefused = typeof WorkflowHttpRefused.Type

export interface WorkflowHttpService {
	readonly send: (args: {
		readonly call_id: string
		readonly workspace_id: WorkspaceId
		readonly request: WorkflowHttpRequest
		readonly large_outputs?: true
	}) => Effect.Effect<
		{ readonly output: { readonly status: number; readonly body: Schema.Json } },
		WorkflowHttpRefused
	>
}

export class WorkflowHttp extends Context.Service<WorkflowHttp, WorkflowHttpService>()(
	"@checkfu/domain/WorkflowHttp",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<WorkflowHttpService, E, R>) =>
		Layer.effect(WorkflowHttp, impl)
}
