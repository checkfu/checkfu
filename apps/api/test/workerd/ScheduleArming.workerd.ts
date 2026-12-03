import { expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

const fixture = {
	config: "apps/api/test/workerd/ScheduleArmingFixture.stack.ts",
	stack: "ScheduleArmingFixture",
	worker: "ScheduleArmingFixture",
	waitForApply: true,
}

it(
	"rolls back a failed scheduled callback and leaves its name available after restart",
	{ timeout: 480_000, tags: ["acceptance", "workflow-worker-schedule-arming"] },
	async ({ signal }) => {
		const start = (stage?: string) =>
			startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, { fixture, signal })
		let worker = await start()
		try {
			const invalid = await fetch(`${worker.baseUrl}/invalid`, { method: "POST", signal })
			expect(invalid.status).toBe(200)
			expect(await invalid.json()).toEqual({ rejected: true })
			const stage = worker.stage
			await worker.crash()
			worker = await start(stage)
			const missing = await fetch(`${worker.baseUrl}/cancel`, { method: "POST", signal })
			expect(missing.status).toBe(200)
			expect(await missing.json()).toEqual({ outcome: "NotScheduled" })
			const valid = await fetch(`${worker.baseUrl}/arm`, { method: "POST", signal })
			expect(valid.status).toBe(202)
			await expect
				.poll(
					async () => {
						const counts = await fetch(`${worker.baseUrl}/count`, { signal })
						const body: unknown = await counts.json()
						return { status: counts.status, body }
					},
					{ timeout: 30_000 },
				)
				.toEqual({ status: 200, body: { runs: 1 } })
		} finally {
			await worker.stop()
		}
	},
)
