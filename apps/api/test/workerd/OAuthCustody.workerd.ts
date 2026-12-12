import { expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

it(
	"keeps ambiguous refresh intents and erasure authoritative in native custody storage",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ task, signal }) => {
		const logs: Array<string> = []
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
			expect(await run("/default-put")).toEqual({ sealed: true, leaked: false })
			const stage = worker.stage
			await worker.crash()
			expect(worker.logs.join("")).not.toMatch(/fixture-(access|refresh)-/)
			worker = await start(stage)
			expect(await run("/default-read")).toEqual({ token: "default-custody-token-7f3a" })
			expect(await run("/recover")).toMatchObject({
				before: "refreshing",
				refused: true,
				recovered: "reauthorize",
				calls: 3,
				clearedLostTokens: true,
				rotatedGrant: true,
				persistedRotation: true,
				deniedElsewhere: true,
			})
			expect(await run("/erase")).toMatchObject({
				authorized: true,
				refused: true,
				erased: "unavailable",
				calls: 4,
				clearedErasedTokens: true,
			})
			expect(await run("/hardening")).toEqual({
				canSealDecryptOnly: false,
				canSealLazyUnconfigured: false,
				canSealLazyActive: true,
				decryptOnlyRewrap: {
					vault: { updated: 0, skipped: 0, locked: 0 },
					provider: { updated: 0, skipped: 0, locked: 0 },
				},
				unconfiguredRewrap: {
					vault: { updated: 0, skipped: 0, locked: 0 },
					provider: { updated: 0, skipped: 0, locked: 0 },
				},
				unconfiguredReadMatched: true,
				unconfiguredListedProvider: true,
				activeRewrap: {
					vault: { updated: 1, skipped: 0, locked: 0 },
					provider: { updated: 1, skipped: 0, locked: 0 },
				},
				vaultSealed: true,
				providerSealed: true,
				protoStatuses: [403, 409, 403, 409, 403, 409],
				upstreamCallsAfterProto: 0,
				allowedStatus: 200,
				emptyDeleteStatus: 200,
				redirects: ["manual", "manual"],
				declaredTooLargeStatus: 413,
				streamedTooLargeStatus: 413,
				oversizedForwarded: 0,
				flushedBeforeClose: true,
				sseBytesOver2MiB: true,
				sseLeakedSecret: false,
				redactionCount: 2,
				boundedJudgmentReason: "too_large",
				judgmentCanceled: true,
				judgmentChunksBounded: true,
			})
		} finally {
			await worker.stop()
			expect(worker.logs.join("")).not.toMatch(/fixture-(access|refresh)-/)
		}
	},
)
