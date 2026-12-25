import * as Cloudflare from "@alchemy.run/cloudflare"
import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import * as Effect from "effect/Effect"
import { MetricWriter } from "../src/MetricWriter.ts"
import { makeObjectAlarms } from "../src/Sqlite/ObjectAlarms.ts"
import { describe, expect, it } from "vitest"
import {
	ALARM_JOBS_STATEMENTS,
	UNHANDLED_KIND_RETRY_MS,
	makeAlarmJobs,
} from "../src/Sqlite/AlarmJobs.ts"
import type { AlarmJobPolicy, AlarmJobRecord, AlarmPlatformPort } from "../src/Sqlite/AlarmJobs.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const ONE_HOUR_MS = 60 * 60 * 1000

const initAlarmJobs = (onFailure?: AlarmPlatformPort["onFailure"]) => {
	const db = makeTestDoSql()
	for (const statement of ALARM_JOBS_STATEMENTS) {
		db.sql.exec(statement)
	}
	const armedAt: Array<number | null> = []
	const jobs = makeAlarmJobs(db.sql, {
		setAlarm: (atMs) => {
			armedAt.push(atMs)
		},
		deleteAlarm: () => {
			armedAt.push(null)
		},
		...(onFailure === undefined ? {} : { onFailure }),
	})
	return { ...db, jobs, armedAt }
}

