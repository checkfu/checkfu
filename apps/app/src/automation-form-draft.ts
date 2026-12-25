import type { Automation } from "./effect-ui/AutomationData.ts"
import { contextOf, emptyContext } from "./automation-context.ts"
import type { AutomationContext } from "./automation-context.ts"
import { messageOf } from "./automation-labels.ts"

export interface AutomationDraft {
	readonly name: string
	readonly description: string
	readonly agentId: string
	readonly environmentId: string
	readonly message: string
	readonly expression: string
	readonly timezone: string
	readonly onceAt?: string | undefined
	readonly agentPin?: NonNullable<Automation["agent"]> | undefined
	readonly workflow?: boolean
	readonly context: AutomationContext
}

export const agentSelector = ({ id, version, profile }: NonNullable<Automation["agent"]>) => ({
	type: "agent" as const,
	id,
	...(profile === undefined ? { version } : { profile }),
})

export const scheduleOf = (draft: AutomationDraft): Automation["schedule"] => {
	const at = draft.onceAt?.trim()
	if (at !== undefined && at !== "") {
		return { type: "once", at }
	}
	const expression = draft.expression.trim()
	const timezone = draft.timezone.trim()
	return expression === "" && timezone === "" ? null : { type: "cron", expression, timezone }
}

export const localTimezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

/** The zone an automation's times are shown in. */
export const automationZone = (schedule: Automation["schedule"] | undefined): string =>
	schedule === null || schedule === undefined
		? localTimezone()
		: schedule.type === "cron"
			? schedule.timezone
			: "UTC"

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

export const draftOf = (automation: Automation): AutomationDraft => ({
	name: automation.name,
	description: automation.description ?? "",
	agentId: automation.agent?.id ?? "",
	environmentId: automation.environment_id ?? "",
	message: messageOf(automation),
	expression: automation.schedule?.type === "cron" ? automation.schedule.expression : "",
	timezone: automation.schedule?.type === "cron" ? automation.schedule.timezone : "",
	...(automation.schedule?.type === "once" ? { onceAt: automation.schedule.at } : {}),
	agentPin: automation.agent ?? undefined,
	context: contextOf(automation),
})
