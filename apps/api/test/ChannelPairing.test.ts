import { expect, it } from "vitest"
import { mayTryPairing, shouldTellPaused, triesAt } from "../src/Incoming/ChannelPairing.ts"

const HOUR = 60 * 60 * 1000

it("pauses a channel's codes after a thousand wrong ones, until the hour that began with the first is over", () => {
	const triedBy = (count: number) => ({
		start: 0,
		senders: Array.from({ length: count }, (_, index) => `sender-${index}`),
		told: ["told"],
	})
	expect(mayTryPairing(triedBy(999), "other")).toBe(true)
	expect(mayTryPairing(triedBy(1000), "other")).toBe(false)
	expect(shouldTellPaused(triedBy(1000), "other")).toBe(true)
	expect(shouldTellPaused(triedBy(1000), "told")).toBe(false)
	expect(mayTryPairing(triesAt(triedBy(1000), HOUR - 1), "other")).toBe(false)
	expect(mayTryPairing(triesAt(triedBy(1000), HOUR), "other")).toBe(true)
})
