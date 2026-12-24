import { describe, expect, it } from "vitest"
import { MACHINE_USE_REPORT_MS, makeMachineUses } from "../src/Workspace/MachineUse.ts"
import type { MachineUse } from "../src/Workspace/MachineUse.ts"

const setUp = (record: (use: MachineUse) => Promise<void>) => {
	const values = new Map<string, string>()
	const reports: Array<number> = []
	let ids = 0
	const clock = { now: 1_000_000 }
	return {
		clock,
		reports,
		uses: makeMachineUses({
			kv: {
				get: <A>(key: string) => {
					const value = values.get(key)
					return value === undefined ? undefined : (JSON.parse(value) as A)
				},
				put: (key, value) => values.set(key, JSON.stringify(value)),
			},
			now: () => clock.now,
			newId: () => `machine_${++ids}`,
			record,
			reportAfter: (ms) => reports.push(ms),
		}),
	}
}
const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`

describe("machine time outside a tool call", () => {
	it("records uses close together as one, apart by reason, and nothing for no time", async () => {
		const recorded: Array<MachineUse> = []
		const { uses, reports, clock } = setUp(async (use) => void recorded.push(use))
		uses.add({ turn: 1, reason: "request", machine: { started_at: at(1), duration_ms: 40 } })
		uses.add({
			turn: 1,
			reason: "request",
			machine: { started_at: at(2), duration_ms: 60, setup_ms: 5 },
		})
		uses.add({ turn: 1, reason: "verify", machine: { started_at: at(3), duration_ms: 7 } })
		uses.add({ turn: 1, reason: "prepare", machine: { started_at: at(4), duration_ms: 0 } })
		expect(reports).toEqual([0, 0])
		await uses.report()
		expect(recorded).toEqual([
			{
				id: "machine_1",
				turn: 1,
				reason: "request",
				machine: { started_at: at(1), duration_ms: 100, setup_ms: 5 },
			},
			{
				id: "machine_2",
				turn: 1,
				reason: "verify",
				machine: { started_at: at(3), duration_ms: 7 },
			},
		])
		await uses.report()
		expect(recorded).toHaveLength(2)
		clock.now += 20_000
		uses.add({ turn: 1, reason: "request", machine: { started_at: at(5), duration_ms: 40 } })
		expect(reports).toEqual([0, 0, MACHINE_USE_REPORT_MS - 20_000])
	})

	it("tries a use that was not recorded again under the same id, without adding later time to it", async () => {
		const recorded: Array<MachineUse> = []
		let down = true
		const { uses, reports } = setUp(async (use) => {
			recorded.push(use)
			if (down) {
				throw new Error("The session did not answer.")
			}
		})
		uses.add({ turn: 1, reason: "request", machine: { started_at: at(1), duration_ms: 40 } })
		await expect(uses.report()).rejects.toThrow("did not answer")
		expect(reports).toHaveLength(2)
		uses.add({ turn: 1, reason: "request", machine: { started_at: at(2), duration_ms: 60 } })
		down = false
		await uses.report()
		expect(recorded.map(({ id, machine }) => [id, machine.duration_ms])).toEqual([
			["machine_1", 40],
			["machine_1", 40],
			["machine_2", 60],
		])
	})
})
