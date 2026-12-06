import * as Domain from "@alchemy.run/domain"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { AutomationId, WorkflowSessionLink } from "./Automation.id.ts"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { SessionId } from "../Session/Session.id.ts"
import {
	ErrorMessage,
	ErrorType,
	MessageText,
	PositiveInt,
	ResourceId,
	SessionTitle,
} from "../Session/SessionTypes.ts"
import { AutomationSessionInputsText } from "./AutomationTypes.ts"
import { IncomingAutomationEvent } from "./IncomingAutomationEvent.ts"

export const SessionInputsRefused = Schema.TaggedStruct("SessionInputsRefused", {
	error_type: ErrorType,
	message: ErrorMessage,
	unrecoverable: Schema.Boolean,
})
export type SessionInputsRefused = typeof SessionInputsRefused.Type

export const SessionInputsUnavailable = Schema.TaggedStruct("SessionInputsUnavailable", {})

export class SessionInputs extends Domain.ExternalSystem("SessionInputs", {
	open: {
		args: {
			session_id: SessionId,
			workspace_id: Schema.optionalKey(WorkspaceId),
			automation_id: AutomationId,
			automation_run: Schema.optionalKey(WorkflowSessionLink),
			agent_id: ResourceId,
			agent_version: Schema.NullOr(PositiveInt),
			environment_id: ResourceId,
			title: Schema.NullOr(SessionTitle),
			text: MessageText,
			incoming_event: Schema.optionalKey(IncomingAutomationEvent),
			inputs: AutomationSessionInputsText,
		},
		error: [SessionInputsRefused, SessionInputsUnavailable],
	},
}) {}

export const SessionInputsUnresolved = SessionInputs.toLayer(
	Effect.succeed({ open: () => Effect.fail(SessionInputsUnavailable.make({})) }),
)
