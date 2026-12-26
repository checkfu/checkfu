import type * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { turnTimingLog } from "../src/Harness/TurnTiming.ts"

const memoryKv = () => {
	const values = new Map<string, Schema.Json>()
	return {
		get: (key: string) => values.get(key),
		put: (key: string, value: Schema.Json) => void values.set(key, value),
	}
}

describe("turn timing", () => {
	it("reports a turn's first token and first tool once, kept across a restart of the object", () => {
		const kv = memoryKv()
		let now = 1000
		const log = turnTimingLog(kv, () => now)
		log.start("op_1")
		now = 1400
		log.token()
		now = 1500
		log.token()
		now = 2250
		log.tool()
		log.start("op_1")
		const restarted = turnTimingLog(kv, () => now)
		expect(restarted.report("op_1")).toEqual({ first_token_ms: 400, first_tool_ms: 1250 })
		expect(restarted.report("op_1")).toBeUndefined()
		expect(turnTimingLog(kv, () => now).report("op_1")).toBeUndefined()
	})

	it("reports only the first token of a turn without a tool call, a tool that comes after a pause later, and a new turn from its own start", () => {
		const kv = memoryKv()
		let now = 0
		const log = turnTimingLog(kv, () => now)
		log.start("op_1")
		now = 300
		log.token()
		expect(log.report("op_1")).toEqual({ first_token_ms: 300 })
		now = 900
		log.tool()
		expect(log.report("op_1")).toEqual({ first_tool_ms: 900 })
		log.start("op_2")
		expect(log.report("op_2")).toBeUndefined()
		expect(log.report("op_1")).toBeUndefined()
		now = 1000
		log.token()
		expect(log.report("op_2")).toEqual({ first_token_ms: 100 })
	})
})

it("keeps progress through restart and starts a fresh idle window only on resume", () => {
	const kv = memoryKv()
	let now = 0
	let log = turnTimingLog(kv, () => now)
	log.start("op")
	for (let minute = 1; minute <= 45; minute++) {
		now = minute * 60_000
		if (minute === 25) {
			log = turnTimingLog(kv, () => now)
			log.start("op")
		}
		expect(log.remaining("op", 1, 600_000)).toBe(540_000)
		log.token()
	}
	now += 600_000
	log = turnTimingLog(kv, () => now)
	log.resume("op", 1)
	expect(log.remaining("op", 1, 600_000)).toBe(0)
	log.resume("op", 2)
	expect(log.remaining("op", 1, 600_000)).toBeUndefined()
	expect(log.remaining("op", 2, 600_000)).toBe(600_000)
	log.resume("op", 1)
	expect(log.remaining("op", 2, 600_000)).toBe(600_000)
})

it("leaves the first silent request its retry without renewing a stale turn", () => {
	const kv = memoryKv()
	let now = 0
	const log = turnTimingLog(kv, () => now)
	log.start("a")
	log.awaitRequest(660_000)
	now = 600_000
	expect(log.remaining("a", 1, 600_000)).toBe(60_000)
	expect(turnTimingLog(kv, () => now).remaining("a", 1, 600_000)).toBe(0)
	log.awaitRequest(660_000)
	log.token()
	expect(log.remaining("a", 1, 600_000)).toBe(600_000)
	log.start("b")
	log.expire("a", 1)
	expect(log.remaining("a", 1, 600_000)).toBeUndefined()
	expect(log.expired("b")).toBe(false)
})

it("coalesces a burst of deltas without consulting durable storage on each token", () => {
	const kv = memoryKv()
	let reads = 0
	let writes = 0
	let now = 0
	const log = turnTimingLog(
		{
			get: (key) => {
				reads++
				return kv.get(key)
			},
			put: (key, value) => {
				writes++
				kv.put(key, value)
			},
		},
		() => now,
	)
	log.start("op")
	for (now = 1; now <= 2000; now++) {
		log.token()
	}
	expect(reads).toBe(1)
	expect(writes).toBe(3)
	expect(turnTimingLog(kv, () => 602_000).remaining("op", 1, 600_000)).toBe(0)
})
