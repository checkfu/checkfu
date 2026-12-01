import type { SessionScheduleSeed } from "./session-schedule.ts"
import type { CreateAutomationBody, UpdateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { contextBody } from "./automation-context.ts"
import type { AutomationContext } from "./automation-context.ts"

import { messageOf } from "./automation-labels.ts"
import { scheduleOf } from "./automation-form-draft.ts"
import type { AutomationDraft } from "./automation-form-draft.ts"

export { firingLabel, messageOf } from "./automation-labels.ts"
export { draftOf, emptyDraft, localTimezone } from "./automation-form-draft.ts"
export type { AutomationDraft } from "./automation-form-draft.ts"

const initialEvents = (message: string) => [
	{ type: "user.message" as const, content: [{ type: "text" as const, text: message.trim() }] },
]

const descriptionOf = (draft: AutomationDraft): string | null =>
	draft.description.trim() === "" ? null : draft.description.trim()

const agentOf = (draft: AutomationDraft) =>
	draft.agentPin?.id === draft.agentId
		? { type: "agent" as const, id: draft.agentPin.id, version: draft.agentPin.version }
		: draft.agentId

type TextField = Exclude<keyof AutomationDraft, "context" | "agentPin" | "onceAt">

const contextChanges = (base: AutomationContext, draft: AutomationContext) => {
	const before = contextBody(base)
	const after = contextBody(draft)
	const edited = (field: keyof typeof before) =>
		canonicalJson(before[field]) !== canonicalJson(after[field])
	return {
		...(edited("resources") ? { resources: after.resources } : {}),
		...(edited("vault_ids") ? { vault_ids: after.vault_ids } : {}),
		...(edited("mcp_server_credentials")
			? { mcp_server_credentials: after.mcp_server_credentials }
			: {}),
		...(edited("machine_credentials") ? { machine_credentials: after.machine_credentials } : {}),
		...(edited("custom_tools") ? { custom_tools: after.custom_tools } : {}),
	}
}

export const createBodyOf = (draft: AutomationDraft): CreateAutomationBody => {
	const schedule = scheduleOf(draft)
	return {
		name: draft.name.trim(),
		description: descriptionOf(draft),
		agent: agentOf(draft),
		environment_id: draft.environmentId,
		initial_events: initialEvents(draft.message),
		schedule,
		...(draft.context.resources.length === 0
			? {}
			: { resources: contextBody(draft.context).resources }),
		...(draft.context.vaultIds.length === 0 ? {} : { vault_ids: draft.context.vaultIds }),
		...(draft.context.bindings.length === 0
			? {}
			: { mcp_server_credentials: contextBody(draft.context).mcp_server_credentials }),
		...(contextBody(draft.context).machine_credentials.length === 0
			? {}
			: { machine_credentials: contextBody(draft.context).machine_credentials }),
		...(draft.context.customTools === "refuse" ? {} : { custom_tools: draft.context.customTools }),
	}
}

const fieldEdited = (base: AutomationDraft, draft: AutomationDraft, field: TextField): boolean =>
	draft[field] !== base[field] && draft[field].trim() !== base[field]

export const changesOf = (base: AutomationDraft, draft: AutomationDraft): UpdateAutomationBody => {
	const next = createBodyOf(draft)
	const edited = (field: TextField) => fieldEdited(base, draft, field)
	const nextSchedule = scheduleOf(draft)
	const before = scheduleOf(base)
	return {
		...(edited("name") ? { name: next.name } : {}),
		...(edited("description") ? { description: next.description ?? null } : {}),
		...(canonicalJson(agentOf(base)) === canonicalJson(agentOf(draft))
			? {}
			: { agent: next.agent }),
		...contextChanges(base.context, draft.context),
		...(edited("environmentId") ? { environment_id: draft.environmentId } : {}),
		...(edited("message") ? { initial_events: next.initial_events } : {}),
		...(canonicalJson(nextSchedule) !== canonicalJson(before)
			? {
					schedule:
						nextSchedule?.type === "cron" && before?.type === "cron"
							? {
									...(edited("expression") ? { expression: nextSchedule.expression } : {}),
									...(edited("timezone") ? { timezone: nextSchedule.timezone } : {}),
								}
							: nextSchedule,
				}
			: {}),
	}
}

const agentPin = ({ agent }: JsonAutomation) => `${agent.id} (version ${agent.version})`

export const conflictsOf = (
	base: JsonAutomation,
	current: JsonAutomation,
	changes: UpdateAutomationBody,
) => {
	const before = base.schedule
	const after = current.schedule
	const changed = changes.schedule
	const cron = changed?.type === "once" ? undefined : changed
	const fields = [
		["Name", changes.name, base.name, current.name],
		["Description", changes.description, base.description, current.description],
		["Agent", changes.agent, agentPin(base), agentPin(current)],
		["Environment", changes.environment_id, base.environment_id, current.environment_id],
		["Message", changes.initial_events, messageOf(base), messageOf(current)],
		[
			"Schedule",
			cron === null ? "" : cron?.expression,
			before?.type === "cron" ? before.expression : "",
			after?.type === "cron" ? after.expression : "",
		],
		[
			"Timezone",
			cron === null ? "" : cron?.timezone,
			before?.type === "cron" ? before.timezone : "",
			after?.type === "cron" ? after.timezone : "",
		],
		[
			"One-time schedule",
			changed?.type === "once" ? changed.at : changed === undefined ? undefined : "",
			before?.type === "once" ? before.at : "",
			after?.type === "once" ? after.at : "",
		],
		[
			"Resources",
			changes.resources,
			canonicalJson(base.resources),
			canonicalJson(current.resources),
		],
		["Vaults", changes.vault_ids, canonicalJson(base.vault_ids), canonicalJson(current.vault_ids)],
		[
			"Credentials",
			changes.mcp_server_credentials,
			canonicalJson(base.mcp_server_credentials),
			canonicalJson(current.mcp_server_credentials),
		],
		[
			"Machine credentials",
			changes.machine_credentials,
			canonicalJson(base.machine_credentials),
			canonicalJson(current.machine_credentials),
		],
		["Application tools", changes.custom_tools, base.custom_tools, current.custom_tools],
	] as const
	return fields.flatMap(([label, edit, opened, newest]) =>
		edit !== undefined && opened !== newest ? [{ label, value: newest }] : [],
	)
}

export const rebaseDraft = (
	base: AutomationDraft,
	draft: AutomationDraft,
	latest: AutomationDraft,
): AutomationDraft => {
	const valueOf = (field: TextField) =>
		fieldEdited(base, draft, field) ? draft[field] : latest[field]
	const inputs = contextChanges(base.context, draft.context)
	const agentEdited = canonicalJson(agentOf(base)) !== canonicalJson(agentOf(draft))
	return {
		name: valueOf("name"),
		description: valueOf("description"),
		agentId: agentEdited ? draft.agentId : latest.agentId,
		agentPin: agentEdited ? draft.agentPin : latest.agentPin,
		environmentId: valueOf("environmentId"),
		message: valueOf("message"),
		expression: valueOf("expression"),
		timezone: valueOf("timezone"),
		onceAt: (draft.onceAt ?? "") === (base.onceAt ?? "") ? latest.onceAt : draft.onceAt,
		context: {
			resources:
				inputs.resources === undefined ? latest.context.resources : draft.context.resources,
			vaultIds: inputs.vault_ids === undefined ? latest.context.vaultIds : draft.context.vaultIds,
			bindings:
				inputs.mcp_server_credentials === undefined
					? latest.context.bindings
					: draft.context.bindings,
			...(inputs.machine_credentials === undefined
				? { forMachine: latest.context.forMachine, machine: latest.context.machine }
				: { forMachine: draft.context.forMachine, machine: draft.context.machine }),
			customTools:
				inputs.custom_tools === undefined ? latest.context.customTools : draft.context.customTools,
		},
	}
}

export const scheduledBody = (
	draft: AutomationDraft,
	seed?: SessionScheduleSeed,
): CreateAutomationBody => {
	const body = createBodyOf(draft)
	const event = seed?.startingEvents[0]
	if (seed === undefined || event === undefined || draft.message !== seed.draft.message) {
		return body
	}
	return {
		...body,
		initial_events: [
			event.content.every((block) => block.text.length > 0)
				? event
				: { type: "user.message", content: [{ type: "text", text: draft.message }] },
		],
	}
}
