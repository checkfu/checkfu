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
	pendingRuns,
	settlePendingRun,
} from "../src/Automation/AutomationRunLedger.ts"

it("refuses a report when the run count is already fully settled", () => {
	const state = { runs: 1, reported: 1, pending_runs: [1] }
	expect(pendingRun(state, 1)).toBe(false)
	expect(canRouteRun(state, 1)).toBe(false)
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
		fc.property(fc.constantFrom(5, 75), fc.array(action, { maxLength: 100 }), (runs, actions) => {
			// Before the ledger tracked individual runs, unfinished runs formed a suffix.
			let state: AutomationState = restore(
				save({
					...Automation.definition.initial,
					status: "active",
					revision: 1,
					runs,
					reported: 2,
					routed: 3,
				}),
			)
			const pending = new Set(Array.from({ length: runs - 2 }, (_, index) => index + 3))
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
				expect(pendingRuns(state)).toEqual([...pending])
				expect(state.reported + pending.size).toBe(state.runs)
				for (const claim of pending) {
					expect(canRouteRun(state, claim)).toBe(!routed.has(claim))
				}
			}
		}),
		{
			examples: [
				[5, [{ operation: "report", run: 4 }]],
				[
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
