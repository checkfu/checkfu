import type { UpdateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"

type AutomationUpdate = typeof UpdateAutomationBody.Encoded

const scheduleMatches = (
	current: JsonAutomation["schedule"],
	requested: AutomationUpdate["schedule"],
) => {
	if (requested === undefined) {
		return true
	}
	if (requested === null) {
		return current === null
	}
	if (requested.type === "once") {
		return current?.type === "once" && Date.parse(current.at) === Date.parse(requested.at)
	}
	return (
		current?.type === "cron" &&
		(requested.expression === undefined || current.expression === requested.expression) &&
		(requested.timezone === undefined || current.timezone === requested.timezone)
	)
}

export const showsChanges = (automation: JsonAutomation, changes: AutomationUpdate): boolean =>
	[
		changes.name === undefined || automation.name === changes.name,
		changes.description === undefined || automation.description === changes.description,
		changes.agent === undefined ||
			(typeof changes.agent === "string"
				? automation.agent.id === changes.agent
				: automation.agent.id === changes.agent.id &&
					(changes.agent.version === undefined ||
						automation.agent.version === changes.agent.version)),
		changes.environment_id === undefined || automation.environment_id === changes.environment_id,
		changes.initial_events === undefined ||
			canonicalJson(automation.initial_events) === canonicalJson(changes.initial_events),
		scheduleMatches(automation.schedule, changes.schedule),
		changes.resources === undefined ||
			canonicalJson(automation.resources) === canonicalJson(changes.resources),
		changes.vault_ids === undefined ||
			canonicalJson(automation.vault_ids) === canonicalJson(changes.vault_ids),
		changes.mcp_server_credentials === undefined ||
			canonicalJson(automation.mcp_server_credentials) ===
				canonicalJson(changes.mcp_server_credentials),
		changes.machine_credentials === undefined ||
			canonicalJson(automation.machine_credentials) === canonicalJson(changes.machine_credentials),
		changes.custom_tools === undefined || automation.custom_tools === changes.custom_tools,
		changes.start === undefined || automation.start === changes.start,
		changes.nodes === undefined || canonicalJson(automation.nodes) === canonicalJson(changes.nodes),
		changes.platform_triggers === undefined ||
			canonicalJson(automation.platform_triggers ?? []) ===
				canonicalJson(changes.platform_triggers),
		changes.polling === undefined ||
			canonicalJson(automation.polling ?? null) === canonicalJson(changes.polling),
	].every(Boolean)
