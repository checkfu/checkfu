import { AutomationStoredOutput, ErrorMessage, ErrorType } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { AutomationId } from "./Automation.id.ts"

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

export interface WorkflowOutputsOwner {
	readonly workspace_id: WorkspaceId
	readonly automation_id: AutomationId
}

export interface WorkflowOutputsRun extends WorkflowOutputsOwner {
	readonly run_id: string
}

export interface WorkflowOutputsService {
	readonly put: (
		args: WorkflowOutputsRun & { readonly step: string; readonly output: Schema.Json },
	) => Effect.Effect<AutomationStoredOutput, WorkflowOutputRefused>
	readonly find: (
		args: WorkflowOutputsRun & { readonly step: string },
	) => Effect.Effect<{ readonly reference: AutomationStoredOutput | null }, WorkflowOutputRefused>
	readonly get: (
		args: WorkflowOutputsRun & { readonly reference: AutomationStoredOutput },
	) => Effect.Effect<
		{ readonly stored: { readonly output: Schema.Json } | null },
		WorkflowOutputRefused
	>
	readonly preview: (
		args: WorkflowOutputsRun & { readonly reference: AutomationStoredOutput },
	) => Effect.Effect<{ readonly preview?: string }, WorkflowOutputRefused>
	readonly eraseRun: (args: WorkflowOutputsRun) => Effect.Effect<object, WorkflowOutputRefused>
	readonly eraseAutomation: (
		args: WorkflowOutputsOwner,
	) => Effect.Effect<object, WorkflowOutputRefused>
}

export class WorkflowOutputs extends Context.Service<WorkflowOutputs, WorkflowOutputsService>()(
	"@checkfu/domain/WorkflowOutputs",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<WorkflowOutputsService, E, R>) =>
		Layer.effect(WorkflowOutputs, impl)
}