describe("AlarmJobs retry policies", () => {
	it("retries policy:'retry' past 10+ consecutive failures, caps backoff at 1h, and succeeds on recovery", async () => {
		const failureCallbacks: Array<{ readonly attempts: number; readonly deadLettered: boolean }> =
			[]

		const { jobs, close } = initAlarmJobs((job: AlarmJobRecord, _error, deadLettered) => {
			failureCallbacks.push({ attempts: job.attempts, deadLettered })
		})
		try {
			const policy: AlarmJobPolicy = "retry"
			await jobs.schedule({
				jobId: "outbox-flush",
				kind: "flush",
				dueAt: 10_000,
				policy,
				backoffMs: 1000,
			})

			const scheduled = jobs.list()
			expect(scheduled).toHaveLength(1)
			expect(scheduled[0]?.policy).toBe("retry")
			expect(scheduled[0]?.maxAttempts).toBe(0)

			let nowMs = 10_000
			const delays: Array<number> = []
			for (let failure = 1; failure <= 15; failure += 1) {
				const report = await jobs.runDue(nowMs, {
					flush: () => {
						throw new Error(`downstream outage #${failure}`)
					},
				})
				expect(report.executed).toBe(1)
				expect(report.succeeded).toBe(0)
				expect(report.retried).toBe(1)
				expect(report.deadLettered).toBe(0)
				expect(report.nextDueAt).not.toBeNull()
				delays.push((report.nextDueAt ?? 0) - nowMs)
				nowMs = report.nextDueAt ?? nowMs
			}

			expect(failureCallbacks).toHaveLength(15)
			expect(failureCallbacks.every((entry) => entry.deadLettered === false)).toBe(true)
			expect(delays[0]).toBe(1000)
			expect(delays[1]).toBe(2000)
			expect(delays[2]).toBe(4000)
			expect(delays[11]).toBe(2_048_000)
			expect(delays[12]).toBe(ONE_HOUR_MS)
			expect(delays[13]).toBe(ONE_HOUR_MS)
			expect(delays[14]).toBe(ONE_HOUR_MS)

			const stillQueued = jobs.list()
			expect(stillQueued).toHaveLength(1)
			expect(stillQueued[0]?.attempts).toBe(15)
			expect(stillQueued[0]?.policy).toBe("retry")
			expect(stillQueued[0]?.lastError).toBe("downstream outage #15")

			let recovered = false
			const finalReport = await jobs.runDue(nowMs, {
				flush: () => {
					recovered = true
				},
			})
			expect(recovered).toBe(true)
			expect(finalReport).toEqual({
				executed: 1,
				succeeded: 1,
				retried: 0,
				deadLettered: 0,
				nextDueAt: null,
			})
			expect(jobs.list()).toEqual([])
		} finally {
			close()
		}
	})

	it("dead-letters policy:'best_effort' after maxAttempts and invokes onFailure(..., true)", async () => {
		const events: Array<{ readonly jobId: string; readonly deadLettered: boolean }> = []
		const { jobs, armedAt, close } = initAlarmJobs((job, _error, deadLettered) => {
			events.push({ jobId: job.jobId, deadLettered })
		})
		try {
			await jobs.schedule({
				jobId: "cleanup-1",
				kind: "cleanup",
				dueAt: 5000,
				policy: "best_effort",
				maxAttempts: 3,
				backoffMs: 500,
			})

			const listed = jobs.list()
			expect(listed[0]?.policy).toBe("best_effort")
			expect(listed[0]?.maxAttempts).toBe(3)

			let nowMs = 5000

			for (let attempt = 1; attempt <= 3; attempt += 1) {
				const report = await jobs.runDue(nowMs, {
					cleanup: () => {
						throw new Error(`fail-${attempt}`)
					},
				})
				if (attempt < 3) {
					expect(report.retried).toBe(1)
					expect(report.deadLettered).toBe(0)
					expect(report.nextDueAt).not.toBeNull()
					nowMs = report.nextDueAt ?? nowMs
				} else {
					expect(report.retried).toBe(0)
					expect(report.deadLettered).toBe(1)
					expect(report.nextDueAt).toBeNull()
				}
			}

			expect(events).toEqual([
				{ jobId: "cleanup-1", deadLettered: false },
				{ jobId: "cleanup-1", deadLettered: false },
				{ jobId: "cleanup-1", deadLettered: true },
			])
			expect(jobs.list()).toEqual([])
			expect(armedAt.at(-1)).toBeNull()
		} finally {
			close()
		}
	})

	it("keeps a job of a kind this release has no handler for, spending none of its attempts, until a release that handles it runs", async () => {
		const reported: Array<boolean> = []
		const { jobs, close } = initAlarmJobs((_job, _error, deadLettered) =>
			reported.push(deadLettered),
		)
		try {
			await jobs.schedule({
				jobId: "next-1",
				kind: "from_the_next_release",
				dueAt: 5000,
				policy: "best_effort",
				maxAttempts: 2,
				backoffMs: 500,
			})
			let nowMs = 5000
			for (let run = 0; run < 5; run += 1) {
				const report = await jobs.runDue(nowMs, {})
				expect(report.deadLettered).toBe(0)
				expect(report.nextDueAt).toBe(nowMs + UNHANDLED_KIND_RETRY_MS)
				nowMs = report.nextDueAt ?? nowMs
			}
			expect(reported).toEqual([false, false, false, false, false])
			expect(jobs.list()[0]).toMatchObject({ jobId: "next-1", attempts: 0 })

			let handled = 0
			const report = await jobs.runDue(nowMs, {
				from_the_next_release: () => {
					handled += 1
				},
			})
			expect(report.succeeded).toBe(1)
			expect(handled).toBe(1)
			expect(jobs.list()).toEqual([])
		} finally {
			close()
		}
	})

	it("requires an explicit policy on ScheduleAlarmJobInput with no default", async () => {
		const { jobs, close } = initAlarmJobs()
		try {
			// Compile-time check: ScheduleAlarmJobInput["policy"] must be required (never undefined).
			type PolicyField = Parameters<typeof jobs.schedule>[0]["policy"]
			const isPolicyRequired: undefined extends PolicyField ? never : true = true
			expect(isPolicyRequired).toBe(true)

			await jobs.schedule({
				jobId: "explicit-best-effort",
				kind: "cleanup",
				dueAt: 1000,
				policy: "best_effort",
			})
			const [record] = jobs.list()
			expect(record?.policy).toBe("best_effort")
			expect(record?.maxAttempts).toBe(5)
		} finally {
			close()
		}
	})

	it("arms continuation alarms strictly past nowMs and early-fired timestamps", async () => {
		const { jobs, armedAt, close } = initAlarmJobs()
		try {
			await jobs.schedule({
				jobId: "job-a",
				kind: "work",
				dueAt: 5000,
				policy: "retry",
			})
			await jobs.schedule({
				jobId: "job-b",
				kind: "work",
				dueAt: 5000,
				policy: "retry",
			})

			// Early wake 1ms before dueAt must re-arm strictly past 5000 so workerd does not clear it.
			const early = await jobs.runDue(4999, { work: () => undefined })
			expect(early.executed).toBe(0)
			expect(early.nextDueAt).toBe(5001)
			expect(armedAt.at(-1)).toBe(5001)

			// Batch-limited drain at 5005 must re-arm at 5006 (> nowMs) for the remaining due job.
			const partial = await jobs.runDue(5005, { work: () => undefined }, { batchSize: 1 })
			expect(partial.executed).toBe(1)
			expect(partial.nextDueAt).toBe(5006)
			expect(armedAt.at(-1)).toBe(5006)

			const done = await jobs.runDue(5006, { work: () => undefined })
			expect(done.executed).toBe(1)
			expect(done.nextDueAt).toBeNull()
			expect(armedAt.at(-1)).toBeNull()
		} finally {
			close()
		}
	})
})

it("preserves healthy alarms and awaits a missing wake before returning from recovery", async () => {
	const { sql, close } = initAlarmJobs()
	const armed: Array<number> = []
	let platform: number | null = null
	const gate = Promise.withResolvers<void>()
	const jobs = makeAlarmJobs(sql, {
		getAlarm: () => platform,
		setAlarm: async (at) => {
			armed.push(at)
			await gate.promise
			platform = at
		},
	})
	try {
		await jobs.resume(0)
		expect(armed).toEqual([])
		let ready = false
		const pending = jobs
			.resume(0, { jobId: "flush", kind: "flush", dueAt: 3000, policy: "retry" })
			.then(() => {
				ready = true
			})
		await Promise.resolve()
		expect(armed).toEqual([3000])
		expect(ready).toBe(false)
		gate.resolve()
		await pending
		await jobs.resume(1000)
		platform = 2000
		await jobs.resume(1000)
		expect(armed).toEqual([3000])
		platform = 5000
		await jobs.resume(1000)
		expect(armed).toEqual([3000, 3000])
		platform = null
		await jobs.resume(4000)
		expect(armed).toEqual([3000, 3000, 4000])
	} finally {
		close()
	}
})

