import { expect, it } from "@effect/vitest"
import {
	MAX_AUTOMATION_FIRINGS_PER_MINUTE,
	MAX_AUTOMATION_INFLIGHT_RUNS,
} from "@checkfu/sdk/Schemas"
import {
	AUTOMATION_FIRING_WINDOW_MS,
	automationFiringLimit,
	recordAutomationFiring,
} from "../src/Automation/AutomationFiringLimits.ts"

it("counts unfinished runs independently from the rolling firing limit", () => {
	const now = 120_000
	const state = {
		runs: 100 + MAX_AUTOMATION_INFLIGHT_RUNS,
		reported: 100,
		recent_firings: [],
	}
	expect(automationFiringLimit(state, now)).toBe("in_flight")
	expect(automationFiringLimit({ ...state, reported: 101 }, now)).toBeNull()
	const times = Array.from({ length: MAX_AUTOMATION_FIRINGS_PER_MINUTE }, () => now)
	const active = { runs: 100, reported: 100, recent_firings: times }
	expect(automationFiringLimit(active, now + 59_999)).toBe("per_minute")
	expect(automationFiringLimit(active, now + 60_000)).toBeNull()
	expect(recordAutomationFiring(active, now + 60_000)).toEqual([now + 60_000])
})

it("preserves capacity when a backwards clock leaves newer timestamps out of order", () => {
	const now = 120_000
	const atCutoff = now - AUTOMATION_FIRING_WINDOW_MS
	const recent = Array.from({ length: MAX_AUTOMATION_FIRINGS_PER_MINUTE }, (_, index) =>
		index % 2 === 0 ? now + 10 : now,
	)
	const mostlyRecent = [now + 10, atCutoff, ...recent.slice(2)]
	const state = { runs: 100, reported: 100 }

	expect(automationFiringLimit({ ...state, recent_firings: recent.slice(1) }, now)).toBeNull()
	expect(automationFiringLimit({ ...state, recent_firings: recent }, now)).toBe("per_minute")
	expect(automationFiringLimit({ ...state, recent_firings: mostlyRecent }, now)).toBeNull()
	expect(automationFiringLimit({ ...state, recent_firings: [atCutoff, ...recent] }, now)).toBe(
		"per_minute",
	)
	expect(
		automationFiringLimit({ ...state, recent_firings: [atCutoff, ...mostlyRecent] }, now),
	).toBeNull()
})
