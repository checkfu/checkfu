import type { SessionScheduleSeed } from "./session-schedule.ts"
import type { CreateAutomationBody, UpdateAutomationBody } from "@checkfu/sdk/Api"
import type { Automation } from "./effect-ui/AutomationData.ts"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import type {
	AutomationContext,
	AutomationResourceDraft,
	ResourceInput,
} from "./automation-context.ts"
import { resourceBody } from "./session-resources.ts"
import { messageOf } from "./automation-labels.ts"
import { agentSelector, scheduleOf } from "./automation-form-draft.ts"
import type { AutomationDraft } from "./automation-form-draft.ts"

export { firingLabel } from "./automation-firing-label.ts"
export { draftOf, emptyDraft } from "./automation-form-draft.ts"
export type { AutomationDraft } from "./automation-form-draft.ts"

const resourceOf = (row: AutomationResourceDraft): ResourceInput => {
	const { key: _key, original, ...draft } = row
	if (original !== undefined && canonicalJson(draft) === canonicalJson(original.draft)) {
		return original.body
	}
	const safeDraft = draft.type === "github_repository" ? { ...draft, token: "" } : draft
	return resourceBody(original === undefined ? safeDraft : { ...safeDraft, original })
}

const contextBody = (context: AutomationContext) => ({
	resources: context.resources.map(resourceOf),
	vault_ids: context.vaultIds,
	mcp_server_credentials: context.bindings.map(({ mcp_server_name, credential_id }) => ({
		mcp_server_name,
		credential_id,
	})),
	machine_credentials: Object.entries(context.forMachine ? context.machine : {}).map(
		([credential_id, env]) => ({
			credential_id,
			...(env.trim() === "" ? {} : { env: env.trim() }),
		}),
	),
	custom_tools: context.customTools,
	approvals: context.approvals,
})

const initialEvents = (message: string) => [
	{ type: "user.message" as const, content: [{ type: "text" as const, text: message.trim() }] },
]

const descriptionOf = (draft: AutomationDraft): string | null =>
	draft.description.trim() === "" ? null : draft.description.trim()

const agentOf = (draft: AutomationDraft) =>
	draft.agentPin?.id === draft.agentId ? agentSelector(draft.agentPin) : draft.agentId

type TextField = Exclude<keyof AutomationDraft, "context" | "agentPin" | "onceAt" | "workflow">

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
		...(edited("approvals") ? { approvals: after.approvals } : {}),
	}
}

export const createBodyOf = (draft: AutomationDraft): CreateAutomationBody => {
	const schedule = scheduleOf(draft)
	return {
		name: draft.name.trim(),
		description: descriptionOf(draft),
		...(draft.agentId === "" ? {} : { agent: agentOf(draft) }),
		...(draft.environmentId === "" ? {} : { environment_id: draft.environmentId }),
		...(draft.message.trim() === "" ? {} : { initial_events: initialEvents(draft.message) }),
		...(draft.workflow === true
			? { start: "finish", nodes: { finish: { type: "end" as const } } }
			: {}),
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
		...(draft.context.approvals === "refuse" ? {} : { approvals: draft.context.approvals }),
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
			: { agent: next.agent ?? null }),
		...contextChanges(base.context, draft.context),
		...(edited("environmentId") ? { environment_id: next.environment_id ?? null } : {}),
		...(edited("message") ? { initial_events: next.initial_events ?? null } : {}),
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

const agentPin = ({ agent }: Automation) =>
	agent === null
		? null
		: agent.profile === undefined
			? `${agent.id} (version ${agent.version})`
			: `${agent.id} (profile ${agent.profile})`

const scheduleLabel = (schedule: Automation["schedule"]) =>
	schedule === null
		? "On demand"
		: schedule.type === "once"
			? schedule.at
			: `${schedule.expression} · ${schedule.timezone}`

const scheduleConflicts = (
	before: Automation["schedule"],
	after: Automation["schedule"],
	changed: UpdateAutomationBody["schedule"],
) => {
	if (changed === undefined || canonicalJson(before) === canonicalJson(after)) {
		return []
	}
	if (
		before?.type !== "cron" ||
		after?.type !== "cron" ||
		changed?.type === "once" ||
		changed === null
	) {
		return [{ label: "Schedule", value: scheduleLabel(after) }]
	}
	return [
		...(changed.expression === undefined || before.expression === after.expression
			? []
			: [{ label: "Schedule", value: after.expression }]),
		...(changed.timezone === undefined || before.timezone === after.timezone
			? []
			: [{ label: "Timezone", value: after.timezone }]),
	]
}

export const conflictsOf = (
	base: Automation,
	current: Automation,
	changes: UpdateAutomationBody,
) => {
	const fields = [
		["Name", changes.name, base.name, current.name],
		["Description", changes.description, base.description, current.description],
		["Agent", changes.agent, agentPin(base), agentPin(current)],
		["Environment", changes.environment_id, base.environment_id, current.environment_id],
		["Message", changes.initial_events, messageOf(base), messageOf(current)],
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
		["Approvals", changes.approvals, base.approvals, current.approvals],
	] as const
	return [
		...fields.flatMap(([label, edit, opened, newest]) =>
			edit !== undefined && opened !== newest ? [{ label, value: newest }] : [],
		),
		...scheduleConflicts(base.schedule, current.schedule, changes.schedule),
	]
}

export const rebaseDraft = (
	base: AutomationDraft,
	draft: AutomationDraft,
	latest: AutomationDraft,
): AutomationDraft => {
	const valueOf = (field: TextField) =>
		fieldEdited(base, draft, field) ? draft[field] : latest[field]
	const before = scheduleOf(base)
	const edited = scheduleOf(draft)
	const refreshed = scheduleOf(latest)
	const schedule =
		canonicalJson(before) === canonicalJson(edited)
			? refreshed
			: before?.type === "cron" && edited?.type === "cron" && refreshed?.type === "cron"
				? {
						type: "cron" as const,
						expression: valueOf("expression"),
						timezone: valueOf("timezone"),
					}
				: edited
	const inputs = contextChanges(base.context, draft.context)
	const agentEdited = canonicalJson(agentOf(base)) !== canonicalJson(agentOf(draft))
	return {
		name: valueOf("name"),
		description: valueOf("description"),
		agentId: agentEdited ? draft.agentId : latest.agentId,
		agentPin: agentEdited ? draft.agentPin : latest.agentPin,
		environmentId: valueOf("environmentId"),
		message: valueOf("message"),
		expression: schedule?.type === "cron" ? schedule.expression : "",
		timezone: schedule?.type === "cron" ? schedule.timezone : "",
		onceAt: schedule?.type === "once" ? schedule.at : undefined,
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
			approvals:
				inputs.approvals === undefined ? latest.context.approvals : draft.context.approvals,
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
