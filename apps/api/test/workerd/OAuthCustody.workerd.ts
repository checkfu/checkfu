import { expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

it("keeps ambiguous refresh intents and erasure authoritative in native custody storage", async () => {
	const unavailable = "http://127.0.0.1:1"
	const start = (stage?: string) =>
		startAlchemyDev(unavailable, unavailable, stage, {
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
			rotated: ["ready", "ready"],
			authorized: true,
			outcome: "reply_lost",
			pending: { status: "refreshing", generation: 1 },
			calls: 2,
		})
		const stage = worker.stage
		await worker.halt()
		expect(worker.logs.join("")).not.toMatch(/fixture-(access|refresh)-/)
		worker = await start(stage)
		expect(await run("/recover")).toMatchObject({
			outcome: "reauthorize",
			recovered: { status: "reauthorize", generation: 2 },
			calls: 2,
			noLostGrant: true,
			clearedLostTokens: true,
			rotatedGrant: true,
			persistedRotation: true,
			deniedElsewhere: true,
		})
		expect(await run("/erase")).toMatchObject({
			authorized: true,
			outcome: "erased",
			retry: "erased",
			erased: { status: "erased", generation: 2 },
			calls: 3,
			noGrant: true,
			clearedErasedTokens: true,
		})
	} finally {
		await worker.stop()
		expect(worker.logs.join("")).not.toMatch(/fixture-(access|refresh)-/)
	}
}, 300_000)
