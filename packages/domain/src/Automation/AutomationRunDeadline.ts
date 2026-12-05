import * as Context from "effect/Context"

export const DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS = 24 * 60 * 60

export const AutomationRunDeadline = Context.Reference<number>("checkfu/AutomationRunDeadline", {
	defaultValue: () => DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS,
})

export const automationWaitDeadline = (deadline: number, executionDeadline: number | undefined) =>
	Math.min(deadline, executionDeadline ?? deadline)
