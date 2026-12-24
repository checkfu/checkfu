import { describe, expect, it } from "vitest"
import {
	MACHINE_USE_REPORT_MS,
	makeMachineUses,
	unreportedStretches,
} from "../src/Workspace/MachineUse.ts"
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
		clock.now = Date.parse(at(3))
		uses.add({ turn: 1, reason: "request", machine: { started_at: at(1), duration_ms: 40 } })
		uses.add({
			turn: 1,
			reason: "request",
			machine: { started_at: at(2), duration_ms: 60, setup_ms: 5 },
		})
		uses.add({ turn: 1, reason: "verify", machine: { started_at: at(3), duration_ms: 7 } })
		uses.add({ turn: 1, reason: "prepare", machine: { started_at: at(4), duration_ms: 0 } })
		expect(reports).toEqual([0, 0, 0])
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
		expect(reports.at(-1)).toBe(MACHINE_USE_REPORT_MS - 20_000)
	})

	it("never records more time than passed when requests ran side by side", async () => {
		const recorded: Array<MachineUse> = []
		const { uses, clock } = setUp(async (use) => void recorded.push(use))
		clock.now = Date.parse(at(8))
		for (const second of [2, 1, 2, 3]) {
			uses.add({
				turn: 1,
				reason: "request",
				machine: { started_at: at(second), duration_ms: 5000 },
			})
		}
		await uses.report()
		expect(recorded.map(({ machine }) => machine)).toEqual([
			{ started_at: at(1), duration_ms: 7000 },
		])
	})

	it("records each stopped call as its own, with its own times", async () => {
		const recorded: Array<MachineUse> = []
		const { uses, clock } = setUp(async (use) => void recorded.push(use))
		clock.now = Date.parse(at(8))
		const calls = [
			{ started_at: at(1), duration_ms: 7000 },
			{ started_at: at(3), duration_ms: 5000 },
		]
		for (const machine of calls) {
			uses.add({ turn: 1, reason: "interrupted_call", machine })
		}
		await uses.report()
		expect(recorded.map(({ machine }) => machine)).toEqual(calls)
	})

	it("tries a use that was not recorded again under the same id, without adding later time to it", async () => {
		const recorded: Array<MachineUse> = []
		let down = true
		const { uses } = setUp(async (use) => {
			recorded.push(use)
			if (down) {
				throw new Error("The session did not answer.")
			}
		})
		uses.add({ turn: 1, reason: "request", machine: { started_at: at(1), duration_ms: 40 } })
		await expect(uses.report()).rejects.toThrow("did not answer")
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

describe("the time background processes ran that is not reported yet", () => {
	const since = (reportedTo: number, work: ReadonlyArray<{ from: number; to: number }> = []) => ({
		reportedTo,
		work,
	})
	it("records the uses beside one the session refuses, and keeps that one", async () => {
		const recorded: Array<string> = []
		let refuses = true
		const { uses } = setUp(async ({ reason }) => {
			if (refuses && reason === "verify") {
				throw new Error("Unknown reason.")
			}
			recorded.push(reason)
		})
		const machine = { started_at: at(1), duration_ms: 40 }
		uses.add({ turn: 1, reason: "verify", machine })
		uses.add({ turn: 1, reason: "background_process", machine })
		await expect(uses.report()).rejects.toThrow("Unknown reason.")
		expect(recorded).toEqual(["background_process"])
		refuses = false
		await uses.report()
		expect(recorded).toEqual(["background_process", "verify"])
	})

	it("starts where the last report ended, joins processes that ran together, and leaves the time between out", () => {
		const ran = [
			{ from: 70, to: 80 },
			{ from: 0, to: 20 },
			{ from: 15, to: 40 },
			{ from: 2, to: 5 },
		]
		expect(unreportedStretches(ran, since(10), 75)).toEqual([
			{ from: 10, to: 40 },
			{ from: 70, to: 75 },
		])
		expect(unreportedStretches([{ from: 0, to: 9 }], since(10), 75)).toEqual([])
	})
	it("leaves out longer work, which reports itself", () => {
		const work = [
			{ from: 0, to: 15 },
			{ from: 20, to: 30 },
			{ from: 25, to: 35 },
			{ from: 90, to: 120 },
		]
		expect(unreportedStretches([{ from: 0, to: 100 }], since(10, work), 100)).toEqual([
			{ from: 15, to: 20 },
			{ from: 35, to: 90 },
		])
	})
})
