import { describe, expect, it } from "vitest"
import { outboxCrashFixture, parseResponseJson, startAlchemyDev } from "./WorkerdStack.ts"

const UNUSED_UPSTREAM = "http://127.0.0.1:1"
const CRASH_TEST_TIMEOUT = 180_000

const startOutboxWorker = (stage?: string) =>
	startAlchemyDev(UNUSED_UPSTREAM, UNUSED_UPSTREAM, stage, {
		fixture: outboxCrashFixture,
	})

describe("Durable Object SQLite outbox crash recovery under workerd", () => {
	it(
		"delivers SessionDO tenant_outbox exactly once after SIGKILL between local commit and alarm delivery",
		{ timeout: CRASH_TEST_TIMEOUT },
		async () => {
			let worker = await startOutboxWorker()
			try {
				const commitRes = await fetch(`${worker.baseUrl}/session/commit`, { method: "POST" })
				const commitRaw = await commitRes.text()
				expect(commitRes.status, commitRaw).toBe(200)
				const committed = parseResponseJson<{
					readonly pendingOutbox: number
					readonly ledgerCountBefore: number
				}>("POST", "/session/commit", commitRes.status, commitRaw)

				// Both status_sync and usage_settlement rows are durably queued locally; neither has been delivered yet.
				expect(committed.pendingOutbox).toBe(2)
				expect(committed.ledgerCountBefore).toBe(0)

				// Hard SIGKILL between local SQLite commit and alarm-driven outbox delivery.
				const { stage } = worker
				await worker.crash()
				worker = await startOutboxWorker(stage)

				const readStatus = async () => {
					const res = await fetch(`${worker.baseUrl}/session/status`)
					const raw = await res.text()
					expect(res.status, raw).toBe(200)
					return parseResponseJson<{
						readonly pendingOutbox: number
						readonly ledgerRows: ReadonlyArray<{
							readonly id: string
							readonly input_tokens: number
							readonly output_tokens: number
							readonly cost_micro_usd: number
						}>
						readonly runningSessionIds: ReadonlyArray<string>
					}>("GET", "/session/status", res.status, raw)
				}

				await expect
					.poll(async () => (await readStatus()).pendingOutbox, { timeout: 20_000 })
					.toBe(0)

				const delivered = await readStatus()
				expect(delivered.ledgerRows).toHaveLength(1)
				expect(delivered.ledgerRows[0]).toMatchObject({
					id: "req_outbox_crash_1",
					input_tokens: 120,
					output_tokens: 45,
					cost_micro_usd: 320,
				})
				expect(delivered.runningSessionIds).toContain("sess_outbox_crash_1")

				// Re-triggering flush after delivery stays strictly idempotent (still 1 ledger row).
				const replayRes = await fetch(`${worker.baseUrl}/session/flush`, { method: "POST" })
				expect(replayRes.status).toBe(200)
				const afterReplay = await readStatus()
				expect(afterReplay.ledgerRows).toHaveLength(1)
			} finally {
				await worker.stop()
			}
		},
	)

	it(
		"delivers RepoLineageDO r2_outbox exactly once after SIGKILL between SQLite commit and R2 upload",
		{ timeout: CRASH_TEST_TIMEOUT },
		async () => {
			let worker = await startOutboxWorker()
			try {
				const commitRes = await fetch(`${worker.baseUrl}/repo/commit`, { method: "POST" })
				const commitRaw = await commitRes.text()
				expect(commitRes.status, commitRaw).toBe(200)
				const committed = parseResponseJson<{
					readonly sha256: string
					readonly r2Key: string
					readonly r2ExistedBefore: boolean
				}>("POST", "/repo/commit", commitRes.status, commitRaw)

				expect(committed.r2ExistedBefore).toBe(false)

				// Hard SIGKILL between SQLite blob/outbox commit and alarm-driven R2 upload.
				const { stage } = worker
				await worker.crash()
				worker = await startOutboxWorker(stage)

				const readRepoStatus = async () => {
					const res = await fetch(
						`${worker.baseUrl}/repo/status?key=${encodeURIComponent(committed.r2Key)}&sha=${encodeURIComponent(committed.sha256)}`,
					)
					const raw = await res.text()
					expect(res.status, raw).toBe(200)
					return parseResponseJson<{
						readonly r2Exists: boolean
						readonly r2Text: string | null
						readonly missingFromIndex: ReadonlyArray<string>
					}>("GET", "/repo/status", res.status, raw)
				}

				await expect
					.poll(async () => (await readRepoStatus()).r2Exists, { timeout: 20_000 })
					.toBe(true)

				const uploaded = await readRepoStatus()
				expect(uploaded.r2Text).toBe("outbox-crash-recovery-payload-exact-once")
			} finally {
				await worker.stop()
			}
		},
	)
})
