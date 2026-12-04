import { expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

const fixture = {
	config: "apps/api/test/workerd/ScheduleArmingFixture.stack.ts",
	stack: "ScheduleArmingFixture",
	worker: "ScheduleArmingFixture",
	waitForApply: true,
}

const start = (signal: AbortSignal, stage?: string) =>
	startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, { fixture, signal })

const rejectAlarm = async (baseUrl: string, signal: AbortSignal) => {
	const response = await fetch(`${baseUrl}/invalid`, { method: "POST", signal })
	expect(response.status).toBe(200)
	expect(await response.json()).toEqual({ rejected: true })
}

const expectOneFiring = async (baseUrl: string, signal: AbortSignal) => {
	await expect
		.poll(
			async () => {
				const response = await fetch(`${baseUrl}/count`, { signal })
				const body: unknown = await response.json()
				return { status: response.status, body }
			},
			{ timeout: 35_000 },
		)
		.toEqual({ status: 200, body: { runs: 1 } })
	const cancelled = await fetch(`${baseUrl}/cancel`, { method: "POST", signal })
	expect(cancelled.status).toBe(200)
	expect(await cancelled.json()).toEqual({ outcome: "AlreadyExecuted" })
}

it(
	"rolls back a failed scheduled callback and leaves its name available after restart",
	{ timeout: 480_000, tags: ["acceptance", "automation-schedule-failed-arming"] },
	async ({ signal }) => {
		let worker = await start(signal)
		try {
			await rejectAlarm(worker.baseUrl, signal)
			const stage = worker.stage
			await worker.crash()
			worker = await start(signal, stage)
			const missing = await fetch(`${worker.baseUrl}/cancel`, { method: "POST", signal })
			expect(missing.status).toBe(200)
			expect(await missing.json()).toEqual({ outcome: "NotScheduled" })
			const valid = await fetch(`${worker.baseUrl}/arm`, { method: "POST", signal })
			expect(valid.status).toBe(202)
			await valid.json()
			await expectOneFiring(worker.baseUrl, signal)
		} finally {
			await worker.stop()
		}
	},
)

it(
	"preserves the earlier alarm across a failed replacement and Worker restart",
	{ timeout: 480_000, tags: ["acceptance", "automation-schedule-failed-replacement"] },
	async ({ signal }) => {
		let worker = await start(signal)
		try {
			const original = await fetch(`${worker.baseUrl}/arm-deferred`, { method: "POST", signal })
			expect(original.status).toBe(202)
			const { at } = (await original.json()) as { readonly at: number }
			await rejectAlarm(worker.baseUrl, signal)
			const stage = worker.stage
			await worker.crash()
			expect(Date.now()).toBeLessThan(at)
			worker = await start(signal, stage)
			await expectOneFiring(worker.baseUrl, signal)
		} finally {
			await worker.stop()
		}
	},
)
