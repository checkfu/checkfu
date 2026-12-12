import { ErrorMessage, ErrorType } from "@checkfu/sdk/Schemas"
import type { AutomationResourceNode, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { AutomationSessionPosition } from "./AutomationTypes.ts"
import type { AutomationId } from "./Automation.id.ts"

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

export interface WorkflowResourcesService {
	readonly execute: (args: {
		readonly workspace_id: WorkspaceId
		readonly automation_id: AutomationId
		readonly run_id: string
		readonly step: string
		readonly request: AutomationResourceNode
		readonly position?: AutomationSessionPosition
	}) => Effect.Effect<WorkflowResourceResult, WorkflowResourceRefused>
}

export class WorkflowResources extends Context.Service<
	WorkflowResources,
	WorkflowResourcesService
>()("@checkfu/domain/WorkflowResources") {
	static readonly toLayer = <E, R>(impl: Effect.Effect<WorkflowResourcesService, E, R>) =>
		Layer.effect(WorkflowResources, impl)
}
