import type { CreateAutomationBody, UpdateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { canonicalProjectJson } from "@checkfu/authoring/project"
import { contextBody, contextOf, emptyContext } from "./automation-context.ts"
import type { AutomationContext } from "./automation-context.ts"

export interface AutomationDraft {
	readonly name: string
	readonly description: string
	readonly agentId: string
	readonly environmentId: string
	readonly message: string
	readonly expression: string
	readonly timezone: string
	readonly agentPin: JsonAutomation["agent"] | undefined
	readonly context: AutomationContext
}

export const localTimezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

export const emptyDraft = (timezone: string): AutomationDraft => ({
	name: "",
	description: "",
	agentId: "",
	environmentId: "",
	message: "",
	expression: "0 9 * * 1-5",
	timezone,
	agentPin: undefined,
	context: emptyContext(),
})

export const messageOf = (automation: JsonAutomation): string =>
	automation.initial_events
		.flatMap((event) => event.content)
		.map((block) => block.text)
		.join("\n")

export const draftOf = (automation: JsonAutomation): AutomationDraft => ({
	name: automation.name,
	description: automation.description ?? "",
	agentId: automation.agent.id,
	environmentId: automation.environment_id,
	message: messageOf(automation),
	expression: automation.schedule.expression,
	timezone: automation.schedule.timezone,
	agentPin: automation.agent,
	context: contextOf(automation),
})

const initialEvents = (message: string) => [
	{ type: "user.message" as const, content: [{ type: "text" as const, text: message.trim() }] },
]

const schedule = (draft: AutomationDraft) => ({
	type: "cron" as const,
	expression: draft.expression.trim(),
	timezone: draft.timezone.trim(),
})

const descriptionOf = (draft: AutomationDraft): string | null =>
	draft.description.trim() === "" ? null : draft.description.trim()

const agentOf = (draft: AutomationDraft) =>
	draft.agentPin?.id === draft.agentId
		? { type: "agent" as const, id: draft.agentPin.id, version: draft.agentPin.version }
		: draft.agentId

type TextField = Exclude<keyof AutomationDraft, "context" | "agentPin">

const contextChanges = (base: AutomationContext, draft: AutomationContext) => {
	const before = contextBody(base)
	const after = contextBody(draft)
	const edited = (field: keyof typeof before) =>
		canonicalProjectJson(before[field]) !== canonicalProjectJson(after[field])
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

export const createBodyOf = (draft: AutomationDraft): CreateAutomationBody => ({
	name: draft.name.trim(),
	description: descriptionOf(draft),
	agent: agentOf(draft),
	environment_id: draft.environmentId,
	initial_events: initialEvents(draft.message),
	schedule: schedule(draft),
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
})

const fieldEdited = (base: AutomationDraft, draft: AutomationDraft, field: TextField): boolean =>
	draft[field] !== base[field] && draft[field].trim() !== base[field]

export const changesOf = (base: AutomationDraft, draft: AutomationDraft): UpdateAutomationBody => {
	const next = createBodyOf(draft)
	const edited = (field: TextField) => fieldEdited(base, draft, field)
	return {
		...(edited("name") ? { name: next.name } : {}),
		...(edited("description") ? { description: next.description ?? null } : {}),
		...(canonicalProjectJson(agentOf(base)) === canonicalProjectJson(agentOf(draft))
			? {}
			: { agent: next.agent }),
		...contextChanges(base.context, draft.context),
		...(edited("environmentId") ? { environment_id: draft.environmentId } : {}),
		...(edited("message") ? { initial_events: next.initial_events } : {}),
		...(edited("expression") || edited("timezone")
			? {
					schedule: {
						...(edited("expression") ? { expression: next.schedule.expression } : {}),
						...(edited("timezone") ? { timezone: next.schedule.timezone } : {}),
					},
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
	const fields = [
		["Name", changes.name, base.name, current.name],
		["Description", changes.description, base.description, current.description],
		["Agent", changes.agent, agentPin(base), agentPin(current)],
		["Environment", changes.environment_id, base.environment_id, current.environment_id],
		["Message", changes.initial_events, messageOf(base), messageOf(current)],
		[
			"Schedule",
			changes.schedule?.expression,
			base.schedule.expression,
			current.schedule.expression,
		],
		["Timezone", changes.schedule?.timezone, base.schedule.timezone, current.schedule.timezone],
		[
			"Resources",
			changes.resources,
			canonicalProjectJson(base.resources),
			canonicalProjectJson(current.resources),
		],
		[
			"Vaults",
			changes.vault_ids,
			canonicalProjectJson(base.vault_ids),
			canonicalProjectJson(current.vault_ids),
		],
		[
			"Credentials",
			changes.mcp_server_credentials,
			canonicalProjectJson(base.mcp_server_credentials),
			canonicalProjectJson(current.mcp_server_credentials),
		],
		[
			"Machine credentials",
			changes.machine_credentials,
			canonicalProjectJson(base.machine_credentials),
			canonicalProjectJson(current.machine_credentials),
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
	const agentEdited = canonicalProjectJson(agentOf(base)) !== canonicalProjectJson(agentOf(draft))
	return {
		name: valueOf("name"),
		description: valueOf("description"),
		agentId: agentEdited ? draft.agentId : latest.agentId,
		agentPin: agentEdited ? draft.agentPin : latest.agentPin,
		environmentId: valueOf("environmentId"),
		message: valueOf("message"),
		expression: valueOf("expression"),
		timezone: valueOf("timezone"),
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
			canonicalProjectJson(automation.initial_events) ===
				canonicalProjectJson(changes.initial_events),
		changes.schedule?.expression === undefined ||
			automation.schedule.expression === changes.schedule.expression,
		changes.schedule?.timezone === undefined ||
			automation.schedule.timezone === changes.schedule.timezone,
		changes.resources === undefined ||
			canonicalProjectJson(automation.resources) === canonicalProjectJson(changes.resources),
		changes.vault_ids === undefined ||
			canonicalProjectJson(automation.vault_ids) === canonicalProjectJson(changes.vault_ids),
		changes.mcp_server_credentials === undefined ||
			canonicalProjectJson(automation.mcp_server_credentials) ===
				canonicalProjectJson(changes.mcp_server_credentials),
		changes.machine_credentials === undefined ||
			canonicalProjectJson(
				automation.machine_credentials.map(({ credential_id, env }) => ({
					credential_id,
					...(env === null ? {} : { env }),
				})),
			) === canonicalProjectJson(changes.machine_credentials),
		changes.custom_tools === undefined || automation.custom_tools === changes.custom_tools,
	].every(Boolean)

const firingFormat = (timeZone: string, withYear: boolean) =>
	new Intl.DateTimeFormat(undefined, {
		weekday: "short",
		...(withYear ? { year: "numeric" } : {}),
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		timeZone,
		timeZoneName: "short",
	})

const yearFormat = (timeZone: string) =>
	new Intl.DateTimeFormat("en", { calendar: "gregory", year: "numeric", timeZone })

const firingYear = (timeZone: string) => {
	try {
		return yearFormat(timeZone)
	} catch (error) {
		if (error instanceof RangeError) {
			return yearFormat("UTC")
		}
		throw error
	}
}

export const firingLabel = (iso: string, timezone: string, now = Date.now()): string => {
	const at = new Date(iso)
	const year = firingYear(timezone)
	const withYear = year.format(at) !== year.format(now)
	return firingFormat(year.resolvedOptions().timeZone, withYear).format(at)
}
