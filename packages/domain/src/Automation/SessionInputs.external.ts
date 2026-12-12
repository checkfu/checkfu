import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { AutomationId, WorkflowSessionLink } from "./Automation.id.ts"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { SessionId } from "../Session/Session.id.ts"
import { ErrorMessage, ErrorType } from "../Session/SessionTypes.ts"
import type { IncomingAutomationEvent } from "./IncomingAutomationEvent.ts"

export const SessionInputsRefused = Schema.TaggedStruct("SessionInputsRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Boolean,
})
export type SessionInputsRefused = typeof SessionInputsRefused.Type

export const SessionInputsUnavailable = Schema.TaggedStruct("SessionInputsUnavailable", {})
export type SessionInputsUnavailable = typeof SessionInputsUnavailable.Type

export interface SessionInputsService {
	readonly open: (args: {
		readonly session_id: SessionId
		readonly workspace_id?: WorkspaceId
		readonly automation_id: AutomationId
		readonly automation_run?: typeof WorkflowSessionLink.Type
		readonly agent_id: string
		readonly agent_version: number | null
		readonly environment_id: string
		readonly title: string | null
		readonly text: string
		readonly incoming_event?: IncomingAutomationEvent
		readonly inputs: string
		readonly reuse_key?: string
	}) => Effect.Effect<void, SessionInputsRefused | SessionInputsUnavailable>
}

export class SessionInputs extends Context.Service<SessionInputs, SessionInputsService>()(
	"@checkfu/domain/SessionInputs",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<SessionInputsService, E, R>) =>
		Layer.effect(SessionInputs, impl)
}

export const SessionInputsUnresolved = SessionInputs.toLayer(
	Effect.succeed({ open: () => Effect.fail(SessionInputsUnavailable.make({})) }),
)
