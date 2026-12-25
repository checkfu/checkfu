import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import type { Deliveries, TurnRun, WaitingTurnsStep } from "./OutboxCrashFixture.ts"
import { outboxCrashFixture, parseResponseJson, startAlchemyDev } from "./WorkerdStack.ts"

const UNUSED_UPSTREAM = "http://127.0.0.1:1"
const CRASH_TEST_TIMEOUT = 180_000
const pauseMs = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms)
	})

const startOutboxWorker = (stage?: string) =>
	startAlchemyDev(UNUSED_UPSTREAM, UNUSED_UPSTREAM, stage, {
		fixture: outboxCrashFixture,
	})

const readJson = async <A = unknown>(
	worker: { readonly baseUrl: string },
	path: string,
): Promise<A> => {
	const response = await fetch(`${worker.baseUrl}${path}`)
	const raw = await response.text()
	expect(response.status, raw).toBe(200)
	return parseResponseJson<A>("GET", path, response.status, raw)
}

const later = Array.from({ length: 21 }, (_, n) => `b${n}`)

/** Sessions killed after a turn is claimed and before it runs, and the runs that must follow. */
const waitingTurns = {
	"many messages of another sender wait": {
		steps: [
			{ send: "a", actor: "alice" },
			...later.map((send) => ({ send, actor: "bob" })),
			{ send: "c", actor: "carol" },
		],
		runs: [
			{ turn: 1, actor: "alice", input: ["a"] },
			{ turn: 2, actor: "bob", input: later },
			{ turn: 3, actor: "carol", input: ["c"] },
		],
	},
	"an earlier release queued a message behind a later turn": {
		steps: [
			{ send: "one", actor: "alice" },
			{ send: "a", actor: "alice" },
			{ send: "b", actor: "bob" },
			{ sendOnOldRelease: "c", actor: "carol" },
		],
		runs: [
			{ turn: 1, actor: "alice", input: ["one"] },
			{ turn: 2, actor: "alice", input: ["a", "c"] },
			{ turn: 3, actor: "bob", input: ["b"] },
		],
	},
	"an earlier release queued a message for a turn that was taken back": {
		steps: [
			{ send: "one", actor: "alice" },
			{ send: "a", actor: "alice" },
			{ send: "b", actor: "bob" },
			{ takeBack: "a" },
			{ sendOnOldRelease: "c", actor: "carol" },
			{ send: "d", actor: "dave" },
		],
		runs: [
			{ turn: 1, actor: "alice", input: ["one"] },
			{ turn: 2, actor: "carol", input: ["c"] },
			{ turn: 3, actor: "bob", input: ["b"] },
			{ turn: 4, actor: "dave", input: ["d"] },
		],
	},
	"the turn was claimed from the queue": {
		steps: [
			{ send: "one", actor: "alice" },
			{ send: "a", actor: "bob" },
			{ send: "b", actor: "carol" },
			{ claimNext: true },
		],
		runs: [
			{ turn: 2, actor: "bob", input: ["a"] },
			{ turn: 3, actor: "carol", input: ["b"] },
		],
	},
} satisfies Record<
	string,
	{ readonly steps: ReadonlyArray<WaitingTurnsStep>; readonly runs: ReadonlyArray<TurnRun> }
>

