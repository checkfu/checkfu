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
