import * as Domain from "@alchemy.run/domain"
import type * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationId } from "./Automation.id.ts"
import { PositiveInt } from "./AutomationTypes.ts"
import { AutomationViewState } from "./AutomationView.view.ts"
import { AutomationCreated } from "./CreateAutomation.command.ts"
import { AutomationUpdated } from "./UpdateAutomation.command.ts"

const AutomationVersionKey = Schema.String.pipe(Schema.brand("AutomationVersionKey"))

export const automationVersionKey = (id: AutomationId, revision: number) =>
	AutomationVersionKey.make(`${id}@${revision}`)

const AutomationVersionState = Schema.Struct({
	...Struct.pick(AutomationViewState.fields, [
		"name",
		"description",
		"agent_id",
		"agent_version",
		"environment_id",
		"text",
		"schedule",
		"session_inputs",
		"graph",
		"platform_triggers",
		"polling",
	]),
	automation_id: AutomationId,
	revision: PositiveInt,
	created_at: Schema.DateTimeUtc,
})
export type AutomationVersionSnapshot = typeof AutomationVersionState.Type

const definitionOf = (
	automation_id: AutomationId,
	revision: number,
	created_at: DateTime.Utc,
	event: AutomationCreated | AutomationUpdated,
): AutomationVersionSnapshot => ({
	automation_id,
	revision,
	created_at,
	name: event.name,
	description: event.description,
	agent_id: event.agent_id === "" ? null : event.agent_id,
	agent_version: event.agent_version === 0 ? null : event.agent_version,
	environment_id: event.environment_id === "" ? null : event.environment_id,
	text: event.text === "" ? null : event.text,
	schedule: event.schedule,
	...(event.session_inputs ? { session_inputs: event.session_inputs } : {}),
	...(event.graph === "" ? {} : { graph: event.graph }),
	...(event.platform_triggers ? { platform_triggers: event.platform_triggers } : {}),
	...(event.polling === "" ? {} : { polling: event.polling }),
})

export class AutomationVersionView extends Domain.View("AutomationVersionView", {
	version: 1,
	from: [Automation],
	key: AutomationVersionKey,
	events: [AutomationCreated, AutomationUpdated],
	keyOf: {
		"automation.created": ({ source }) => automationVersionKey(source.id, 1),
		"automation.updated": ({ event, source }) => automationVersionKey(source.id, event.revision),
	},
	state: Schema.NullOr(AutomationVersionState),
	initial: null,
	evolve: {
		"automation.created": (state, event, ctx) =>
			state ?? definitionOf(ctx.source.id, 1, ctx.at, event),
		"automation.updated": (state, event, ctx) =>
			state ?? definitionOf(ctx.source.id, event.revision, ctx.at, event),
	},
}) {}
