import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { ArtifactBucket } from "../Artifacts/ArtifactBucket.ts"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import type { AlarmPlatformPort } from "../Sqlite/AlarmJobs.ts"
import { rowNumber, sqlOne, wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import { makeRepoStore } from "./RepoStore.ts"
import type {
	ApplyFileChangesInput,
	CommitRecord,
	DiffEntry,
	GcReport,
	GrepResult,
	OutboxFlushReport,
	RefRecord,
	RepoR2Port,
	RepoStore,
	TreeEntry,
} from "./RepoStore.ts"

/** Stable `alarm_jobs.job_id` for the `RepoLineageDO` R2 outbox flush alarm. */
export const OUTBOX_FLUSH_JOB_ID = "repo:r2-outbox-flush"
const OUTBOX_FLUSH_JOB_KIND = "r2_outbox_flush"
const OUTBOX_INITIAL_DELAY_MS = 3000
const OUTBOX_RETRY_DELAY_MS = 5000
const CACHE_PRUNE_JOB_KIND = "blob_cache_prune"

/** RPC contract exposed by `RepoLineageDO` for blobs, trees, commits, refs, grep, and GC. */
export type RepoLineageShape = {
	readonly init: (
		tenantId: string,
		lineageId: string,
	) => Effect.Effect<{ readonly tenantId: string; readonly lineageId: string }>
	readonly putBlob: (
		bytes: Uint8Array,
		expectedSha256?: string,
	) => Effect.Effect<{
		readonly sha256: string
		readonly size: number
		readonly deduplicated: boolean
	}>
	readonly getBlob: (sha256: string) => Effect.Effect<Uint8Array | null>
	readonly hasBlobs: (shas: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>
	readonly createTree: (entries: ReadonlyArray<TreeEntry>) => Effect.Effect<string>
	readonly getTree: (treeId: string) => Effect.Effect<ReadonlyArray<TreeEntry> | null>
	readonly getCommit: (commitId: string) => Effect.Effect<CommitRecord | null>
	readonly getRef: (refName: string) => Effect.Effect<RefRecord | null>
	readonly listRefs: () => Effect.Effect<ReadonlyArray<RefRecord>>
	readonly acquireRefLease: (input: {
		readonly refName: string
		readonly holder: string
		readonly ttlMs: number
	}) => Effect.Effect<
		| { readonly ok: true; readonly epoch: number; readonly expiresAt: number }
		| { readonly ok: false; readonly holder: string; readonly expiresAt: number }
	>
	readonly commitRef: (input: {
		readonly refName: string
		readonly treeId: string
		readonly author: string
		readonly message: string
		readonly metadata?: unknown
		readonly expectedParentId?: string | null
		readonly leaseEpoch?: number
	}) => Effect.Effect<{ readonly commit: CommitRecord; readonly durationMs: number }>
	readonly forkRef: (input: {
		readonly sourceCommitId: string
		readonly newRefName: string
	}) => Effect.Effect<RefRecord>
	readonly deleteRef: (refName: string) => Effect.Effect<boolean>
	readonly listCommitHistory: (
		refName: string,
		limit?: number,
	) => Effect.Effect<ReadonlyArray<CommitRecord>>
	readonly entriesOfRef: (refName: string) => Effect.Effect<ReadonlyArray<TreeEntry>>
	readonly readFileAtRef: (
		refName: string,
		path: string,
	) => Effect.Effect<{ readonly entry: TreeEntry; readonly bytes: Uint8Array } | null>
	readonly applyFileChanges: (
		input: ApplyFileChangesInput,
	) => Effect.Effect<{ readonly commit: CommitRecord; readonly durationMs: number }>
	readonly diffCommits: (
		fromCommitId: string | null,
		toCommitId: string,
	) => Effect.Effect<ReadonlyArray<DiffEntry>>
	readonly grepRef: (input: {
		readonly refName: string
		readonly pattern: string
		readonly pathPrefix?: string
		readonly maxR2Fetches?: number
		readonly maxScanBytes?: number
		readonly maxMatches?: number
	}) => Effect.Effect<GrepResult>
	readonly flushOutbox: () => Effect.Effect<OutboxFlushReport>
	readonly collectGarbage: () => Effect.Effect<GcReport>
	readonly deleteRefsAndGc: (refs: ReadonlyArray<string>) => Effect.Effect<GcReport>
}

/** Lean Durable Object owning content-addressed trees, commits, refs, and blob indexes per lineage. */
export class RepoLineageDO extends Cloudflare.DurableObject<RepoLineageDO, RepoLineageShape>()(
	"RepoLineageDO",
) {}

/** Constructs the in-process `RepoLineageDO` handler + alarm controller for live DOs and tests. */
export const makeRepoLineageController = (options: {
	readonly sql: DoSql
	readonly r2: RepoR2Port
	readonly alarmPlatform: AlarmPlatformPort
	readonly now?: () => number
	readonly maxSqliteCacheBytes?: number
}): RepoLineageShape & { readonly alarm: () => Effect.Effect<void> } => {
	const readNow = (fallbackClock: Effect.Effect<number>): Effect.Effect<number> =>
		options.now !== undefined ? Effect.sync(options.now) : fallbackClock

	let storeInstance: RepoStore | undefined
	let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined
	let activeOutboxJobDueAt: number | null = null

	const store = () =>
		(storeInstance ??= makeRepoStore(options.sql, options.r2, {
			...(options.now === undefined ? {} : { now: options.now }),
			...(options.maxSqliteCacheBytes === undefined
				? {}
				: { maxSqliteCacheBytes: options.maxSqliteCacheBytes }),
		}))
	const alarms = () => (alarmsInstance ??= makeAlarmJobs(options.sql, options.alarmPlatform))

	const existingOutboxFlushDueAt = (): number | null => {
		const row = sqlOne(
			options.sql,
			"SELECT due_at FROM alarm_jobs WHERE job_id = ?",
			OUTBOX_FLUSH_JOB_ID,
		)
		return row === undefined ? null : rowNumber(row, "due_at")
	}

	const scheduleOutboxFlush = async (nowMs: number) => {
		const desiredDueAt = Math.floor(nowMs + OUTBOX_INITIAL_DELAY_MS)
		const existing = existingOutboxFlushDueAt()
		if (existing !== null && existing !== activeOutboxJobDueAt && existing <= desiredDueAt) {
			return
		}
		const targetDueAt =
			activeOutboxJobDueAt === null
				? desiredDueAt
				: Math.max(desiredDueAt, activeOutboxJobDueAt + 1)
		await alarms().schedule({
			jobId: OUTBOX_FLUSH_JOB_ID,
			kind: OUTBOX_FLUSH_JOB_KIND,
			dueAt: targetDueAt,
			policy: "retry",
		})
	}

	const alarm = (): Effect.Effect<void> =>
		Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
			Effect.promise(async () => {
				const currentStore = store()
				const currentAlarms = alarms()
				console.log("DIAG alarm fired", nowMs, JSON.stringify(Array.from(options.sql.exec("SELECT * FROM r2_outbox"))), JSON.stringify(Array.from(options.sql.exec("SELECT job_id,due_at,attempts FROM alarm_jobs"))))
				try {
					await currentAlarms.runDue(nowMs, {
						[OUTBOX_FLUSH_JOB_KIND]: async (job) => {
							activeOutboxJobDueAt = job.dueAt
							const report = await currentStore.flushR2Outbox(nowMs)
							console.log("DIAG flush report", Date.now(), JSON.stringify(report), JSON.stringify(Array.from(options.sql.exec("SELECT sha256,attempts,next_attempt_at,last_error FROM r2_outbox"))))
							if (report.remaining > 0) {
								const nextAttemptAt = currentStore.nextR2OutboxAttemptAt()
								const retryDueAt = Math.floor(
									Math.max(
										nowMs + OUTBOX_RETRY_DELAY_MS,
										nextAttemptAt ?? nowMs + OUTBOX_RETRY_DELAY_MS,
										job.dueAt + 1,
									),
								)
								const existing = existingOutboxFlushDueAt()
								if (existing === null || existing === job.dueAt || retryDueAt < existing) {
									await currentAlarms.schedule({
										jobId: OUTBOX_FLUSH_JOB_ID,
										kind: OUTBOX_FLUSH_JOB_KIND,
										dueAt: retryDueAt,
										policy: "retry",
									})
								}
							}
						},
						[CACHE_PRUNE_JOB_KIND]: () => {
							currentStore.pruneBlobCache()
						},
					})
				} finally {
					activeOutboxJobDueAt = null
				}
			}),
		)

	return {
		alarm,
		init: (tenantId, lineageId) =>
			Effect.sync(() => {
				const meta = store().ensureLineage(tenantId, lineageId)
				return { tenantId: meta.tenantId, lineageId: meta.lineageId }
			}),
		putBlob: (bytes, expectedSha256) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const result = await store().putBlob(bytes, expectedSha256)
					if (result.queuedOutbox) {
						await scheduleOutboxFlush(nowMs)
					}
					console.log("DIAG putBlob", nowMs, result.queuedOutbox)
					return {
						sha256: result.sha256,
						size: result.size,
						deduplicated: result.deduplicated,
					}
				}),
			),
		getBlob: (sha256) => Effect.promise(async () => (await store().getBlob(sha256))?.bytes ?? null),
		hasBlobs: (shas) => Effect.sync(() => { console.log("DIAG hasBlobs", Date.now(), JSON.stringify(Array.from(options.sql.exec("SELECT * FROM r2_outbox"))), JSON.stringify(Array.from(options.sql.exec("SELECT job_id,due_at,attempts,last_error FROM alarm_jobs")))); return store().hasBlobs(shas) }),
		createTree: (entries) => Effect.promise(() => store().createTree(entries)),
		getTree: (treeId) => Effect.sync(() => store().getTree(treeId)),
		getCommit: (commitId) => Effect.sync(() => store().getCommit(commitId)),
		getRef: (refName) => Effect.sync(() => store().getRef(refName)),
		listRefs: () => Effect.sync(() => store().listRefs()),
		acquireRefLease: (input) => Effect.sync(() => store().acquireRefLease(input)),
		commitRef: (input) => Effect.promise(() => store().commitRef(input)),
		forkRef: (input) =>
			Effect.promise(() => {
				const currentStore = store()
				return currentStore.withMutationGate(() => currentStore.forkRef(input))
			}),
		deleteRef: (refName) =>
			Effect.promise(() => {
				const currentStore = store()
				return currentStore.withMutationGate(() => currentStore.deleteRef(refName))
			}),
		listCommitHistory: (refName, limit) =>
			Effect.sync(() => store().listCommitHistory(refName, limit)),
		entriesOfRef: (refName) => Effect.sync(() => store().entriesOfRef(refName)),
		readFileAtRef: (refName, path) => Effect.promise(() => store().readFileAtRef(refName, path)),
		applyFileChanges: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					try {
						const result = await currentStore.applyFileChanges(input)
						if (result.queuedOutbox) {
							await scheduleOutboxFlush(nowMs)
						}
						return {
							commit: result.commit,
							durationMs: result.durationMs,
						}
					} catch (error) {
						if (
							currentStore.nextR2OutboxAttemptAt() !== null &&
							existingOutboxFlushDueAt() === null
						) {
							await scheduleOutboxFlush(nowMs)
						}
						throw error
					}
				}),
			),
		diffCommits: (fromCommitId, toCommitId) =>
			Effect.sync(() => store().diffCommits(fromCommitId, toCommitId)),
		grepRef: (input) => Effect.promise(() => store().grepRef(input)),
		flushOutbox: () => Effect.promise(() => store().flushR2Outbox()),
		collectGarbage: () => Effect.promise(() => store().collectGarbage()),
		deleteRefsAndGc: (refs) => Effect.promise(() => store().deleteRefsAndGc(refs)),
	}
}

