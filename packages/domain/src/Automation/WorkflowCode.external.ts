import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
	AutomationActionAttempt,
	AutomationScriptCall,
	AutomationScriptCallLimit,
	ResolvedAutomationScriptTools,
	ErrorMessage,
	ErrorType,
	MAX_AUTOMATION_CODE_LENGTH,
	MAX_AUTOMATION_SCRIPT_TIMEOUT_SECONDS,
	PositiveInt,
} from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const WorkflowCodeRequest = Schema.Struct({
	script: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_AUTOMATION_CODE_LENGTH),
	),
	timeout: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_SCRIPT_TIMEOUT_SECONDS)),
	input: Schema.JsonObject,
	large_outputs: Schema.optionalKey(Schema.Literal(true)),
	state: Schema.optionalKey(Schema.JsonObject),
	tools: Schema.optionalKey(ResolvedAutomationScriptTools),
	max_calls: Schema.optionalKey(AutomationScriptCallLimit),
})
export type WorkflowCodeRequest = typeof WorkflowCodeRequest.Type

export const WorkflowCodeRefused = Schema.TaggedStruct("WorkflowCodeRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Boolean,
	script_calls: Schema.optionalKey(Schema.Array(AutomationScriptCall)),
})
export type WorkflowCodeRefused = typeof WorkflowCodeRefused.Type

export const WorkflowStateWrites = Schema.Struct({
	set: Schema.JsonObject,
	delete: Schema.Array(Schema.String),
})
export type WorkflowStateWrites = typeof WorkflowStateWrites.Type

export const WorkflowCodeOutput = Schema.Struct({
	output: Schema.Json,
	attempts: Schema.optionalKey(Schema.Array(AutomationActionAttempt)),
	script_calls: Schema.optionalKey(Schema.Array(AutomationScriptCall)),
	state_writes: Schema.optionalKey(WorkflowStateWrites),
})
export type WorkflowCodeOutput = typeof WorkflowCodeOutput.Type

// The run executor owns dispatch claims. The adapter uses the bound functions during a script activity.
export const WorkflowScriptDispatch = Context.Reference<{
	readonly claimed: Effect.Effect<boolean, never, RuntimeContext>
	readonly claim: Effect.Effect<boolean, never, RuntimeContext>
} | null>("@checkfu/domain/WorkflowScriptDispatch", { defaultValue: () => null })

export interface WorkflowCodeService {
	readonly run: (args: {
		readonly call_id: string
		readonly workspace_id: WorkspaceId
		readonly request: WorkflowCodeRequest
	}) => Effect.Effect<WorkflowCodeOutput, WorkflowCodeRefused>
}

export class WorkflowCode extends Context.Service<WorkflowCode, WorkflowCodeService>()(
	"@checkfu/domain/WorkflowCode",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<WorkflowCodeService, E, R>) =>
		Layer.effect(WorkflowCode, impl)
}
