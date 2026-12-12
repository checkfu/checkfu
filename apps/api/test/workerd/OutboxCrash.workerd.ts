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

	it(
		"isolates forked R2 spillover across source deletion, enforces fork idempotency, and avoids same-tick step key collisions on real SessionDO + R2",
		{ timeout: CRASH_TEST_TIMEOUT },
		async () => {
			const worker = await startOutboxWorker()
			try {
				const setupRes = await fetch(`${worker.baseUrl}/fork/setup`, { method: "POST" })
				const setupRaw = await setupRes.text()
				expect(setupRes.status, setupRaw).toBe(200)
				const setup = parseResponseJson<{
					readonly sourceSpilloverKey: string
					readonly commitId: string
					readonly step1Key: string
					readonly step2Key: string
					readonly step1Exists: boolean
					readonly step2Exists: boolean
				}>("POST", "/fork/setup", setupRes.status, setupRaw)

				// Two spilled steps recorded back-to-back under workerd's frozen clock have distinct R2 keys.
				expect(setup.step1Key).not.toBe(setup.step2Key)
				expect(setup.step1Exists).toBe(true)
				expect(setup.step2Exists).toBe(true)

				const runFork = async (body: {
					readonly idempotencyKey: string
					readonly fingerprint: string
					readonly title: string
				}) => {
					const res = await fetch(`${worker.baseUrl}/fork/run`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
					})
					const raw = await res.text()
					expect(res.status, raw).toBe(200)
					return parseResponseJson<{
						readonly status: string
						readonly turn?: number
						readonly title?: string | null
						readonly headCommitId?: string | null
						readonly forkSpilloverKey?: string | null
						readonly stubSpilloverKey?: string | null
					}>("POST", "/fork/run", res.status, raw)
				}

				const readR2 = async (key: string) => {
					const res = await fetch(`${worker.baseUrl}/fork/r2?key=${encodeURIComponent(key)}`)
					const raw = await res.text()
					expect(res.status, raw).toBe(200)
					return parseResponseJson<{
						readonly exists: boolean
						readonly bytesLength: number
						readonly toolUseId: string | null
					}>("GET", "/fork/r2", res.status, raw)
				}

				// 1. Fork with Idempotency-Key -> returns accurate post-import turn + headCommitId and clones spillover under fork prefix.
				const forked = await runFork({
					idempotencyKey: "wk_fork_k1",
					fingerprint: "fp_initial",
					title: "Workerd Fork",
				})
				expect(forked.status).toBe("ok")
				expect(forked.turn).toBe(1)
				expect(forked.headCommitId).toBe(setup.commitId)
				expect(forked.forkSpilloverKey).toBe(
					"session-spillover/ws_outbox_crash/sess_workerd_fork_dst/evt_workerd_big.json",
				)
				expect(forked.stubSpilloverKey).toBe(forked.forkSpilloverKey)

				// 2. Delete source session -> source R2 spillover is purged, fork R2 spillover remains intact & readable!
				const delRes = await fetch(`${worker.baseUrl}/fork/delete-source`, { method: "POST" })
				expect(delRes.status).toBe(200)
				expect((await readR2(setup.sourceSpilloverKey)).exists).toBe(false)
				const forkSpilloverKey = forked.forkSpilloverKey ?? ""
				const surviving = await readR2(forkSpilloverKey)
				expect(surviving.exists).toBe(true)
				expect(surviving.bytesLength).toBeGreaterThan(128 * 1024)
				expect(surviving.toolUseId).toBe("tu_workerd")

				// 3. Advance fork to turn 2 with new headCommitId & title, then retry fork with same key.
				const advRes = await fetch(`${worker.baseUrl}/fork/advance`, { method: "POST" })
				expect(advRes.status).toBe(200)

				// Same fingerprint -> returns progressed fork WITHOUT clobbering turn/title/headCommitId.
				const retried = await runFork({
					idempotencyKey: "wk_fork_k1",
					fingerprint: "fp_initial",
					title: "Workerd Fork",
				})
				expect(retried).toMatchObject({
					status: "ok",
					turn: 2,
					title: "Progressed Fork",
					headCommitId: "commit_workerd_t2",
				})

				// Different fingerprint -> returns conflict WITHOUT mutating fork.
				const conflict = await runFork({
					idempotencyKey: "wk_fork_k1",
					fingerprint: "fp_different_title",
					title: "Clobber Attempt",
				})
				expect(conflict).toEqual({ status: "conflict" })
			} finally {
				await worker.stop()
			}
		},
	)
	it.each(Array.from({ length: 8 }, (_, n) => n))(
		"DIAG repro %i delivers RepoLineageDO r2_outbox exactly once after SIGKILL",
		{ timeout: CRASH_TEST_TIMEOUT },
		async (_n) => {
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
				const firstLogs = worker.logs
				process.stderr.write(`\n--- DIAG first worker logs ---\n${firstLogs.filter((l) => l.includes("DIAG") || l.includes("rror")).join("")}\n`)
				const crashAt = Date.now()
				await worker.crash()
				process.stderr.write(`DIAG crash took ${Date.now() - crashAt}ms\n`)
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

				const pollStart = Date.now()
				await expect
					.poll(async () => (await readRepoStatus()).r2Exists, { timeout: 80_000, interval: 1000 })
					.toBe(true)
				process.stderr.write(`DIAG delivered after ${Date.now() - pollStart}ms of polling\n`)

				const uploaded = await readRepoStatus()
				expect(uploaded.r2Text).toBe("outbox-crash-recovery-payload-exact-once")
			} finally {
				process.stderr.write(`\n--- DIAG restarted worker logs ---\n${worker.logs.filter((l) => l.includes("DIAG") || l.includes("rror")).join("")}\n`)
				await worker.stop()
			}
		},
	)
})
