import { expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

it(
	"keeps ambiguous refresh intents and erasure authoritative in native custody storage",
	{ tags: ["acceptance", "oauth-native-recovery"], timeout: 300_000 },
	async ({ task, signal }) => {
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		const unavailable = "http://127.0.0.1:1"
		const start = (stage?: string) =>
			startAlchemyDev(unavailable, unavailable, stage, {
				signal,
				logs,
				fixture: {
					config: "apps/api/test/workerd/OAuthCustodyFixture.stack.ts",
					stack: "OAuthCustodyFixture",
					worker: "OAuthCustodyTestWorker",
				},
			})
		let worker = await start()
		const run = async (path: string) => {
			const response = await fetch(worker.baseUrl + path, {
				method: "POST",
				signal: AbortSignal.timeout(20_000),
			})
			const raw = await response.text()
			expect(raw).not.toMatch(/fixture-(access|refresh)-/)
			expect(response.status, raw).toBe(200)
			const result: unknown = JSON.parse(raw)
			return result
		}
		try {
			expect(await run("/interrupt")).toMatchObject({
				active: true,
				rotated: true,
				authorized: true,
				pending: "refreshing",
				calls: 2,
			})
			const stage = worker.stage
			await worker.crash()
			expect(worker.logs.join("")).not.toMatch(/fixture-(access|refresh)-/)
			worker = await start(stage)
			expect(await run("/recover")).toMatchObject({
				before: "refreshing",
				refused: true,
				recovered: "reauthorize",
				calls: 2,
				clearedLostTokens: true,
				rotatedGrant: true,
				persistedRotation: true,
				deniedElsewhere: true,
			})
			expect(await run("/erase")).toMatchObject({
				authorized: true,
				refused: true,
				erased: "unavailable",
				calls: 3,
				clearedErasedTokens: true,
			})
		} finally {
			await worker.stop()
			expect(worker.logs.join("")).not.toMatch(/fixture-(access|refresh)-/)
		}
	},
)
