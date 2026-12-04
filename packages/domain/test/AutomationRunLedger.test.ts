import { expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import * as fc from "fast-check"
import { Automation, AutomationStateSnapshot } from "../src/Automation/Automation.aggregate.ts"
import type { AutomationState } from "../src/Automation/Automation.aggregate.ts"
import {
	admitPendingRun,
	canRouteRun,
	claimRunRoute,
	pendingRun,
	pendingRunNumbers,
	settlePendingRun,
} from "../src/Automation/AutomationRunLedger.ts"

it("refuses a report when the run count is already fully settled", () => {
	const state = { runs: 1, reported: 1, pending_runs: [1] }
	expect(pendingRun(state, 1)).toBe(false)
	expect(canRouteRun(state, 1)).toBe(false)
})

it("keeps a large inherited backlog compact when a run settles out of order", () => {
	const snapshot = Schema.fromJsonString(AutomationStateSnapshot)
	const encode = Schema.encodeSync(snapshot)
	const decode = Schema.decodeSync(snapshot)
	const state = { ...Automation.definition.initial, runs: 1_000_000, reported: 9 }
	const saved = encode(settlePendingRun(state, 500_000))
	expect(saved.length).toBeLessThan(500)
	const restored = decode(saved)
	expect(restored).toMatchObject({ runs: 1_000_000, reported: 10 })
	expect(pendingRun(restored, 9)).toBe(false)
	expect(pendingRun(restored, 10)).toBe(true)
	expect(pendingRun(restored, 499_999)).toBe(true)
	expect(pendingRun(restored, 500_000)).toBe(false)
	expect(pendingRun(restored, 500_001)).toBe(true)
	expect(pendingRun(restored, 1_000_000)).toBe(true)
	expect(pendingRunNumbers(restored, 499_999, "asc").next().value).toBe(500_001)
	expect(pendingRunNumbers(restored, 500_001, "desc").next().value).toBe(499_999)
})

it("keeps the persisted backlog compact through a burst after an out-of-order report", () => {
	const snapshot = Schema.fromJsonString(AutomationStateSnapshot)
	const save = Schema.encodeSync(snapshot)
	const restore = Schema.decodeSync(snapshot)
	let state = settlePendingRun({ ...Automation.definition.initial, runs: 10 }, 5)
	const last = 10_010
	for (let run = 11; run <= last; run += 1) {
		state = admitPendingRun(state, run)
	}
	const saved = save(state)
	expect(saved.length).toBeLessThan(500)
	const restored = restore(saved)
	expect(restored.reported).toBe(1)
	expect(restored.runs).toBe(last)
	expect(pendingRun(restored, 4)).toBe(true)
	expect(pendingRun(restored, 5)).toBe(false)
	expect(pendingRunNumbers(restored, 4, "asc").next().value).toBe(6)
	expect(pendingRunNumbers(restored, 6, "desc").next().value).toBe(4)
	expect(pendingRunNumbers(restored, last - 1, "asc").next().value).toBe(last)
	expect(canRouteRun(restored, last)).toBe(true)
})

it("keeps a new run reachable when the stored tail has inverted endpoints", () => {
	const snapshot = Schema.fromJsonString(AutomationStateSnapshot)
	const save = Schema.encodeSync(snapshot)
	const restore = Schema.decodeSync(snapshot)
	const original = restore(
		save({
			...Automation.definition.initial,
			runs: 4,
			reported: 3,
			pending_runs: [{ first: 9, last: 4 }],
		}),
	)
	const updated = restore(save(admitPendingRun(original, 5)))
	expect(pendingRun(updated, 5)).toBe(true)
	expect(canRouteRun(updated, 5)).toBe(true)
	expect([...pendingRunNumbers(updated, undefined, "asc")]).toEqual([5])
})

it("preserves the exact outstanding runs across out-of-order reports and snapshots", () => {
	const snapshot = Schema.fromJsonString(AutomationStateSnapshot)
	const save = Schema.encodeSync(snapshot)
	const restore = Schema.decodeSync(snapshot)
	const action = fc.record({
		operation: fc.constantFrom("fire", "route", "report"),
		run: fc.integer({ min: 1, max: 100 }),
	})
	fc.assert(
		fc.property(
			fc.boolean(),
			fc.constantFrom(5, 75),
			fc.array(action, { maxLength: 100 }),
			(explicit, runs, actions) => {
				const pending = new Set(Array.from({ length: runs - 2 }, (_, index) => index + 3))
				let state: AutomationState = restore(
					save({
						...Automation.definition.initial,
						status: "active",
						revision: 1,
						runs,
						reported: 2,
						routed: 3,
						...(explicit ? { pending_runs: [...pending] } : {}),
					}),
				)
				const routed = new Set([3])
				for (const { operation, run } of actions) {
					if (operation === "fire") {
						pending.add(state.runs + 1)
						state = admitPendingRun(state, state.runs + 1)
					} else if (operation === "route") {
						expect(canRouteRun(state, run)).toBe(pending.has(run) && !routed.has(run))
						if (canRouteRun(state, run)) {
							routed.add(run)
							state = claimRunRoute(state, run)
						}
					} else {
						expect(pendingRun(state, run)).toBe(pending.has(run))
						if (pendingRun(state, run)) {
							pending.delete(run)
							routed.delete(run)
							state = settlePendingRun(state, run)
						}
					}
					state = restore(save(state))
					expect([...pendingRunNumbers(state, undefined, "asc")]).toEqual([...pending])
					expect([...pendingRunNumbers(state, run, "asc")]).toEqual(
						[...pending].filter((value) => value > run),
					)
					expect([...pendingRunNumbers(state, run, "desc")]).toEqual(
						[...pending].filter((value) => value < run).reverse(),
					)
					expect(state.reported + pending.size).toBe(state.runs)
					for (const claim of pending) {
						expect(canRouteRun(state, claim)).toBe(!routed.has(claim))
					}
				}
			},
		),
		{
			examples: [
				[false, 5, [{ operation: "report", run: 4 }]],
				[
					true,
					75,
					[
						{ operation: "report", run: 75 },
						{ operation: "route", run: 74 },
						{ operation: "report", run: 74 },
					],
				],
			],
		},
	)
})
