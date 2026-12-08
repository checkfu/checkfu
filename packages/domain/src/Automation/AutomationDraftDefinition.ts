import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { MAX_IDENTIFIER_LENGTH } from "../Session/SessionTypes.ts"
import { AutomationUpdated } from "./UpdateAutomation.command.ts"

const OptionalDefaultId = Schema.String.check(Schema.isMaxLength(MAX_IDENTIFIER_LENGTH))

export const AutomationDraftDefinition = Schema.Struct({
	...Struct.pick(AutomationUpdated.fields, [
		"name",
		"description",
		"text",
		"schedule",
		"session_inputs",
		"graph",
		"platform_triggers",
		"polling",
		"agent_version",
	]),
	agent_id: OptionalDefaultId,
	environment_id: OptionalDefaultId,
})
export type AutomationDraftDefinition = typeof AutomationDraftDefinition.Type
