import { expect, it } from "vitest"
import { canActivateResourceRegistration } from "../src/Incoming/ResourceChannelRegistration.ts"

it("permits only the same pending attempt strictly before its deadline", () => {
	// Exhaustively explore the three stored phases and missing/revoked state,
	// two distinct attempt identities, and times before, at, and after expiry.
	const states = [
		undefined,
		{ phase: "pending", nonce: "bound", deadline: 100 },
		{ phase: "registered", nonce: "bound", deadline: 100 },
		{ phase: "uncertain", nonce: "bound", deadline: 100 },
	] as const
	const admitted: Array<unknown> = []
	for (const state of states) {
		for (const attempt of ["bound", "foreign"]) {
			for (const now of [99, 100, 101]) {
				if (canActivateResourceRegistration(state, attempt, now)) {
					admitted.push({ state: state?.phase, attempt, now })
				}
			}
		}
	}
	expect(admitted).toEqual([{ state: "pending", attempt: "bound", now: 99 }])
})