describe("Durable Object SQLite outbox crash recovery under workerd", () => {
	it(
		"purges File and Artifact bytes after SIGKILL with no second delete",
		{ timeout: CRASH_TEST_TIMEOUT },
		async () => {
			let worker = await startOutboxWorker()
			try {
				const read = async (operation: string) => {
					const method = operation === "commit" ? "POST" : "GET"
					const response = await fetch(`${worker.baseUrl}/bytes/${operation}`, { method })
					const raw = await response.text()
					expect(response.status, raw).toBe(200)
					return parseResponseJson<unknown>(method, `/bytes/${operation}`, response.status, raw)
				}
				expect(await read("commit")).toEqual([true, true, true])
				const { stage } = worker
				await worker.crash()
				worker = await startOutboxWorker(stage)
				expect(await read("wake")).toEqual(["deleted", "deleted"])
				await expect.poll(() => read("objects"), { timeout: 20_000 }).toEqual([false, false, false])
				// R2 completes an upload in parts once; the calls after that find what the first one made
				const joined = { sha256: createHash("sha256").update("joined").digest("hex"), size: 6 }
				expect(await readJson(worker, "/parts/join")).toEqual([joined, joined, joined])
			} finally {
				await worker.stop()
			}
		},
	)

	it(
		"recovers SessionDO from a missing early alarm and delivers once after SIGKILL before dispatch",
		{ timeout: CRASH_TEST_TIMEOUT },
		async () => {
			let worker = await startOutboxWorker()
			try {
				const early = await fetch(`${worker.baseUrl}/early/reconstruct`, { method: "POST" })
				const report = parseResponseJson<{ original: number | null; restored: number | null }>(
					"POST",
					"/early/reconstruct",
					early.status,
					await early.text(),
				)
				expect(report.original).toBeTypeOf("number")
				expect(report.restored).toBe(report.original)
				await expect
					.poll(
						async () => {
							const response = await fetch(`${worker.baseUrl}/early/status`)
							return parseResponseJson<Array<string>>(
								"GET",
								"/early/status",
								response.status,
								await response.text(),
							)
						},
						{
							timeout: 20_000,
						},
					)
					.toEqual(["sess_early"])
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

				const wake = await fetch(`${worker.baseUrl}/session/wake`, { method: "POST" })
				expect(wake.status).toBe(200)
				const readStatus = async () => {
					const res = await fetch(`${worker.baseUrl}/session/status`)
					const raw = await res.text()
					expect(res.status, raw).toBe(200)
					return parseResponseJson<{
						readonly actors: ReadonlyArray<{
							readonly key: string
							readonly requests: number
							readonly cost_micro_usd: number
						}>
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
					.poll(
						async () => {
							const status = await readStatus()
							return (
								status.ledgerRows.length === 1 &&
								status.runningSessionIds.includes("sess_outbox_crash_1")
							)
						},
						{ timeout: 20_000 },
					)
					.toBe(true)

				const delivered = await readStatus()
				expect(delivered.ledgerRows).toHaveLength(1)
				expect(delivered.actors).toMatchObject([{ key: "alice", requests: 1, cost_micro_usd: 320 }])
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
		"runs every waiting message once, in its own sender's turn, after SIGKILL before a claimed turn ran",
		{ timeout: CRASH_TEST_TIMEOUT },
		async () => {
			let worker = await startOutboxWorker()
			try {
				const call = async (name: string, steps?: ReadonlyArray<WaitingTurnsStep>) => {
					const path = `/turns/${encodeURIComponent(name)}`
					const response = await fetch(`${worker.baseUrl}${path}`, {
						method: steps === undefined ? "GET" : "POST",
						...(steps === undefined ? {} : { body: JSON.stringify(steps) }),
					})
					const raw = await response.text()
					expect(response.status, raw).toBe(200)
					return parseResponseJson<ReadonlyArray<TurnRun>>("GET", path, response.status, raw)
				}
				for (const [name, { steps }] of Object.entries(waitingTurns)) {
					expect(await call(name, steps), name).toEqual([])
				}
				const { stage } = worker
				await worker.crash()
				worker = await startOutboxWorker(stage)
				await expect
					.poll(
						() =>
							Promise.all(
								Object.keys(waitingTurns).map(async (name) => ({ name, runs: await call(name) })),
							),
						{ timeout: 60_000, interval: 500 },
					)
					.toEqual(Object.entries(waitingTurns).map(([name, { runs }]) => ({ name, runs })))
			} finally {
				await worker.stop()
			}
		},
	)

	it(
		"finishes an ended turn from the alarm stored with it when the object dies right after the commit",
		{ timeout: CRASH_TEST_TIMEOUT },
		async () => {
			let worker = await startOutboxWorker()
			try {
				for (const kind of ["reply", "failure"]) {
					expect(await readJson(worker, `/ending/cut?kind=${kind}`)).toEqual({
						alarmBefore: null,
						died: true,
					})
				}
				const { stage } = worker
				await worker.crash()
				worker = await startOutboxWorker(stage)

				// Reading wakes the objects but arms nothing: only an alarm stored with the ending can deliver.
				const delivered = () => readJson(worker, "/ending/delivered")
				const once = {
					webhooks: [
						expect.stringMatching(/^evt_session_sess_ending_reply_\d+$/u),
						expect.stringMatching(/^evt_session_sess_ending_failure_\d+$/u),
					],
					terminated: ["sess_ending_failure"],
				}
				await expect.poll(delivered, { timeout: 20_000 }).toEqual(once)
				await pauseMs(8000)
				expect(await delivered()).toEqual(once)
			} finally {
				await worker.stop()
			}
		},
	)

	it("writes nothing for a stale or repeated ending", { timeout: CRASH_TEST_TIMEOUT }, async () => {
		const worker = await startOutboxWorker()
		try {
			for (const [kind, result] of [
				["replied", "ended"],
				["parked", "paused"],
				["aborted", "ended"],
			]) {
				const repeated = await readJson<{ readonly queued: ReadonlyArray<number> }>(
					worker,
					`/ending/repeat?kind=${kind}`,
				)
				expect(repeated).toMatchObject({
					results: [null, result, null],
					events: ["span.model_request_end", "session.status_idle"],
					usage: { input_tokens: 5, output_tokens: 3 },
				})
				expect(repeated.queued[2]).toBe(repeated.queued[1])
			}
		} finally {
			await worker.stop()
		}
	})

	it(
		"runs the next turn while the webhook of the last one hangs or fails, and delivers each once",
		{ timeout: CRASH_TEST_TIMEOUT },
		async () => {
			const worker = await startOutboxWorker()
			try {
				const read = (kind: string) => readJson<Deliveries>(worker, `/delivery/status?kind=${kind}`)
				expect(await readJson(worker, "/delivery/turn?kind=succeeds&turn=1")).toBe(true)
				// The webhook goes at once; the trace waits for the outbox alarm.
				expect(await read("succeeds")).toMatchObject({ attempts: 1, traces: [] })
				expect((await read("succeeds")).webhooks).toHaveLength(1)

				for (const kind of ["hangs", "fails"]) {
					expect(await readJson(worker, `/delivery/turn?kind=${kind}&turn=1`)).toBe(true)
					// By now the outbox alarm has tried the first webhook as well.
					await expect
						.poll(async () => (await read(kind)).attempts, { timeout: 20_000 })
						.toBeGreaterThan(1)
					expect(await readJson(worker, `/delivery/turn?kind=${kind}&turn=2`)).toBe(true)
					expect((await read(kind)).webhooks).toEqual([])
				}
				for (const kind of ["hangs", "fails"]) {
					// A send that hangs is given up, so the alarm comes back to both webhooks.
					await expect
						.poll(async () => (await read(kind)).attempts, { timeout: 60_000 })
						.toBeGreaterThan(4)
					await readJson(worker, `/delivery/repair?kind=${kind}`)
					await expect.poll(async () => (await read(kind)).pending, { timeout: 60_000 }).toBe(0)
					const { webhooks, traces } = await read(kind)
					expect(new Set(webhooks).size).toBe(2)
					expect(webhooks).toHaveLength(2)
					expect(traces).toEqual(["collector", "collector"])
				}
			} finally {
				await worker.stop()
			}
		},
	)

	it(
		"notes a subagent's finished turn in the events of the session that started it",
		{ timeout: CRASH_TEST_TIMEOUT },
		async () => {
			const worker = await startOutboxWorker()
			try {
				const response = await fetch(`${worker.baseUrl}/subagent/end`, { method: "POST" })
				const raw = await response.text()
				expect(response.status, raw).toBe(200)
				expect(JSON.parse(raw)).toEqual(["session.subagent_idle"])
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

				const wake = await fetch(
					`${worker.baseUrl}/repo/wake?sha=${encodeURIComponent(committed.sha256)}`,
					{ method: "POST" },
				)
				expect(wake.status).toBe(200)
				const readRepoStatus = async () => {
					const res = await fetch(
						`${worker.baseUrl}/repo/status?key=${encodeURIComponent(committed.r2Key)}`,
					)
					const raw = await res.text()
					expect(res.status, raw).toBe(200)
					return parseResponseJson<{
						readonly r2Exists: boolean
						readonly r2Text: string | null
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
})
