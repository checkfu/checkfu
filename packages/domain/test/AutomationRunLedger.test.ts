import { expect, it } from "@effect/vitest"
import * as fc from "fast-check"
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
	const action = fc.record({
		operation: fc.constantFrom("fire", "route", "report"),
		run: fc.integer({ min: 1, max: 40 }),
	})
	fc.assert(
		fc.property(fc.array(action, { maxLength: 100 }), (actions) => {
			// Before the ledger tracked individual runs, unfinished runs formed a suffix.
			let state: Parameters<typeof pendingRuns>[0] = { runs: 5, reported: 2, routed: 3 }
			const pending = new Set([3, 4, 5])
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
				expect(pendingRuns(state)).toEqual([...pending])
				expect(state.reported + pending.size).toBe(state.runs)
				for (const claim of pending) {
					expect(canRouteRun(state, claim)).toBe(!routed.has(claim))
				}
			}
		}),
	)
})
