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
	readonly firing_window_start: number
	readonly firing_window_count: number
}

const windowOpen = (state: FiringHistory, now: number): boolean =>
	now < state.firing_window_start + AUTOMATION_FIRING_WINDOW_MS

export const automationFiringLimit = (
	state: FiringHistory,
	now: number,
): typeof AutomationFiringLimit.Type | null => {
	if (state.runs - state.reported >= MAX_AUTOMATION_INFLIGHT_RUNS) {
		return "in_flight" as const
	}
	return windowOpen(state, now) && state.firing_window_count >= MAX_AUTOMATION_FIRINGS_PER_MINUTE
		? "per_minute"
		: null
}

export const recordAutomationFiring = (state: FiringHistory, at: number) =>
	windowOpen(state, at)
		? {
				firing_window_start: state.firing_window_start,
				firing_window_count: state.firing_window_count + 1,
			}
		: { firing_window_start: at, firing_window_count: 1 }

export const hasAutomationFiringCapacity = (state: FiringHistory, now: number): boolean =>
	automationFiringLimit(state, now) === null
