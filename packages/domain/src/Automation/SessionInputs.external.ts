import * as Domain from "@alchemy.run/domain"
import { AutomationId } from "@checkfu/sdk/Schemas"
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
			automation_id: AutomationId,
			agent_id: ResourceId,
			agent_version: Schema.NullOr(PositiveInt),
			environment_id: ResourceId,
			title: Schema.NullOr(SessionTitle),
			text: MessageText,
			inputs: AutomationSessionInputsText,
		},
		error: [SessionInputsRefused, SessionInputsUnavailable],
	},
}) {}

export const SessionInputsUnresolved = SessionInputs.toLayer(
	Effect.succeed({ open: () => Effect.fail(SessionInputsUnavailable.make({})) }),
)