/** Live Alchemy Durable Object implementation for `RepoLineageDO`. */
export const RepoLineageDOLive = RepoLineageDO.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
			return { state, bucket }
		}),
		({ state, bucket }) =>
			Effect.gen(function* () {
				const runtime = yield* RuntimeContext
				const runWith = Effect.runPromiseWith(yield* Effect.context<never>())
				const { storage } = state.raw
				const sql = wrapDurableObjectSql(storage)
				void Promise.resolve(storage.getAlarm()).then((a) => {
					let rows = "n/a"
					let jobs = "n/a"
					try { rows = JSON.stringify(Array.from(storage.sql.exec("SELECT * FROM r2_outbox"))) } catch (e) { rows = String(e) }
					try { jobs = JSON.stringify(Array.from(storage.sql.exec("SELECT job_id,due_at,attempts,last_error FROM alarm_jobs"))) } catch (e) { jobs = String(e) }
					console.log("DIAG construct", Date.now(), "alarm=", a, "outbox=", rows, "jobs=", jobs)
				})
				const r2Port: RepoR2Port = {
					put: (key, bytes) =>
						runWith(
							bucket
								.put(key, bytes)
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.asVoid),
						).then(
							() => console.log("DIAG r2 put ok", Date.now(), key),
							(e) => {
								console.log("DIAG r2 put failed", Date.now(), String(e))
								throw e
							},
						),
					get: (key) =>
						runWith(
							Effect.gen(function* () {
								const obj = yield* bucket.get(key)
								return obj === null ? null : yield* obj.bytes()
							}).pipe(Effect.provideService(RuntimeContext, runtime)),
						),
					deleteMany: (keys) =>
						keys.length === 0
							? Promise.resolve()
							: runWith(
									bucket.delete([...keys]).pipe(Effect.provideService(RuntimeContext, runtime)),
								),
				}

				return makeRepoLineageController({
					sql,
					r2: r2Port,
					alarmPlatform: {
						setAlarm: (at) => storage.setAlarm(at),
						deleteAlarm: () => storage.deleteAlarm(),
					},
				}) satisfies RepoLineageShape & Cloudflare.DurableObjectShape
			}),
	),
)
