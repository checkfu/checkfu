import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type * as Stream from "effect/Stream"
import { ArtifactBucket } from "../Artifacts/ArtifactBucket.ts"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { withObjectLogs } from "../ObjectLogs.ts"
import { makeObjectAlarms } from "../Sqlite/ObjectAlarms.ts"
import type { AlarmPlatformPort } from "../Sqlite/AlarmJobs.ts"
import { rowNumber, sqlOne, wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import { commitOutcome, makeRepoStore, readTreeOf } from "./RepoStore.ts"
import { RepoLineageDO } from "./RepoWorkerDef.ts"
import { readTreeChanges } from "./TreeChunks.ts"
import type {
	ApplyFileChangesInput,
	CommitOutcome,
	CommitRecord,
	MemoryHistoryPlace,
	DiffEntry,
	DirectoryPage,
	GcReport,
	GrepResult,
	MergeBounds,
	OutboxFlushReport,
	RefBlob,
	RefMerge,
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
	/**
	 * Stores a blob of `size` bytes sent for `refName`, checked against its name, and grants it to
	 * the ref until the ref's next commit. Answers whether it was granted already.
	 */
	readonly uploadBlob: (
		refName: string,
		sha256: string,
		size: number,
		body: Uint8Array | ReadableStream<Uint8Array>,
	) => Effect.Effect<{ readonly size: number; readonly alreadyGranted: boolean }>
	/** Of `shas`, those a commit of `refName` may not name until they are sent for it. */
	readonly unsentBlobs: (
		refName: string,
		shas: ReadonlyArray<string>,
	) => Effect.Effect<ReadonlyArray<string>>
	readonly getBlob: (sha256: string) => Effect.Effect<Uint8Array | null>
	readonly getRefBlob: (refName: string, sha256: string) => Effect.Effect<RefBlob | null>
	readonly hasBlobs: (shas: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>
	readonly createTree: (entries: ReadonlyArray<TreeEntry>) => Effect.Effect<string>
	readonly getTree: (treeId: string) => Effect.Effect<ReadonlyArray<TreeEntry> | null>
	/** The entries of a tree as one JSON array, read a chunk at a time. */
	readonly readTree: (treeId: string) => Stream.Stream<Uint8Array>
	readonly getCommit: (commitId: string) => Effect.Effect<CommitRecord | null>
	readonly getRef: (refName: string) => Effect.Effect<RefRecord | null>
	readonly listRefs: () => Effect.Effect<ReadonlyArray<RefRecord>>
	readonly commitRef: (input: {
		readonly refName: string
		readonly treeId: string
		readonly author: string
		readonly message: string
		readonly metadata?: unknown
		readonly expectedParentId?: string | null
	}) => Effect.Effect<CommitOutcome>
	/**
	 * Commits changes read from `changes`, one JSON object per line in strictly ascending path
	 * order, to the tree of the ref's head (see `RepoStore.commitChanges`).
	 */
	readonly commitChanges: (
		input: {
			readonly refName: string
			readonly author: string
			readonly message: string
			readonly parentCommitId: string | null
			readonly replace: boolean
			readonly localSaveId?: string
			readonly maxBytes: number
		},
		changes: ReadableStream<Uint8Array>,
	) => Effect.Effect<CommitOutcome>
	readonly forkRef: (input: {
		readonly sourceCommitId: string
		readonly newRefName: string
		readonly ifMissing?: true
	}) => Effect.Effect<RefRecord>
	readonly deleteRef: (refName: string) => Effect.Effect<boolean>
	readonly listCommitHistory: (
		refName: string,
		limit?: number,
		beforeCommitId?: string,
	) => Effect.Effect<ReadonlyArray<CommitRecord>>
	/** Where a commit stands in the history of the memory at `path` created at `since`. */
	readonly placeInMemoryHistory: (
		path: string,
		since: number,
		commitId: string,
	) => Effect.Effect<MemoryHistoryPlace>
	/** The entry at `path` in the ref's head, or in commit `at` of the ref's history. */
	readonly entryAtRef: (
		refName: string,
		path: string,
		at?: string,
	) => Effect.Effect<TreeEntry | null>
	readonly listDirectoryAtRef: (input: {
		readonly refName: string
		readonly path: string
		readonly after?: string
		readonly limit: number
	}) => Effect.Effect<DirectoryPage | null>
	readonly entriesOfRef: (refName: string) => Effect.Effect<ReadonlyArray<TreeEntry>>
	readonly readFileAtRef: (
		refName: string,
		path: string,
		at?: string,
	) => Effect.Effect<{ readonly entry: TreeEntry; readonly bytes: Uint8Array } | null>
	readonly applyFileChanges: (
		input: ApplyFileChangesInput,
	) => Effect.Effect<{ readonly commit: CommitRecord; readonly durationMs: number }>
	readonly restoreCommit: (input: {
		readonly refName: string
		readonly targetCommitId: string
		readonly author: string
	}) => Effect.Effect<CommitRecord | null>
	/** The newest commit of `sourceRef` whose changes `refName` holds already, and its head. */
	readonly mergeBounds: (refName: string, sourceRef: string) => Effect.Effect<MergeBounds>
	/** Merges what `sourceRef` changed since that commit into `refName`, as one commit. */
	readonly mergeRef: (input: {
		readonly refName: string
		readonly sourceRef: string
		readonly label: string
		readonly author: string
		readonly message: string
	}) => Effect.Effect<RefMerge>
	readonly diffCommits: (
		fromCommitId: string | null,
		toCommitId: string,
	) => Effect.Effect<ReadonlyArray<DiffEntry>>
	readonly grepRef: (input: {
		readonly refName: string
		readonly query: string
		readonly pathPrefix?: string
		readonly maxR2Fetches?: number
		readonly maxScanBytes?: number
		readonly maxMatches?: number
	}) => Effect.Effect<GrepResult>
	readonly flushOutbox: () => Effect.Effect<OutboxFlushReport>
	readonly collectGarbage: () => Effect.Effect<GcReport>
	readonly deleteRefsAndGc: (refs: ReadonlyArray<string>) => Effect.Effect<GcReport>
}

/** Constructs the in-process `RepoLineageDO` handler + alarm controller for live DOs and tests. */
export const makeRepoLineageController = (options: {
	readonly sql: DoSql
	readonly r2: RepoR2Port
	readonly alarmPlatform: AlarmPlatformPort
	readonly now?: () => number
	readonly maxSqliteCacheBytes?: number
}): RepoLineageShape & {
	readonly alarm: () => Effect.Effect<void>
	readonly resume: () => Effect.Effect<void>
} => {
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
				try {
					await currentAlarms.runDue(nowMs, {
						[OUTBOX_FLUSH_JOB_KIND]: async (job) => {
							activeOutboxJobDueAt = job.dueAt
							const report = await currentStore.flushR2Outbox(nowMs)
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

	const resume = (): Effect.Effect<void> =>
		Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
			Effect.promise(async () => {
				const currentStore = store()
				await alarms().resume(
					nowMs,
					currentStore.nextR2OutboxAttemptAt() === null
						? undefined
						: {
								jobId: OUTBOX_FLUSH_JOB_ID,
								kind: OUTBOX_FLUSH_JOB_KIND,
								dueAt: nowMs + OUTBOX_INITIAL_DELAY_MS,
								policy: "retry",
							},
				)
			}),
		)

	return {
		alarm,
		resume,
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
					return {
						sha256: result.sha256,
						size: result.size,
						deduplicated: result.deduplicated,
					}
				}),
			),
		uploadBlob: (refName, sha256, size, body) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const result = await store().uploadBlob(refName, sha256, size, body)
					if (result.queuedOutbox) {
						await scheduleOutboxFlush(nowMs)
					}
					return { size: result.size, alreadyGranted: result.alreadyGranted }
				}),
			),
		unsentBlobs: (refName, shas) => Effect.sync(() => store().unsentBlobs(refName, shas)),
		getBlob: (sha256) => Effect.promise(async () => (await store().getBlob(sha256))?.bytes ?? null),
		getRefBlob: (refName, sha256) => Effect.promise(() => store().getRefBlob(refName, sha256)),
		hasBlobs: (shas) => Effect.sync(() => store().hasBlobs(shas)),
		createTree: (entries) => Effect.promise(() => store().createTree(entries)),
		getTree: (treeId) => Effect.sync(() => store().getTree(treeId)),
		readTree: (treeId) => readTreeOf(store(), treeId),
		getCommit: (commitId) => Effect.sync(() => store().getCommit(commitId)),
		getRef: (refName) => Effect.sync(() => store().getRef(refName)),
		listRefs: () => Effect.sync(() => store().listRefs()),
		commitRef: (input) => Effect.promise(() => commitOutcome(store().commitRef(input))),
		commitChanges: (input, changes) =>
			Effect.promise(() =>
				commitOutcome(
					store().commitChanges({ ...input, changes: readTreeChanges(changes, input.maxBytes) }),
				),
			),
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
		listCommitHistory: (refName, limit, beforeCommitId) =>
			Effect.sync(() => store().listCommitHistory(refName, limit, beforeCommitId)),
		placeInMemoryHistory: (path, since, commitId) =>
			Effect.sync(() => store().placeInMemoryHistory(path, since, commitId)),
		entryAtRef: (refName, path, at) => Effect.sync(() => store().entryAtRef(refName, path, at)),
		listDirectoryAtRef: (input) => Effect.sync(() => store().listDirectoryAtRef(input)),
		entriesOfRef: (refName) => Effect.sync(() => store().entriesOfRef(refName)),
		readFileAtRef: (refName, path, at) =>
			Effect.promise(() => store().readFileAtRef(refName, path, at)),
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
		restoreCommit: (input) => Effect.promise(() => store().restoreCommit(input)),
		mergeBounds: (refName, sourceRef) => Effect.sync(() => store().mergeBounds(refName, sourceRef)),
		mergeRef: (input) =>
			Effect.flatMap(readNow(Clock.currentTimeMillis), (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const merged = await currentStore.mergeRef(input)
					if (
						currentStore.nextR2OutboxAttemptAt() !== null &&
						existingOutboxFlushDueAt() === null
					) {
						await scheduleOutboxFlush(nowMs)
					}
					return merged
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
				const r2Port: RepoR2Port = {
					put: (key, bytes) =>
						runWith(
							bucket
								.put(key, bytes)
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.asVoid),
						),
					putStream: (key, body, size, sha256) =>
						runWith(
							bucket
								.put(key, body, { sha256, contentLength: size })
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.asVoid),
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

				const { resume, ...controller } = makeRepoLineageController({
					sql,
					r2: r2Port,
					alarmPlatform: yield* makeObjectAlarms("RepoLineageDO"),
				})
				yield* resume()
				return controller satisfies RepoLineageShape & Cloudflare.DurableObjectShape
			}).pipe(withObjectLogs(() => ({ lineage_id: state.raw.id.name }))),
	),
)
