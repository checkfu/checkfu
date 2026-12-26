import { describe, expect, it } from "vitest"
import { makeRunnerContact } from "../src/SelfHosted/RunnerContact.ts"

const LIMIT = 45_000

describe("whether an environment's runner still calls", () => {
	const setup = () => {
		let stored: Parameters<Parameters<typeof makeRunnerContact>[0]["put"]>[0] | undefined
		let writes = 0
		const boot = () =>
			makeRunnerContact(
				{
					get: () => stored,
					put: (contact) => {
						stored = contact
						writes += 1
					},
				},
				LIMIT,
			)
		return { boot, writes: () => writes }
	}

	it("is silent only after its limit, and calls again at its next call", () => {
		const contact = setup().boot()
		contact.heard(1000)
		// One lease that waited 25 seconds and one late retry.
		expect(contact.silence(41_000)).toBeNull()
		expect(contact.silence(1000 + LIMIT)).toBeNull()
		expect(contact.silence(1001 + LIMIT)).toEqual({ seenAt: 1000 })
		contact.heard(60_000)
		expect(contact.silence(60_001)).toBeNull()
	})

	it("still knows the last call after the object was gone, and writes it seldom", () => {
		const { boot, writes } = setup()
		const contact = boot()
		for (let at = 0; at <= 60_000; at += 1000) {
			contact.heard(at)
		}
		expect(writes()).toBe(7)
		const later = boot()
		expect(later.silence(60_000 + LIMIT)).toBeNull()
		expect(later.silence(3_600_000)).toEqual({ seenAt: 60_000 })
	})

	it("gives a runner that never called its limit from the first question on", () => {
		const { boot } = setup()
		expect(boot().silence(5000)).toBeNull()
		expect(boot().silence(5000 + LIMIT)).toBeNull()
		expect(boot().silence(5001 + LIMIT)).toEqual({ seenAt: null })
	})
})
