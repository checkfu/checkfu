import { expect, it } from "@effect/vitest"
import {
	MAX_AUTOMATION_FIRINGS_PER_MINUTE,
	MAX_AUTOMATION_INFLIGHT_RUNS,
} from "@checkfu/sdk/Schemas"
import {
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
