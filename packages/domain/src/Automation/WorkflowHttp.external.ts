import * as Domain from "@alchemy.run/domain"
import { AutomationHttpMethod, AutomationHttpNode, WorkspaceId } from "@checkfu/sdk/Schemas"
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

export const WorkflowHttpRefused = Schema.TaggedStruct("WorkflowHttpRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Literal(false),
	retryable: Schema.optionalKey(Schema.Literal(true)),
	http_status: Schema.optionalKey(Schema.Int),
})

export class WorkflowHttp extends Domain.ExternalSystem("WorkflowHttp", {
	send: {
		args: {
			call_id: Schema.String,
			workspace_id: WorkspaceId,
			request: WorkflowHttpRequest,
			large_outputs: Schema.optionalKey(Schema.Literal(true)),
		},
		success: { output: Schema.Struct({ status: Schema.Int, body: Schema.Json }) },
		error: [WorkflowHttpRefused],
	},
}) {}
