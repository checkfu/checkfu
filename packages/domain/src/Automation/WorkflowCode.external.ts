import * as Domain from "@alchemy.run/domain"
import {
	ErrorMessage,
	ErrorType,
	MAX_AUTOMATION_CODE_LENGTH,
	MAX_AUTOMATION_CODE_TIMEOUT_SECONDS,
	PositiveInt,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const WorkflowCodeRequest = Schema.Struct({
	script: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_AUTOMATION_CODE_LENGTH),
	),
	timeout: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_CODE_TIMEOUT_SECONDS)),
	input: Schema.JsonObject,
})
export type WorkflowCodeRequest = typeof WorkflowCodeRequest.Type

export const WorkflowCodeRefused = Schema.TaggedStruct("WorkflowCodeRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Boolean,
})
export type WorkflowCodeRefused = typeof WorkflowCodeRefused.Type

export class WorkflowCode extends Domain.ExternalSystem("WorkflowCode", {
	run: {
		args: { call_id: ResourceId, request: WorkflowCodeRequest },
		success: { output: Schema.Json },
		error: [WorkflowCodeRefused],
	},
}) {}
