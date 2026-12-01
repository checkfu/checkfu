import type { UpdateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"

export const showsChanges = (automation: JsonAutomation, changes: UpdateAutomationBody): boolean =>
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
		changes.schedule === undefined ||
			(changes.schedule === null
				? automation.schedule === null
				: automation.schedule !== null &&
					(changes.schedule.expression === undefined ||
						automation.schedule.expression === changes.schedule.expression) &&
					(changes.schedule.timezone === undefined ||
						automation.schedule.timezone === changes.schedule.timezone)),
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
	].every(Boolean)
