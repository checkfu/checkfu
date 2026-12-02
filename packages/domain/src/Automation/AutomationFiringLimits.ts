import {
	MAX_AUTOMATION_FIRINGS_PER_MINUTE,
	MAX_AUTOMATION_INFLIGHT_RUNS,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const AutomationFiringLimit = Schema.Literals(["in_flight", "per_minute"])

export const AUTOMATION_FIRING_WINDOW_MS = 60_000

interface FiringHistory {
	readonly runs: number
	readonly reported: number
	readonly recent_firings?: ReadonlyArray<number>
}

export const automationFiringLimit = (
	state: FiringHistory,
	now: number,
): typeof AutomationFiringLimit.Type | null => {
	if (state.runs - state.reported >= MAX_AUTOMATION_INFLIGHT_RUNS) {
		return "in_flight" as const
	}
	return (state.recent_firings ?? []).filter((at) => at > now - AUTOMATION_FIRING_WINDOW_MS)
		.length >= MAX_AUTOMATION_FIRINGS_PER_MINUTE
		? ("per_minute" as const)
		: null
}

export const recordAutomationFiring = (state: FiringHistory, at: number) =>
	[
		...(state.recent_firings ?? []).filter((firing) => firing > at - AUTOMATION_FIRING_WINDOW_MS),
		at,
	].slice(-MAX_AUTOMATION_FIRINGS_PER_MINUTE)

export const hasAutomationFiringCapacity = (state: FiringHistory, now: number): boolean =>
	automationFiringLimit(state, now) === null
