import { expect, it } from "@effect/vitest"
import {
	MAX_AUTOMATION_FIRINGS_PER_MINUTE,
	MAX_AUTOMATION_INFLIGHT_RUNS,
} from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { Automation, AutomationStateSnapshot } from "../src/Automation/Automation.aggregate.ts"
import { AutomationId, sessionIdOfNextRun } from "../src/Automation/Automation.id.ts"
import { AutomationFired } from "../src/Automation/RunAutomation.command.ts"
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

it("replays an inherited overlong snapshot in firing order after a clock rewind", () => {
	const snapshot = Schema.fromJsonString(AutomationStateSnapshot)
	const encode = Schema.encodeSync(snapshot)
	const decode = Schema.decodeSync(snapshot)
	const now = 120_000
	const cutoff = now - AUTOMATION_FIRING_WINDOW_MS
	const future = now + 10
	const live = Array.from({ length: MAX_AUTOMATION_FIRINGS_PER_MINUTE - 1 }, () => now)
	const saved = {
		...Automation.definition.initial,
		status: "active" as const,
		revision: 1,
		runs: 100,
		reported: 100,
		recent_firings: [future, ...live, cutoff],
	}
	const wire = encode(saved)
	const restored = decode(wire)
	expect(encode(restored)).toBe(wire)
	expect(automationFiringLimit(restored, now)).toBe("per_minute")

	const id = AutomationId.make("auto_inherited_history")
	const recordedAt = cutoff - 1
	const replayed = Automation.definition.evolve["automation.fired"](
		restored,
		new AutomationFired({
			run: restored.runs + 1,
			session_id: sessionIdOfNextRun(id, restored.runs),
			trigger: "manual",
			scheduled_at: null,
		}),
		{
			id,
			stream: `Automation/${id}`,
			seq: 102,
			at: DateTime.makeUnsafe(recordedAt),
			commandId: "inherited-firing",
			correlationId: "inherited-firing",
		},
	)
	const recovered = decode(encode(replayed))
	expect(recovered.runs).toBe(restored.runs + 1)
	expect(recovered.recent_firings).toEqual([...live.slice(1), cutoff, recordedAt])
	expect(automationFiringLimit(recovered, now)).toBeNull()
})
