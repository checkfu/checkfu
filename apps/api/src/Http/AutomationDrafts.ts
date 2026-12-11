import type { AutomationDraftDefinition } from "@checkfu/domain/Automation/AutomationDraftDefinition"
import type { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import type { AutomationVersionSnapshot } from "@checkfu/domain/Automation/AutomationVersionView.view"
import { decodeAutomationPolling } from "@checkfu/domain/Automation/Polling"
import { decodePlatformAutomationConfig } from "@checkfu/domain/Automation/PlatformAutomationTrigger"
import { publicSchedule } from "@checkfu/domain/Automation/Schedule"
import type { AutomationDraft as AutomationDraftResource, AutomationDraftDocument } from "./Api.ts"
import { sessionInputsOfSnapshot } from "./AutomationSessionInputs.ts"
import { graphOfSnapshot } from "./AutomationGraphValidation.ts"

const draftDocumentOf = (definition: AutomationDraftDefinition): AutomationDraftDocument => {
	const { agent_id, agent_version, environment_id, graph, text, schedule } = definition
	const polling = decodeAutomationPolling(definition.polling)
	return {
		name: definition.name,
		description: definition.description,
		...(agent_id === "" ? {} : { agent: { type: "agent", id: agent_id, version: agent_version } }),
		...(environment_id === "" ? {} : { environment_id }),
		...(text === null
			? {}
			: { initial_events: [{ type: "user.message", content: [{ type: "text", text }] }] }),
		schedule: publicSchedule(schedule),
		...(graph === "" ? {} : graphOfSnapshot(graph)),
		...sessionInputsOfSnapshot(definition.session_inputs || undefined),
		platform_triggers: decodePlatformAutomationConfig(definition.platform_triggers),
		...(polling === undefined ? {} : { polling }),
	}
}

export const draftDefinitionOfVersion = (
	version: AutomationVersionSnapshot,
): AutomationDraftDefinition => ({
	name: version.name,
	description: version.description,
	agent_id: version.agent_id ?? "",
	agent_version: version.agent_version ?? 0,
	environment_id: version.environment_id ?? "",
	text: version.text,
	schedule: version.schedule,
	session_inputs: version.session_inputs ?? "",
	graph: version.graph ?? "",
	platform_triggers: version.platform_triggers ?? "",
	polling: version.polling ?? "",
})

export const emptyDraft = (
	automation_id: AutomationId,
	revision: number,
): AutomationDraftResource => ({
	type: "automation_draft",
	automation_id,
	revision,
	draft: { status: "empty" },
})
export const savedDraft = (
	automation_id: AutomationId,
	revision: number,
	base_revision: number,
	definition: AutomationDraftDefinition,
	source_revision?: number,
): AutomationDraftResource => ({
	type: "automation_draft",
	automation_id,
	revision,
	draft: {
		status: "saved",
		base_revision,
		...(source_revision === undefined ? {} : { source_revision }),
		definition: draftDocumentOf(definition),
	},
})
