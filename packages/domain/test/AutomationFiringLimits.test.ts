import { expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import {
	Automation,
	AutomationState,
	AutomationStateSnapshot,
} from "../src/Automation/Automation.aggregate.ts"
import {
	MAX_AUTOMATION_FIRINGS_PER_MINUTE,
	MAX_AUTOMATION_INFLIGHT_RUNS,
} from "@checkfu/sdk/Schemas"
import {
	AUTOMATION_FIRING_WINDOW_MS,
	automationFiringLimit,
	recordAutomationFiring,
} from "../src/Automation/AutomationFiringLimits.ts"

const empty = { runs: 100, reported: 100, firing_window_start: 0, firing_window_count: 0 }

it("counts unfinished runs independently from the firing window", () => {
	const now = 120_000
	const state = { ...empty, runs: 100 + MAX_AUTOMATION_INFLIGHT_RUNS }
	expect(automationFiringLimit(state, now)).toBe("in_flight")
	expect(automationFiringLimit({ ...state, reported: 101 }, now)).toBeNull()
})

it("refuses a full window until it ends, then starts a new one", () => {
	const start = 120_000
	const state = Object.assign({}, empty, recordAutomationFiring(empty, start))
	for (let count = 1; count < MAX_AUTOMATION_FIRINGS_PER_MINUTE; count += 1) {
		expect(automationFiringLimit(state, start + count)).toBeNull()
		Object.assign(state, recordAutomationFiring(state, start + count))
	}
	expect(state.firing_window_start).toBe(start)
	expect(state.firing_window_count).toBe(MAX_AUTOMATION_FIRINGS_PER_MINUTE)
	expect(automationFiringLimit(state, start + AUTOMATION_FIRING_WINDOW_MS - 1)).toBe("per_minute")
	expect(automationFiringLimit(state, start + AUTOMATION_FIRING_WINDOW_MS)).toBeNull()
	expect(recordAutomationFiring(state, start + AUTOMATION_FIRING_WINDOW_MS)).toEqual({
		firing_window_start: start + AUTOMATION_FIRING_WINDOW_MS,
		firing_window_count: 1,
	})
})

it("keeps counting in the current window after the clock moves back", () => {
	const start = 120_000
	const full = {
		...empty,
		firing_window_start: start,
		firing_window_count: MAX_AUTOMATION_FIRINGS_PER_MINUTE,
	}
	expect(automationFiringLimit(full, start - 10_000)).toBe("per_minute")
	expect(recordAutomationFiring({ ...full, firing_window_count: 1 }, start - 10_000)).toEqual({
		firing_window_start: start,
		firing_window_count: 2,
	})
})

it("restores the firing limit and backlog from the stored version-one snapshot", () => {
	const firstFiring = 120_000
	const versionOneState = {
		...Struct.omit(
			Schema.encodeSync(AutomationState)({
				...Automation.definition.initial,
				status: "active",
				runs: 100,
				reported: 98,
			}),
			["firing_window_start", "firing_window_count", "reported_out_of_order"],
		),
		pending_runs: [{ first: 99, last: 100 }],
	}
	const legacy = {
		schema_version: 1,
		state: {
			...versionOneState,
			recent_firings: Array.from(
				{ length: MAX_AUTOMATION_FIRINGS_PER_MINUTE },
				(_, index) => firstFiring + index,
			),
		},
	}
	const decode = Schema.decodeUnknownSync(AutomationStateSnapshot)
	const restored = decode(legacy)
	expect(restored).toMatchObject({
		runs: 100,
		reported: 98,
		reported_out_of_order: true,
		firing_window_start: firstFiring,
		firing_window_count: MAX_AUTOMATION_FIRINGS_PER_MINUTE,
	})
	expect(automationFiringLimit(restored, firstFiring + AUTOMATION_FIRING_WINDOW_MS - 1)).toBe(
		"per_minute",
	)
	expect(automationFiringLimit(restored, firstFiring + AUTOMATION_FIRING_WINDOW_MS)).toBeNull()
	expect(restored).not.toHaveProperty("pending_runs")
	expect(decode({ schema_version: 1, state: versionOneState })).toMatchObject({
		firing_window_start: 0,
		firing_window_count: 0,
	})
	const { pending_runs: _pendingRuns, ...inOrder } = versionOneState
	const versionTwo = decode({
		schema_version: 2,
		state: { ...inOrder, firing_window_start: firstFiring, firing_window_count: 3 },
	})
	expect(versionTwo).toMatchObject({
		reported_out_of_order: false,
		firing_window_start: firstFiring,
		firing_window_count: 3,
	})
	const next = Schema.encodeSync(AutomationStateSnapshot)(restored)
	expect(next.schema_version).toBe(3)
	expect(next.state).not.toHaveProperty("recent_firings")
	expect(decode(next)).toEqual(restored)
})