it("keeps the alarm of an earlier job that is scheduled while a resume asks for the alarm", async () => {
	const { sql, close } = makeTestDoSql()
	for (const statement of ALARM_JOBS_STATEMENTS) {
		sql.exec(statement)
	}
	const asked = Promise.withResolvers<null>()
	let platform: number | null = null
	const jobs = makeAlarmJobs(sql, {
		getAlarm: () => asked.promise,
		setAlarm: (at) => {
			platform = at
		},
	})
	try {
		await jobs.schedule({ jobId: "daily", kind: "count", dueAt: 9000, policy: "retry" })
		const resumed = jobs.resume(0)
		await jobs.schedule({ jobId: "soon", kind: "delete", dueAt: 2000, policy: "retry" })
		asked.resolve(null)
		await resumed
		expect(platform).toBe(2000)
	} finally {
		close()
	}
})

describe("AlarmJobs replacement", () => {
	for (const [scenario, dueAt, fail, policy] of [
		["same time", 100, false, "retry"],
		["later", 200, false, "retry"],
		["retry", 200, true, "retry"],
		["drop", 100, true, "best_effort"],
		["recreate", 100, true, "best_effort"],
	] as const) {
		it(`leaves a replacement untouched on ${scenario}`, async () => {
			let failures = 0
			const { jobs, close } = initAlarmJobs(() => {
				failures += 1
			})
			try {
				const input = { jobId: "a", kind: "send", dueAt: 100, payload: 1, policy, maxAttempts: 1 }
				const payload = scenario === "recreate" ? 1 : 2
				await jobs.schedule(input)
				const report = await jobs.runDue(100, {
					send: async () => {
						if (scenario === "recreate") {
							await jobs.cancel("a")
						}
						await jobs.schedule({ ...input, dueAt, payload })
						if (fail) {
							throw new Error("old job")
						}
					},
				})
				expect(jobs.list()).toMatchObject([
					{ dueAt, attempts: 0, lastError: null, payloadJson: String(payload) },
				])
				expect(report).toMatchObject({ retried: 0, deadLettered: 0 })
				expect(failures).toBe(0)
				expect((await jobs.runDue(dueAt, { send: () => {} })).succeeded).toBe(1)
				expect(jobs.list()).toEqual([])
			} finally {
				close()
			}
		})
	}

	it("skips canceled and replaced jobs in the remaining batch", async () => {
		const { jobs, close } = initAlarmJobs()
		try {
			const input = { kind: "send", dueAt: 100, policy: "retry" } as const
			for (const jobId of ["a", "b", "c"]) {
				await jobs.schedule({ ...input, jobId })
			}
			const seen: Array<string> = []
			const result = await jobs.runDue(100, {
				send: async ({ jobId }) => {
					seen.push(jobId)
					await jobs.cancel("b")
					await jobs.schedule({ ...input, jobId: "c" })
				},
			})
			expect(seen).toEqual(["a"])
			expect(result.executed).toBe(1)
			expect(jobs.list()).toMatchObject([{ jobId: "c", dueAt: 100, attempts: 0 }])
		} finally {
			close()
		}
	})
})

it("logs and counts each failed job, and says when it is stuck or dropped", async () => {
	const points: Array<DataPoint> = []
	const waiting: Array<Promise<unknown>> = []
	const port = await Effect.runPromise(
		makeObjectAlarms("SessionDO").pipe(
			Effect.provideService(MetricWriter, (point) => Effect.sync(() => points.push(point))),
			Effect.provideService(Cloudflare.DurableObjectState, {
				raw: {
					storage: { setAlarm: async () => {}, deleteAlarm: async () => {} },
					waitUntil: (work: Promise<unknown>) => waiting.push(work),
				},
			} as unknown as Cloudflare.DurableObjectState["Service"]),
		),
	)
	const { sql, close } = initAlarmJobs()
	try {
		const jobs = makeAlarmJobs(sql, port)
		await jobs.schedule({ jobId: "a", kind: "cleanup", dueAt: 1, policy: "retry" })
		await jobs.schedule({
			jobId: "b",
			kind: "prune",
			dueAt: 1,
			policy: "best_effort",
			maxAttempts: 1,
		})
		const fail = () => {
			throw new Error("down")
		}
		for (let run = 1; run <= 12; run += 1) {
			await jobs.runDue(run * ONE_HOUR_MS * 2, { cleanup: fail, prune: fail })
		}
		await Promise.all(waiting)
		expect(points.map(({ blobs }) => blobs?.slice(1))).toEqual([
			["SessionDO", "cleanup", "retrying"],
			["SessionDO", "prune", "dropped"],
			...Array.from({ length: 10 }, () => ["SessionDO", "cleanup", "retrying"]),
			["SessionDO", "cleanup", "stuck"],
		])
	} finally {
		close()
	}
})
