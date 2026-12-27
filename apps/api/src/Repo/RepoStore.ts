import * as Data from "effect/Data"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { sha256Hex } from "../Sha256Hex.ts"
import { applyMigrations } from "../Sqlite/Migrations.ts"
import { drainSqlOutbox } from "../Sqlite/Outbox.ts"
import type { SqlOutboxDrainResult } from "../Sqlite/Outbox.ts"
import {
	rowBytes,
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"
import { mergeTrees, textOf } from "./RefMerge.ts"
import type { MergeConflict } from "./RefMerge.ts"
import { REPO_MIGRATIONS } from "./RepoMigrations.ts"
import {
	chunkIndexOf,
	comparePaths,
	cutChunks,
	makeChunker,
	parseChunk,
	parseRoot,
	rootJson,
} from "./TreeChunks.ts"
import type { ChunkRef, CutChunk, RepoChangesTooLarge, TreeChange } from "./TreeChunks.ts"

/** Maximum size (256 KiB) for caching a blob inline in `RepoLineageDO` SQLite. */
export const MAX_CACHED_BLOB_BYTES = 256 * 1024
/** Largest blob a lineage stores (512 MiB). A blob over `MAX_CACHED_BLOB_BYTES` streams to R2. */
export const MAX_BLOB_BYTES = 512 * 1024 * 1024
/** Default per-lineage SQLite blob LRU cache budget (256 MiB). */
const DEFAULT_MAX_SQLITE_CACHE_BYTES = 256 * 1024 * 1024
/** Maximum concurrent R2 requests permitted within a single `RepoLineageDO` invocation. */
export const MAX_R2_CONCURRENCY = 6
/** Maximum number of R2 outbox uploads drained per alarm tick. */
const MAX_R2_OUTBOX_BATCH = 500
/** Default cap on R2 blob fetches during a single `grepRef` scan. */
const DEFAULT_GREP_MAX_R2_FETCHES = 24
/** Default cap on total bytes scanned during a single `grepRef` call (4 MiB). */
const DEFAULT_GREP_MAX_SCAN_BYTES = 4 * 1024 * 1024
/** How far back in a ref's history `restoreCommit` looks for its target. */
const MAX_RESTORE_HISTORY = 10_000
/** Default maximum matching lines returned by `grepRef`. */
const DEFAULT_GREP_MAX_MATCHES = 200

/**
 * Maximum UTF-8 size of a tree's root, the list of its chunks. A root is one SQLite row, and a
 * Durable Object row holds at most 2 MB; the margin covers the row's other columns.
 */
export const MAX_TREE_ROOT_BYTES = 2_000_000 - 1024
/** Longest path a tree holds, in UTF-16 code units. */
export const MAX_TREE_PATH_LENGTH = 4096

const MISSING_BLOBS_LISTED = 3
// Distinct blobs held in memory across the trees whose blobs are cached, about 30 MB.
const MAX_CACHED_TREE_BLOBS = 200_000
const textEncoder = new TextEncoder()
const SHA256_RE = /^[0-9a-f]{64}$/
// Durable Object SQLite enforces a 100-variable bound parameter limit per statement.
const SQL_IN_CHUNK_SIZE = 90
const SQL_UNION_IN_CHUNK_SIZE = 48

/** Thrown when a tree has so many chunks that its root is over its limit. */
export class RepoTreeTooLarge extends Error {
	override readonly name = "RepoTreeTooLarge"
	readonly entryCount: number
	readonly rootBytes: number
	readonly limitBytes: number
	constructor(entryCount: number, rootBytes: number, limitBytes: number) {
		super(
			`Tree too large: ${entryCount} entries need a ${rootBytes}-byte root, over the ${limitBytes}-byte limit`,
		)
		this.entryCount = entryCount
		this.rootBytes = rootBytes
		this.limitBytes = limitBytes
	}
}

/**
 * Thrown by `commitRef` when the tree names blobs the store holds neither in SQLite nor in R2.
 * `firstMissing` lists the lowest few missing digests; `missingCount` counts them all.
 */
export class RepoCommitMissingBlobs extends Error {
	override readonly name = "RepoCommitMissingBlobs"
	readonly treeId: string
	readonly missingCount: number
	readonly firstMissing: ReadonlyArray<string>
	constructor(treeId: string, missing: ReadonlyArray<string>) {
		const firstMissing = missing.slice(0, MISSING_BLOBS_LISTED)
		super(
			`Tree ${treeId} references ${missing.length} blobs missing from the store: ${firstMissing.join(", ")}${missing.length > firstMissing.length ? ", ..." : ""}`,
		)
		this.treeId = treeId
		this.missingCount = missing.length
		this.firstMissing = firstMissing
	}
}

/** Thrown by `commitRef` when the ref's head is not the parent the caller expected. */
export class RepoParentConflict extends Data.TaggedError("RepoParentConflict")<{
	readonly refName: string
	readonly expectedParentId: string | null
	readonly headCommitId: string | null
}> {
	override get message(): string {
		return `CAS conflict on ${this.refName}: expected parent ${this.expectedParentId}, actual ${this.headCommitId}`
	}
}

/** Thrown by `commitChanges` when an entry names a blob its ref neither holds nor was sent. */
export class RepoBlobOutOfScope extends Data.TaggedError("RepoBlobOutOfScope")<{
	readonly path: string
	readonly sha256: string
}> {
	override get message(): string {
		return `${this.path} names blob ${this.sha256}, which its ref neither holds nor was sent`
	}
}

/** A commit made on a ref, or why it was not made. */
export type CommitOutcome =
	| { readonly committed: true; readonly commit: CommitRecord; readonly durationMs: number }
	| {
			readonly committed: false
			readonly refused: "parent_conflict"
			readonly headCommitId: string | null
	  }
	| {
			readonly committed: false
			readonly refused: "blob_out_of_scope" | "too_large"
			readonly message: string
	  }

const isParentConflict = (error: unknown): error is RepoParentConflict =>
	Predicate.isTagged(error, "RepoParentConflict")

const isBlobOutOfScope = (error: unknown): error is RepoBlobOutOfScope =>
	Predicate.isTagged(error, "RepoBlobOutOfScope")

const isChangesTooLarge = (error: unknown): error is RepoChangesTooLarge =>
	Predicate.isTagged(error, "RepoChangesTooLarge")

/** Answers the refusals a caller acts on as values, so they survive a call between objects. */
export const commitOutcome = (
	commit: Promise<{ readonly commit: CommitRecord; readonly durationMs: number }>,
): Promise<CommitOutcome> =>
	commit.then(
		(made): CommitOutcome => ({ committed: true, ...made }),
		(error: unknown): CommitOutcome => {
			if (isParentConflict(error)) {
				return { committed: false, refused: "parent_conflict", headCommitId: error.headCommitId }
			}
			if (isBlobOutOfScope(error)) {
				return { committed: false, refused: "blob_out_of_scope", message: error.message }
			}
			if (isChangesTooLarge(error)) {
				return { committed: false, refused: "too_large", message: error.message }
			}
			throw error
		},
	)

/** Builds the tenant- and lineage-scoped R2 object key for a content-addressed blob. */
export const lineageBlobKey = (tenantId: string, lineageId: string, sha256: string): string =>
	`blobs/${tenantId}/${lineageId}/${sha256}`

/** Storage adapter used by `RepoStore` for durable blob persistence in R2. */
export interface RepoR2Port {
	readonly put: (key: string, bytes: Uint8Array) => Promise<void>
	/** Stores a body of `size` bytes whose SHA-256 is `sha256`, and rejects any other body. */
	readonly putStream: (
		key: string,
		body: ReadableStream<Uint8Array>,
		size: number,
		sha256: string,
	) => Promise<void>
	readonly get: (key: string) => Promise<Uint8Array | null>
	readonly deleteMany: (keys: ReadonlyArray<string>) => Promise<void>
}

const readAll = async (body: ReadableStream<Uint8Array>, size: number): Promise<Uint8Array> => {
	const bytes = new Uint8Array(size)
	let offset = 0
	const reader = body.getReader()
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}
			if (offset + value.byteLength > size) {
				await reader.cancel().catch(() => undefined)
				throw new Error(`Blob is longer than its declared ${size} bytes`)
			}
			bytes.set(value, offset)
			offset += value.byteLength
		}
	} finally {
		reader.releaseLock()
	}
	if (offset !== size) {
		throw new Error(`Blob is ${offset} bytes, not its declared ${size}`)
	}
	return bytes
}

/** A `putStream` for a store that takes whole bodies: reads the body, checks it, and puts it. */
export const putStreamBuffered =
	(put: RepoR2Port["put"]): RepoR2Port["putStream"] =>
	async (key, body, size, sha256) => {
		const bytes = await readAll(body, size)
		const computed = await sha256Hex(new Uint8Array(bytes))
		if (computed !== sha256) {
			throw new Error(`Blob SHA-256 mismatch: expected ${sha256}, computed ${computed}`)
		}
		await put(key, bytes)
	}

/** Single file entry stored inside a content-addressed repository tree. */
export interface TreeEntry {
	readonly path: string
	readonly sha256: string
	readonly size: number
	readonly mode: number
}

const FILE_TYPE_MASK = 0o17_0000
/** Whether a tree entry's mode marks a directory saved on its own. */
export const isDirectoryMode = (mode: number): boolean => (mode & FILE_TYPE_MASK) === 0o4_0000
/** Whether a tree entry's mode marks a symbolic link, whose blob is the link's target. */
export const isSymlinkMode = (mode: number): boolean => (mode & FILE_TYPE_MASK) === 0o12_0000
const isRegularFileMode = (mode: number): boolean => !isDirectoryMode(mode) && !isSymlinkMode(mode)

/** A blob of a ref's tree: its bytes, or the R2 key of one too large to hand over whole. */
export type RefBlob =
	| { readonly size: number; readonly bytes: Uint8Array }
	| { readonly size: number; readonly bytes: null; readonly key: string }

/** Where a commit stands against the save that opened a memory: after it, in its history, or before that history began. */
export type MemoryHistoryPlace = "newer" | "within" | "ended"

/** Immutable commit record linking a tree snapshot to its optional parent commit. */
export interface CommitRecord {
	readonly commitId: string
	readonly parentId: string | null
	readonly treeId: string
	readonly author: string
	readonly message: string
	readonly metadataJson: string
	readonly createdAt: number
}

/** Mutable named branch/ref record. */
export interface RefRecord {
	readonly refName: string
	readonly commitId: string
	readonly updatedAt: number
}

/** What a merge brings: the changes from `base` to `head`, both commits of the merged ref. */
export interface MergeBounds {
	readonly base: string | null
	readonly head: string | null
}

/** What a merge of one ref into another did. */
export interface RefMerge {
	/** The merge commit; null when no file changed. */
	readonly commit: CommitRecord | null
	readonly changed: ReadonlyArray<string>
	readonly conflicts: ReadonlyArray<MergeConflict>
}

// Where a commit's files came from, besides its parent.
const decodeCommitOrigin = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			restored_from: Schema.optionalKey(Schema.String),
			merged_from: Schema.optionalKey(Schema.String),
		}),
	),
)

/** Whether a path, below where a search starts, passes through a repository's git data, which a search skips. */
const holdsGitData = (path: string) => path.split("/").includes(".git")

/** Single matching line returned by `grepRef`. */
interface GrepMatch {
	readonly path: string
	readonly line: number
	readonly text: string
}

/** Bounded search result returned by `grepRef`, and whether the search was cut short. */
export interface GrepResult {
	readonly unavailable?: true
	readonly matches: ReadonlyArray<GrepMatch>
	readonly scannedFiles: number
	readonly scannedBytes: number
	readonly r2Fetches: number
	readonly truncated: boolean
}

/** A file, directory or symbolic link directly inside a directory of a tree. */
export interface DirectoryEntry {
	readonly name: string
	readonly type: "file" | "directory" | "symlink"
	readonly size: number | null
}

/** A page of a directory's entries by name, and the name to continue after. */
export interface DirectoryPage {
	readonly entries: ReadonlyArray<DirectoryEntry>
	readonly nextAfter: string | null
}

/** File-level change entry produced by diffing two commit trees. */
export interface DiffEntry {
	readonly path: string
	readonly status: "added" | "modified" | "deleted"
	readonly beforeSha256: string | null
	readonly afterSha256: string | null
	readonly beforeSize: number | null
	readonly afterSize: number | null
	readonly mode: number
}

/** Reachability garbage-collection statistics returned by `collectGarbage`. */
export interface GcReport {
	readonly liveRefs: number
	readonly liveCommits: number
	readonly deletedBlobs: number
	readonly deletedTrees: number
	readonly deletedCommits: number
}

/** Batch of file writes and deletions applied atomically to a ref as a new commit. */
export interface ApplyFileChangesInput {
	readonly refName: string
	readonly author: string
	readonly message: string
	readonly writes?: ReadonlyArray<{
		readonly path: string
		readonly bytes: Uint8Array
		readonly mode?: number
	}>
	readonly deletes?: ReadonlyArray<string>
	readonly metadata?: unknown
}

/** Result summary returned when draining the `r2_outbox` upload queue. */
export type OutboxFlushReport = SqlOutboxDrainResult

/** Runs an async worker over `items` with concurrency bounded by `MAX_R2_CONCURRENCY`. */
const runBoundedConcurrency = async <T, R>(
	items: ReadonlyArray<T>,
	limit: number,
	worker: (item: T) => Promise<R>,
): Promise<ReadonlyArray<R>> => {
	const concurrency = Math.max(1, Math.min(limit, MAX_R2_CONCURRENCY))
	const results = new Array<R>(items.length)
	let cursor = 0
	const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (cursor < items.length) {
			const index = cursor
			cursor += 1
			const item = items[index]
			if (item !== undefined) {
				results[index] = await worker(item)
			}
		}
	})
	await Promise.all(runners)
	return results
}

const normalizeTreePath = (raw: string): string => {
	const trimmed = raw.replace(/^\/+/, "").replace(/\/+$/, "")
	if (trimmed.length === 0 || trimmed.length > MAX_TREE_PATH_LENGTH || trimmed.includes("\0")) {
		throw new Error(`Invalid repository path: ${JSON.stringify(raw)}`)
	}
	const parts = trimmed.split("/")
	if (parts.some((part) => part === "" || part === "." || part === "..")) {
		throw new Error(`Path traversal not allowed in repository path: ${JSON.stringify(raw)}`)
	}
	return trimmed
}

const assertSha256 = (sha256: string): void => {
	if (!SHA256_RE.test(sha256)) {
		throw new Error(`Invalid SHA-256 hex digest: ${sha256}`)
	}
}

const decodeCommit = (row: SqlRow): CommitRecord => ({
	commitId: rowString(row, "commit_id"),
	parentId: rowNullableString(row, "parent_id"),
	treeId: rowString(row, "tree_id"),
	author: rowString(row, "author"),
	message: rowString(row, "message"),
	metadataJson: rowString(row, "metadata_json"),
	createdAt: rowNumber(row, "created_at"),
})

const decodeRef = (row: SqlRow): RefRecord => ({
	refName: rowString(row, "ref_name"),
	commitId: rowString(row, "commit_id"),
	updatedAt: rowNumber(row, "updated_at"),
})

const verifyCommitPreconditions = (
	input: {
		readonly refName: string
		readonly expectedParentId?: string | null
	},
	ref: RefRecord | null,
): string | null => {
	const head = ref === null || ref.commitId === "" ? null : ref.commitId
	if (input.expectedParentId !== undefined && input.expectedParentId !== head) {
		throw new RepoParentConflict({
			refName: input.refName,
			expectedParentId: input.expectedParentId,
			headCommitId: head,
		})
	}
	return head
}

/** The blobs of a tree: each one's size and how many of the tree's paths hold it. */
type TreeBlobs = Map<string, { readonly size: number; count: number }>

const countBlob = (blobs: TreeBlobs, entry: TreeEntry, by: 1 | -1): void => {
	const held = blobs.get(entry.sha256)
	if (held === undefined) {
		if (by === 1) {
			blobs.set(entry.sha256, { size: entry.size, count: 1 })
		}
		return
	}
	held.count += by
	if (held.count === 0) {
		blobs.delete(entry.sha256)
	}
}

const hashChunk = async (cut: CutChunk): Promise<ChunkRef & { readonly json: string }> => ({
	id: await sha256Hex(`chunk\0${cut.json}`),
	first: cut.first,
	count: cut.count,
	json: cut.json,
})

/** Constructs the SQLite + R2 repository store backing a single `RepoLineageDO`. */
export const makeRepoStore = (
	sql: DoSql,
	r2: RepoR2Port,
	options?: {
		readonly maxSqliteCacheBytes?: number
		readonly maxTreeRootBytes?: number
		readonly now?: () => number
	},
) => {
	const now = options?.now ?? Date.now
	const maxCacheBytes = options?.maxSqliteCacheBytes ?? DEFAULT_MAX_SQLITE_CACHE_BYTES
	const maxTreeRootBytes = options?.maxTreeRootBytes ?? MAX_TREE_ROOT_BYTES
	const migrationReport = applyMigrations(sql, REPO_MIGRATIONS, now())

	// In-DO async RW lock: mutators share access with zero overhead when GC is idle,
	// while GC acquires exclusive access so concurrent writes cannot race r2.deleteMany.
	let activeShared = 0
	let gcActive = false
	const sharedWaiters: Array<() => void> = []
	const gcWaiters: Array<() => void> = []

	const drainLockWaiters = (): void => {
		if (gcActive) {
			return
		}
		if (gcWaiters.length > 0) {
			if (activeShared === 0) {
				gcActive = true
				const nextGc = gcWaiters.shift()
				nextGc?.()
			}
			return
		}
		while (sharedWaiters.length > 0) {
			activeShared += 1
			const nextShared = sharedWaiters.shift()
			nextShared?.()
		}
	}

	let headTurn: Promise<unknown> = Promise.resolve()
	/**
	 * Runs work that moves a ref's head after the work before it, so a tree built from a head is
	 * committed on that head. The caller holds the shared lock.
	 */
	const withHeadTurn = <T>(work: () => Promise<T>): Promise<T> => {
		const next = headTurn.then(work)
		headTurn = next.catch(() => undefined)
		return next
	}

	const withSharedLock = async <T>(fn: () => Promise<T> | T): Promise<T> => {
		if (!gcActive && gcWaiters.length === 0) {
			activeShared += 1
		} else {
			await new Promise<void>((resolve) => {
				sharedWaiters.push(resolve)
			})
		}
		try {
			return await fn()
		} finally {
			activeShared -= 1
			drainLockWaiters()
		}
	}

	const withExclusiveGcLock = async <T>(fn: () => Promise<T>): Promise<T> => {
		if (!gcActive && activeShared === 0) {
			gcActive = true
		} else {
			await new Promise<void>((resolve) => {
				gcWaiters.push(resolve)
			})
		}
		try {
			return await fn()
		} finally {
			gcActive = false
			drainLockWaiters()
		}
	}

	const ensureLineage = (tenantId: string, lineageId: string) => {
		const existing = sqlOne(
			sql,
			"SELECT tenant_id, lineage_id, created_at FROM lineage_meta WHERE id = 1",
		)
		if (existing !== undefined) {
			return {
				tenantId: rowString(existing, "tenant_id"),
				lineageId: rowString(existing, "lineage_id"),
				createdAt: rowNumber(existing, "created_at"),
			}
		}
		const ts = now()
		sql.exec(
			"INSERT INTO lineage_meta (id, tenant_id, lineage_id, created_at) VALUES (1, ?, ?, ?)",
			tenantId,
			lineageId,
			ts,
		)
		return { tenantId, lineageId, createdAt: ts }
	}

	const getLineage = () => {
		const row = sqlOne(sql, "SELECT tenant_id, lineage_id FROM lineage_meta WHERE id = 1")
		if (row === undefined) {
			throw new Error("RepoLineageDO has not been initialized with tenant_id and lineage_id")
		}
		return {
			tenantId: rowString(row, "tenant_id"),
			lineageId: rowString(row, "lineage_id"),
		}
	}

	const sqliteCacheBytes = (): number => {
		const row = sqlOne(sql, "SELECT COALESCE(SUM(size), 0) AS total FROM blobs_cache")
		return row === undefined ? 0 : rowNumber(row, "total")
	}

	const pruneBlobCache = (budget = maxCacheBytes): number => {
		let total = sqliteCacheBytes()
		if (total <= budget) {
			return 0
		}
		let evicted = 0
		// Only evict blobs that are already safely synced to R2, looping until within budget.
		while (total > budget) {
			const candidates = sqlAll(
				sql,
				"SELECT c.sha256, c.size FROM blobs_cache c INNER JOIN blobs_index i ON i.sha256 = c.sha256 WHERE i.r2_synced = 1 ORDER BY c.last_accessed_at ASC, c.sha256 ASC LIMIT 500",
			)
			const toDelete: Array<string> = []
			for (const row of candidates) {
				if (total <= budget) {
					break
				}
				toDelete.push(rowString(row, "sha256"))
				total -= rowNumber(row, "size")
			}
			if (toDelete.length === 0) {
				break
			}
			for (let i = 0; i < toDelete.length; i += SQL_IN_CHUNK_SIZE) {
				const chunk = toDelete.slice(i, i + SQL_IN_CHUNK_SIZE)
				const placeholders = chunk.map(() => "?").join(", ")
				sql.exec(`DELETE FROM blobs_cache WHERE sha256 IN (${placeholders})`, ...chunk)
			}
			evicted += toDelete.length
		}
		return evicted
	}

	const putBlobUnlocked = async (
		bytes: Uint8Array,
		expectedSha256?: string,
	): Promise<{
		readonly sha256: string
		readonly size: number
		readonly deduplicated: boolean
		readonly queuedOutbox: boolean
	}> => {
		const sha256 = await sha256Hex(new Uint8Array(bytes))
		if (expectedSha256 !== undefined) {
			assertSha256(expectedSha256)
			if (expectedSha256 !== sha256) {
				throw new Error(`Blob SHA-256 mismatch: expected ${expectedSha256}, computed ${sha256}`)
			}
		}
		const existing = sqlOne(sql, "SELECT size, r2_synced FROM blobs_index WHERE sha256 = ?", sha256)
		if (existing !== undefined && rowNumber(existing, "r2_synced") === 1) {
			return {
				sha256,
				size: rowNumber(existing, "size"),
				deduplicated: true,
				queuedOutbox: false,
			}
		}
		const ts = now()
		const lineage = getLineage()
		// Large blobs (>256 KiB) stream directly to R2 and NEVER enter SQLite blobs_cache.
		if (bytes.byteLength > MAX_CACHED_BLOB_BYTES) {
			await r2.put(lineageBlobKey(lineage.tenantId, lineage.lineageId, sha256), bytes)
			sql.exec(
				"INSERT INTO blobs_index (sha256, size, r2_synced, created_at) VALUES (?, ?, 1, ?) ON CONFLICT(sha256) DO UPDATE SET r2_synced = 1",
				sha256,
				bytes.byteLength,
				ts,
			)
			sql.exec("DELETE FROM r2_outbox WHERE sha256 = ?", sha256)
			return {
				sha256,
				size: bytes.byteLength,
				deduplicated: existing !== undefined,
				queuedOutbox: false,
			}
		}

		// Small blobs (<=256 KiB) write synchronously to SQLite cache + outbox, then flush to R2.
		let queuedOutbox = false
		sql.transaction(() => {
			sql.exec(
				"INSERT INTO blobs_index (sha256, size, r2_synced, created_at) VALUES (?, ?, 0, ?) ON CONFLICT(sha256) DO NOTHING",
				sha256,
				bytes.byteLength,
				ts,
			)
			sql.exec(
				"INSERT INTO blobs_cache (sha256, bytes, size, last_accessed_at) VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET last_accessed_at = excluded.last_accessed_at",
				sha256,
				bytes,
				bytes.byteLength,
				ts,
			)
			const alreadyQueued =
				sqlOne(sql, "SELECT 1 AS queued FROM r2_outbox WHERE sha256 = ?", sha256) !== undefined
			if (!alreadyQueued) {
				sql.exec(
					"INSERT INTO r2_outbox (sha256, queued_at, attempts, next_attempt_at, last_error) VALUES (?, ?, 0, ?, NULL)",
					sha256,
					ts,
					ts,
				)
				queuedOutbox = true
			}
		})
		pruneBlobCache()
		return {
			sha256,
			size: bytes.byteLength,
			deduplicated: existing !== undefined,
			queuedOutbox,
		}
	}

	const putBlob = (bytes: Uint8Array, expectedSha256?: string) =>
		withSharedLock(() => putBlobUnlocked(bytes, expectedSha256))

	/**
	 * Stores a blob from a stream of `size` bytes. A blob over `MAX_CACHED_BLOB_BYTES` goes to R2
	 * without being held in memory, and R2 refuses a body that is not `size` bytes of `sha256`. A
	 * blob already stored is put again, so that a body is always checked against its name.
	 */
	const putBlobStreamUnlocked = async (
		sha256: string,
		size: number,
		body: ReadableStream<Uint8Array>,
	) => {
		assertSha256(sha256)
		if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BLOB_BYTES) {
			await body.cancel().catch(() => undefined)
			throw new Error(`Blob size ${size} is outside 0 to ${MAX_BLOB_BYTES} bytes`)
		}
		if (size <= MAX_CACHED_BLOB_BYTES) {
			return putBlobUnlocked(await readAll(body, size), sha256)
		}
		const existing = sqlOne(sql, "SELECT 1 AS present FROM blobs_index WHERE sha256 = ?", sha256)
		const lineage = getLineage()
		await r2.putStream(
			lineageBlobKey(lineage.tenantId, lineage.lineageId, sha256),
			body,
			size,
			sha256,
		)
		sql.exec(
			"INSERT INTO blobs_index (sha256, size, r2_synced, created_at) VALUES (?, ?, 1, ?) ON CONFLICT(sha256) DO UPDATE SET r2_synced = 1",
			sha256,
			size,
			now(),
		)
		return { sha256, size, deduplicated: existing !== undefined, queuedOutbox: false }
	}

	// A blob sent for a ref is granted to it until the ref's next commit, so that a commit names only
	// blobs its ref holds or was sent: a sibling ref's blobs stay out of its reach. A grant made again
	// moves to the end, past any commit already under way.
	const grantBlob = (refName: string, sha256: string): boolean =>
		sql.transaction(() => {
			const granted =
				sqlOne(
					sql,
					"SELECT 1 AS granted FROM blob_grants WHERE ref_name = ? AND sha256 = ?",
					refName,
					sha256,
				) !== undefined
			sql.exec("DELETE FROM blob_grants WHERE ref_name = ? AND sha256 = ?", refName, sha256)
			sql.exec("INSERT INTO blob_grants (ref_name, sha256) VALUES (?, ?)", refName, sha256)
			return granted
		})

	const lastGrantId = (): number =>
		rowNumber(
			sqlOne(sql, "SELECT COALESCE(MAX(grant_id), 0) AS grant_id FROM blob_grants") ?? {
				grant_id: 0,
			},
			"grant_id",
		)

	const grantedSize = (refName: string, sha256: string): number | undefined => {
		const row = sqlOne(
			sql,
			"SELECT i.size FROM blob_grants g INNER JOIN blobs_index i ON i.sha256 = g.sha256 WHERE g.ref_name = ? AND g.sha256 = ?",
			refName,
			sha256,
		)
		return row === undefined ? undefined : rowNumber(row, "size")
	}

	/** Stores a blob sent by the writer of `refName` and grants it to that ref. */
	const uploadBlob = (
		refName: string,
		sha256: string,
		size: number,
		body: Uint8Array | ReadableStream<Uint8Array>,
	) =>
		withSharedLock(async () => {
			const stored = ArrayBuffer.isView(body)
				? await putBlobUnlocked(body, sha256)
				: await putBlobStreamUnlocked(sha256, size, body)
			return { ...stored, alreadyGranted: grantBlob(refName, stored.sha256) }
		})

	const getBlob = async (
		sha256: string,
		onFetch?: () => void,
	): Promise<{ readonly bytes: Uint8Array; readonly fromR2: boolean } | null> => {
		assertSha256(sha256)
		const cached = sqlOne(sql, "SELECT bytes FROM blobs_cache WHERE sha256 = ?", sha256)
		if (cached !== undefined) {
			sql.exec("UPDATE blobs_cache SET last_accessed_at = ? WHERE sha256 = ?", now(), sha256)
			return { bytes: rowBytes(cached, "bytes"), fromR2: false }
		}
		const indexed = sqlOne(sql, "SELECT size FROM blobs_index WHERE sha256 = ?", sha256)
		if (indexed === undefined) {
			return null
		}
		const lineage = getLineage()
		onFetch?.()
		const fetched = await r2.get(lineageBlobKey(lineage.tenantId, lineage.lineageId, sha256))
		if (fetched === null) {
			return null
		}
		if (
			fetched.byteLength <= MAX_CACHED_BLOB_BYTES &&
			sqlOne(sql, "SELECT 1 AS present FROM blobs_index WHERE sha256 = ?", sha256) !== undefined
		) {
			sql.exec(
				"INSERT INTO blobs_cache (sha256, bytes, size, last_accessed_at) VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET last_accessed_at = excluded.last_accessed_at",
				sha256,
				fetched,
				fetched.byteLength,
				now(),
			)
			pruneBlobCache()
		}
		return { bytes: fetched, fromR2: true }
	}

	// A blob can be restored when its bytes are in SQLite or its upload to R2 has completed.
	const missingBlobs = (shas: Iterable<string>): ReadonlySet<string> => {
		const missing = new Set(shas)
		const unique = [...missing]
		for (let i = 0; i < unique.length; i += SQL_UNION_IN_CHUNK_SIZE) {
			const chunk = unique.slice(i, i + SQL_UNION_IN_CHUNK_SIZE)
			const placeholders = chunk.map(() => "?").join(", ")
			const rows = sqlAll(
				sql,
				`SELECT sha256 FROM blobs_cache WHERE sha256 IN (${placeholders}) UNION SELECT sha256 FROM blobs_index WHERE r2_synced = 1 AND sha256 IN (${placeholders})`,
				...chunk,
				...chunk,
			)
			for (const row of rows) {
				missing.delete(rowString(row, "sha256"))
			}
		}
		return missing
	}

	const hasBlobs = (shas: ReadonlyArray<string>): ReadonlyArray<string> => {
		for (const sha of shas) {
			assertSha256(sha)
		}
		const missing = missingBlobs(shas)
		return shas.filter((sha) => missing.has(sha))
	}

	const nextR2OutboxAttemptAt = (): number | null => {
		const row = sqlOne(sql, "SELECT MIN(next_attempt_at) AS next_attempt_at FROM r2_outbox")
		return row === undefined ? null : rowNullableNumber(row, "next_attempt_at")
	}

	const flushR2OutboxUnlocked = async (nowMs: number = now()): Promise<OutboxFlushReport> => {
		const lineage = getLineage()
		const uploadedShas = new Set<string>()
		const report = await drainSqlOutbox<{
			readonly sha256: string
			readonly queuedAt: number
			readonly dueAt: number
			readonly attempts: number
		}>({
			sql,
			nowMs,
			batchSize: MAX_R2_OUTBOX_BATCH,
			concurrency: MAX_R2_CONCURRENCY,
			selectDue: (dueBeforeMs, limit) =>
				sqlAll(
					sql,
					"SELECT sha256, queued_at, attempts, next_attempt_at FROM r2_outbox WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC, sha256 ASC LIMIT ?",
					dueBeforeMs,
					limit,
				).map((row) => ({
					sha256: rowString(row, "sha256"),
					queuedAt: rowNumber(row, "queued_at"),
					dueAt: rowNumber(row, "next_attempt_at"),
					attempts: rowNumber(row, "attempts"),
				})),
			claimRow: (item, claimUntilMs, claimId) => {
				sql.exec(
					"UPDATE r2_outbox SET next_attempt_at = ?, claim_id = ? WHERE sha256 = ?",
					claimUntilMs,
					claimId,
					item.sha256,
				)
			},
			deliver: async (item) => {
				const cached = sqlOne(sql, "SELECT bytes FROM blobs_cache WHERE sha256 = ?", item.sha256)
				if (cached === undefined) {
					return
				}
				await r2.put(
					lineageBlobKey(lineage.tenantId, lineage.lineageId, item.sha256),
					rowBytes(cached, "bytes"),
				)
				uploadedShas.add(item.sha256)
			},
			deleteRow: (item, claimId) =>
				sql.transaction(() => {
					const removed =
						sqlOne(
							sql,
							"DELETE FROM r2_outbox WHERE sha256 = ? AND claim_id = ? RETURNING 1",
							item.sha256,
							claimId,
						) !== undefined
					if (removed && uploadedShas.has(item.sha256)) {
						sql.exec("UPDATE blobs_index SET r2_synced = 1 WHERE sha256 = ?", item.sha256)
					}
					return removed
				}),
			recordFailure: (item, failure, claimId) =>
				sqlOne(
					sql,
					"UPDATE r2_outbox SET attempts = ?, next_attempt_at = ?, last_error = ?, claim_id = NULL WHERE sha256 = ? AND claim_id = ? RETURNING 1",
					failure.attempts,
					failure.nextAttemptAt,
					failure.lastError,
					item.sha256,
					claimId,
				) !== undefined,
			countRemaining: () => {
				const remainingRow = sqlOne(sql, "SELECT COUNT(*) AS count FROM r2_outbox")
				return remainingRow === undefined ? 0 : rowNumber(remainingRow, "count")
			},
		})
		pruneBlobCache()
		return report
	}

	const flushR2Outbox = (nowMs: number = now()): Promise<OutboxFlushReport> =>
		withSharedLock(() => flushR2OutboxUnlocked(nowMs))

	// --- Trees, Commits & Single-Writer CAS Ref Leases ---
	// A tree is a root row listing its chunks, each a row of entries in path order. Chunks are
	// stored under the hash of their entries, so trees that share entries share their chunks.
	// A chunk is stored before the root that lists it. One no root lists yet is safe from garbage
	// collection while the shared lock is held, and is collected later if no root comes to list it.
	const storeChunks = async (cuts: ReadonlyArray<CutChunk>): Promise<ReadonlyArray<ChunkRef>> => {
		const stored: Array<ChunkRef> = []
		for (const cut of cuts) {
			const chunk = await hashChunk(cut)
			sql.exec(
				"INSERT INTO tree_chunks (chunk_id, entries_json, entry_count, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(chunk_id) DO NOTHING",
				chunk.id,
				chunk.json,
				chunk.count,
				now(),
			)
			stored.push({ id: chunk.id, first: chunk.first, count: chunk.count })
		}
		return stored
	}

	const storeRoot = async (chunks: ReadonlyArray<ChunkRef>): Promise<string> => {
		const root = rootJson(chunks)
		const rootBytes = textEncoder.encode(root).byteLength
		const fileCount = chunks.reduce((sum, chunk) => sum + chunk.count, 0)
		if (rootBytes > maxTreeRootBytes) {
			throw new RepoTreeTooLarge(fileCount, rootBytes, maxTreeRootBytes)
		}
		const treeId = await sha256Hex(`tree\0${root}`)
		sql.exec(
			"INSERT INTO trees (tree_id, chunks_json, file_count, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(tree_id) DO NOTHING",
			treeId,
			root,
			fileCount,
			now(),
		)
		return treeId
	}

	const createTreeUnlocked = async (entries: ReadonlyArray<TreeEntry>): Promise<string> => {
		const normalized = entries
			.map((entry) => {
				assertSha256(entry.sha256)
				return {
					path: normalizeTreePath(entry.path),
					sha256: entry.sha256,
					size: entry.size,
					mode: entry.mode,
				}
			})
			.toSorted((a, b) => comparePaths(a.path, b.path))
		for (let i = 1; i < normalized.length; i += 1) {
			if (normalized[i]?.path === normalized[i - 1]?.path) {
				throw new Error(`Duplicate path in tree: ${normalized[i]?.path}`)
			}
		}
		return storeRoot(await storeChunks(cutChunks(normalized)))
	}

	const createTree = (entries: ReadonlyArray<TreeEntry>): Promise<string> =>
		withSharedLock(() => createTreeUnlocked(entries))

	const treeExists = (treeId: string): boolean =>
		sqlOne(sql, "SELECT 1 AS present FROM trees WHERE tree_id = ?", treeId) !== undefined

	const treeChunks = (treeId: string): ReadonlyArray<ChunkRef> | null => {
		const row = sqlOne(sql, "SELECT chunks_json FROM trees WHERE tree_id = ?", treeId)
		return row === undefined ? null : parseRoot(rowString(row, "chunks_json"))
	}

	const chunkJson = (chunkId: string): string => {
		const row = sqlOne(sql, "SELECT entries_json FROM tree_chunks WHERE chunk_id = ?", chunkId)
		if (row === undefined) {
			throw new Error(`Tree chunk ${chunkId} is missing`)
		}
		return rowString(row, "entries_json")
	}

	const getTree = (treeId: string): ReadonlyArray<TreeEntry> | null =>
		treeChunks(treeId)?.flatMap((chunk) => parseChunk(chunkJson(chunk.id))) ?? null

	/** The entries of a tree as one JSON array, a chunk at a time, or null for an unknown tree. */
	const treeJson = (treeId: string): Iterable<string> | null => {
		const chunks = treeChunks(treeId)
		if (chunks === null) {
			return null
		}
		return (function* () {
			yield "["
			for (const [index, chunk] of chunks.entries()) {
				const json = chunkJson(chunk.id)
				yield `${index === 0 ? "" : ","}${json.slice(1, -1)}`
			}
			yield "]"
		})()
	}

	const entryOfTree = (treeId: string, path: string): TreeEntry | undefined => {
		const chunks = treeChunks(treeId) ?? []
		const chunk = chunks[chunkIndexOf(chunks, path)]
		return chunk === undefined
			? undefined
			: parseChunk(chunkJson(chunk.id)).find((entry) => entry.path === path)
	}

	/**
	 * Stores the tree of `base` with `changes` applied, given in strictly ascending path order: an
	 * entry puts a path, null deletes it. Reads and stores only the chunks the changes reach, so the
	 * same entries make the same tree however they arrive. `touched` sees each path's entry before
	 * and after.
	 */
	const applyChangesToTree = async (
		base: ReadonlyArray<ChunkRef>,
		changes: AsyncIterable<TreeChange>,
		touched: (before: TreeEntry | undefined, after: TreeEntry | null) => void,
	): Promise<string> => {
		const chunker = makeChunker()
		const listed: Array<ChunkRef> = []
		const cut = async (finish: boolean) => {
			listed.push(...(await storeChunks(chunker.take(finish))))
		}
		const iterator = changes[Symbol.asyncIterator]()
		let previous: string | null = null
		const nextChange = async (): Promise<TreeChange | null> => {
			const step = await iterator.next()
			if (step.done === true) {
				return null
			}
			const path = normalizeTreePath(step.value.path)
			if (path !== step.value.path) {
				throw new Error(`Change path ${JSON.stringify(step.value.path)} is not normalized`)
			}
			if (previous !== null && comparePaths(previous, path) >= 0) {
				throw new Error(`Changes are not in strictly ascending path order at ${path}`)
			}
			previous = path
			return step.value
		}
		let change = await nextChange()
		for (let index = 0; index < base.length; index += 1) {
			const chunk = base[index]
			if (chunk === undefined) {
				break
			}
			const end = base[index + 1]?.first
			const reaches = (next: TreeChange | null): next is TreeChange =>
				next !== null && (end === undefined || comparePaths(next.path, end) < 0)
			if (!reaches(change) && !chunker.pending()) {
				listed.push(chunk)
				continue
			}
			const entries = parseChunk(chunkJson(chunk.id)).toSorted((a, b) =>
				comparePaths(a.path, b.path),
			)
			let at = 0
			const passEntriesBefore = (path: string | null) => {
				for (let entry = entries[at]; entry !== undefined; entry = entries[at]) {
					if (path !== null && comparePaths(entry.path, path) >= 0) {
						return
					}
					chunker.push(entry)
					at += 1
				}
			}
			while (reaches(change)) {
				const target: TreeChange = change
				passEntriesBefore(target.path)
				const replaced = entries[at]?.path === target.path ? entries[at] : undefined
				if (replaced !== undefined) {
					at += 1
				}
				touched(replaced, target.entry)
				if (target.entry !== null) {
					chunker.push(target.entry)
				}
				change = await nextChange()
			}
			passEntriesBefore(null)
			await cut(false)
		}
		while (change !== null) {
			touched(undefined, change.entry)
			if (change.entry !== null) {
				chunker.push(change.entry)
			}
			await cut(false)
			change = await nextChange()
		}
		await cut(true)
		return storeRoot(listed)
	}

	const missingBlobsOfTree = (entries: ReadonlyArray<TreeEntry>): ReadonlyArray<string> =>
		[...missingBlobs(entries.map((entry) => entry.sha256))].toSorted()

	const getCommit = (commitId: string): CommitRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT commit_id, parent_id, tree_id, author, message, metadata_json, created_at FROM commits WHERE commit_id = ?",
			commitId,
		)
		return row === undefined ? null : decodeCommit(row)
	}

	const getRef = (refName: string): RefRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT ref_name, commit_id, updated_at FROM refs WHERE ref_name = ?",
			refName,
		)
		return row === undefined ? null : decodeRef(row)
	}

	const listRefs = (): ReadonlyArray<RefRecord> =>
		sqlAll(sql, "SELECT ref_name, commit_id, updated_at FROM refs ORDER BY ref_name ASC").map(
			decodeRef,
		)

	// `blobsChecked` is for a caller that checked every blob the tree adds to its ref's head while
	// holding the shared lock, so that checking the whole tree again is not needed.
	const commitRefUnlocked = async (
		input: {
			readonly refName: string
			readonly treeId: string
			readonly author: string
			readonly message: string
			readonly metadata?: unknown
			readonly expectedParentId?: string | null
			readonly orphan?: boolean
		},
		blobsChecked = false,
	): Promise<{ readonly commit: CommitRecord; readonly durationMs: number }> => {
		const startedAt = now()
		if (!treeExists(input.treeId)) {
			throw new Error(`Unknown tree ${input.treeId}`)
		}
		let observedHead = verifyCommitPreconditions(input, getRef(input.refName))
		const metadataJson = JSON.stringify(input.metadata ?? {})

		for (;;) {
			const parentId = input.orphan === true ? null : observedHead
			const commitId = await sha256Hex(
				new TextEncoder().encode(
					JSON.stringify([
						parentId,
						input.treeId,
						input.author,
						input.message,
						metadataJson,
						startedAt,
					]),
				),
			)
			const outcome = sql.transaction(
				():
					| { readonly committed: true }
					| { readonly committed: false; readonly latestHead: string | null } => {
					// Re-verify tree existence and parent atomically across the sha256 await.
					if (!treeExists(input.treeId)) {
						throw new Error(`Unknown tree ${input.treeId}`)
					}
					const latestHead = verifyCommitPreconditions(input, getRef(input.refName))
					if (input.orphan !== true && latestHead !== observedHead) {
						return { committed: false, latestHead }
					}
					// Checked in the transaction that moves the ref, so no eviction or GC can run between.
					const missing = blobsChecked ? [] : missingBlobsOfTree(getTree(input.treeId) ?? [])
					if (missing.length > 0) {
						throw new RepoCommitMissingBlobs(input.treeId, missing)
					}
					sql.exec(
						"INSERT INTO commits (commit_id, parent_id, tree_id, author, message, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
						commitId,
						parentId,
						input.treeId,
						input.author,
						input.message,
						metadataJson,
						startedAt,
					)
					sql.exec(
						"INSERT INTO refs (ref_name, commit_id, lease_holder, lease_epoch, lease_expires_at, updated_at) VALUES (?, ?, NULL, 0, NULL, ?) ON CONFLICT(ref_name) DO UPDATE SET commit_id = excluded.commit_id, updated_at = excluded.updated_at",
						input.refName,
						commitId,
						startedAt,
					)
					return { committed: true }
				},
			)
			if (outcome.committed) {
				return {
					commit: {
						commitId,
						parentId,
						treeId: input.treeId,
						author: input.author,
						message: input.message,
						metadataJson,
						createdAt: startedAt,
					},
					durationMs: Math.max(0, now() - startedAt),
				}
			}
			observedHead = outcome.latestHead
		}
	}

	const commitRef = (input: {
		readonly refName: string
		readonly treeId: string
		readonly author: string
		readonly message: string
		readonly metadata?: unknown
		readonly expectedParentId?: string | null
		readonly orphan?: boolean
	}) => withSharedLock(() => withHeadTurn(() => commitRefUnlocked(input)))

	/**
	 * Commits `changes` on `refName` to the tree of its head, which must be `parentCommitId`. With
	 * `replace` the changes list the whole tree instead, and a null `parentCommitId` without a local save receipt commits over
	 * whatever the head is. Every entry put names a blob stored at its size that the head's tree
	 * holds or that was sent for the ref.
	 */
	const commitChanges = (input: {
		readonly refName: string
		readonly author: string
		readonly message: string
		readonly parentCommitId: string | null
		readonly replace: boolean
		readonly localSaveId?: string
		readonly changes: AsyncIterable<TreeChange>
	}) =>
		withSharedLock(async () => {
			const receipt =
				input.localSaveId === undefined ? undefined : { localSaveId: input.localSaveId }
			const expected =
				input.replace && input.parentCommitId === null && receipt === undefined
					? {}
					: { expectedParentId: input.parentCommitId }
			const head = verifyCommitPreconditions(
				{ refName: input.refName, ...expected },
				getRef(input.refName),
			)
			const headCommit = head === null ? null : getCommit(head)
			if (head !== null && headCommit === null) {
				throw new Error(`Unknown commit ${head}`)
			}
			const headTree = headCommit?.treeId ?? null
			const base = input.replace || headTree === null ? [] : (treeChunks(headTree) ?? [])
			const grantsBefore = lastGrantId()
			let headBlobs: TreeBlobs | undefined
			const blobsOfHead = (): TreeBlobs =>
				(headBlobs ??= headTree === null ? new Map() : blobsOfTree(headTree))
			const checked = async function* (): AsyncGenerator<TreeChange> {
				for await (const change of input.changes) {
					const entry = change.entry
					if (entry !== null) {
						assertSha256(entry.sha256)
						const size =
							grantedSize(input.refName, entry.sha256) ?? blobsOfHead().get(entry.sha256)?.size
						if (size === undefined) {
							throw new RepoBlobOutOfScope({ path: entry.path, sha256: entry.sha256 })
						}
						if (size !== entry.size) {
							throw new Error(
								`${entry.path} names blob ${entry.sha256} at ${entry.size} bytes, but it is ${size} bytes`,
							)
						}
					}
					yield change
				}
			}
			const removed: Array<TreeEntry> = []
			const added: Array<TreeEntry> = []
			const treeId = await applyChangesToTree(base, checked(), (before, after) => {
				if (input.replace) {
					return
				}
				if (before !== undefined) {
					removed.push(before)
				}
				if (after !== null) {
					added.push(after)
				}
			})
			const made = await withHeadTurn(() =>
				commitRefUnlocked(
					{
						refName: input.refName,
						treeId,
						author: input.author,
						message: input.message,
						metadata: receipt,
						...expected,
					},
					true,
				),
			)
			sql.exec(
				"DELETE FROM blob_grants WHERE ref_name = ? AND grant_id <= ?",
				input.refName,
				grantsBefore,
			)
			const carried = headTree === null ? undefined : treeBlobs.get(headTree)
			if (!input.replace && carried !== undefined && made.commit.parentId === head) {
				treeBlobs.delete(headTree ?? "")
				for (const entry of removed) {
					countBlob(carried, entry, -1)
				}
				for (const entry of added) {
					countBlob(carried, entry, 1)
				}
				cacheTreeBlobs(treeId, carried)
			}
			return made
		})

	const forkRef = (input: {
		readonly sourceCommitId: string
		readonly newRefName: string
		readonly ifMissing?: true
	}): RefRecord => {
		if (input.ifMissing) {
			const existing = getRef(input.newRefName)
			if (existing) {
				return existing
			}
		}
		if (input.sourceCommitId !== "" && getCommit(input.sourceCommitId) === null) {
			throw new Error(`Cannot fork unknown commit ${input.sourceCommitId}`)
		}
		const ts = now()
		sql.exec(
			"INSERT INTO refs (ref_name, commit_id, lease_holder, lease_epoch, lease_expires_at, updated_at) VALUES (?, ?, NULL, 0, NULL, ?) ON CONFLICT(ref_name) DO UPDATE SET commit_id = excluded.commit_id, updated_at = excluded.updated_at",
			input.newRefName,
			input.sourceCommitId,
			ts,
		)
		const forked = getRef(input.newRefName)
		if (forked === null) {
			throw new Error(`Failed to materialize forked ref ${input.newRefName}`)
		}
		return forked
	}

	const deleteRef = (refName: string): boolean => {
		const existed = getRef(refName) !== null
		if (existed) {
			sql.exec("DELETE FROM refs WHERE ref_name = ?", refName)
		}
		sql.exec("DELETE FROM blob_grants WHERE ref_name = ?", refName)
		return existed
	}

	/** A ref's commits, newest first, from its head or from the parent of `beforeCommitId`. */
	const listCommitHistory = (
		refName: string,
		limit = 50,
		beforeCommitId?: string,
	): ReadonlyArray<CommitRecord> => {
		const ref = getRef(refName)
		if (ref === null || ref.commitId === "") {
			return []
		}
		const history: Array<CommitRecord> = []
		let cursor: string | null =
			beforeCommitId === undefined ? ref.commitId : (getCommit(beforeCommitId)?.parentId ?? null)
		while (cursor !== null && history.length < limit) {
			const commit = getCommit(cursor)
			if (commit === null) {
				break
			}
			history.push(commit)
			cursor = commit.parentId
		}
		return history
	}

	/**
	 * Where a commit stands in the history of the memory at `path` created at `since`: `newer` than the
	 * last save made by then, `within` the history up to that save, or `ended`, when a deletion lies
	 * between the two.
	 */
	const placeInMemoryHistory = (
		path: string,
		since: number,
		commitId: string,
	): MemoryHistoryPlace => {
		const touches =
			"(trim(json_extract(metadata_json, '$.memory_path'), '/') = trim(?, '/') OR message = 'delete /' || trim(?, '/'))"
		const deletes = "substr(message, 1, 7) = 'delete '"
		const row = sqlOne(
			sql,
			`WITH asked AS (SELECT rowid AS place FROM commits WHERE commit_id = ?),
			opening AS (SELECT max(rowid) AS place FROM commits WHERE created_at <= ? AND NOT ${deletes} AND ${touches})
			SELECT asked.place <= opening.place AS reached, EXISTS (
				SELECT 1 FROM commits WHERE rowid >= asked.place AND rowid < opening.place AND ${deletes} AND ${touches}
			) AS ended FROM asked, opening`,
			commitId,
			since,
			path,
			path,
			path,
			path,
		)
		if (row === undefined || row["reached"] !== 1) {
			return "newer"
		}
		return row["ended"] === 1 ? "ended" : "within"
	}

	// --- Direct 0-VM File Tools ---
	const entriesOfRef = (refName: string): ReadonlyArray<TreeEntry> => {
		const ref = getRef(refName)
		if (ref === null || ref.commitId === "") {
			return []
		}
		const commit = getCommit(ref.commitId)
		if (commit === null) {
			return []
		}
		return getTree(commit.treeId) ?? []
	}

	// The blobs of the trees last asked about, so that reading every file of a ref costs one read of
	// its tree. A commit made from a cached tree carries its changes over to the new tree, so a ref's
	// head stays cached as it moves. A tree never changes under its id.
	const treeBlobs = new Map<string, TreeBlobs>()

	const cacheTreeBlobs = (treeId: string, blobs: TreeBlobs): TreeBlobs => {
		treeBlobs.delete(treeId)
		treeBlobs.set(treeId, blobs)
		let held = 0
		for (const cached of treeBlobs.values()) {
			held += cached.size
		}
		for (const [oldest, cached] of treeBlobs) {
			if (held <= MAX_CACHED_TREE_BLOBS || oldest === treeId) {
				break
			}
			treeBlobs.delete(oldest)
			held -= cached.size
		}
		return blobs
	}

	const blobsOfTree = (treeId: string): TreeBlobs => {
		const cached = treeBlobs.get(treeId)
		if (cached !== undefined) {
			return cacheTreeBlobs(treeId, cached)
		}
		const blobs: TreeBlobs = new Map()
		for (const chunk of treeChunks(treeId) ?? []) {
			for (const entry of parseChunk(chunkJson(chunk.id))) {
				countBlob(blobs, entry, 1)
			}
		}
		return cacheTreeBlobs(treeId, blobs)
	}

	const headTreeOf = (refName: string): string | null => {
		const ref = getRef(refName)
		const commit = ref === null || ref.commitId === "" ? null : getCommit(ref.commitId)
		return commit?.treeId ?? null
	}

	/**
	 * A blob of the tree at a ref's head, or null when the tree does not hold it. A blob over
	 * `MAX_CACHED_BLOB_BYTES` comes without bytes: the caller reads it from R2 under `key`.
	 */
	const getRefBlob = async (refName: string, sha256: string): Promise<RefBlob | null> => {
		assertSha256(sha256)
		const treeId = headTreeOf(refName)
		const size = treeId === null ? undefined : blobsOfTree(treeId).get(sha256)?.size
		if (size === undefined) {
			return null
		}
		if (size > MAX_CACHED_BLOB_BYTES) {
			const lineage = getLineage()
			return sqlOne(sql, "SELECT 1 AS present FROM blobs_index WHERE sha256 = ?", sha256) ===
				undefined
				? null
				: {
						size,
						bytes: null,
						key: lineageBlobKey(lineage.tenantId, lineage.lineageId, sha256),
					}
		}
		const blob = await getBlob(sha256)
		return blob === null ? null : { size, bytes: blob.bytes }
	}

	/** Of `shas`, those a commit of `refName` may not name until they are sent for it. */
	const unsentBlobs = (refName: string, shas: ReadonlyArray<string>): ReadonlyArray<string> => {
		for (const sha of shas) {
			assertSha256(sha)
		}
		const treeId = headTreeOf(refName)
		const held = treeId === null ? undefined : blobsOfTree(treeId)
		return shas.filter((sha) => held?.has(sha) !== true && grantedSize(refName, sha) === undefined)
	}

	/** The ref's head, or the commit `at` when it is in the ref's history; null otherwise. */
	const commitOfRef = (refName: string, at?: string): CommitRecord | null => {
		const ref = getRef(refName)
		let cursor = ref === null || ref.commitId === "" ? null : ref.commitId
		while (cursor !== null) {
			const commit = getCommit(cursor)
			if (commit === null || at === undefined || commit.commitId === at) {
				return commit
			}
			cursor = commit.parentId
		}
		return null
	}

	const readFileAtRef = async (
		refName: string,
		rawPath: string,
		at?: string,
	): Promise<{ readonly entry: TreeEntry; readonly bytes: Uint8Array } | null> => {
		const path = normalizeTreePath(rawPath)
		const commit = commitOfRef(refName, at)
		const entry = commit === null ? undefined : entryOfTree(commit.treeId, path)
		if (entry === undefined) {
			return null
		}
		const blob = await getBlob(entry.sha256)
		return blob === null ? null : { entry, bytes: blob.bytes }
	}

	const applyFileChangesUnlocked = async (input: ApplyFileChangesInput) => {
		const deleted = (input.deletes ?? []).map(normalizeTreePath)
		const written: Array<TreeEntry> = []
		let queuedOutbox = false
		for (const write of input.writes ?? []) {
			const path = normalizeTreePath(write.path)
			const stored = await putBlobUnlocked(write.bytes)
			if (stored.queuedOutbox) {
				queuedOutbox = true
			}
			written.push({
				path,
				sha256: stored.sha256,
				size: stored.size,
				mode: write.mode ?? 0o644,
			})
		}
		return withHeadTurn(async () => {
			const files = new Map(entriesOfRef(input.refName).map((entry) => [entry.path, entry]))
			for (const path of deleted) {
				files.delete(path)
			}
			for (const entry of written) {
				files.set(entry.path, entry)
			}
			const committed = await commitRefUnlocked({
				refName: input.refName,
				treeId: await createTreeUnlocked([...files.values()]),
				author: input.author,
				message: input.message,
				...(input.metadata === undefined ? {} : { metadata: input.metadata }),
			})
			return { ...committed, queuedOutbox }
		})
	}

	const applyFileChanges = (input: ApplyFileChangesInput) =>
		withSharedLock(() => applyFileChangesUnlocked(input))

	const chunksOfCommit = (commitId: string | null): ReadonlyArray<ChunkRef> => {
		const commit = commitId === null ? null : getCommit(commitId)
		return commit === null ? [] : (treeChunks(commit.treeId) ?? [])
	}

	/** The files of `chunks` outside the ones `other` holds too, whose files are the same in both. */
	const filesOnlyIn = (
		chunks: ReadonlyArray<ChunkRef>,
		other: ReadonlyArray<ChunkRef>,
	): Map<string, TreeEntry> => {
		const shared = new Set(other.map(({ id }) => id))
		return new Map(
			chunks.flatMap(({ id }) =>
				shared.has(id)
					? []
					: parseChunk(chunkJson(id)).flatMap((entry) =>
							isDirectoryMode(entry.mode) ? [] : [[entry.path, entry] as const],
						),
			),
		)
	}

	const diffCommits = (
		fromCommitId: string | null,
		toCommitId: string,
	): ReadonlyArray<DiffEntry> => {
		const from = chunksOfCommit(fromCommitId)
		const to = chunksOfCommit(toCommitId)
		const before = filesOnlyIn(from, to)
		const after = filesOnlyIn(to, from)
		const paths = [...new Set([...before.keys(), ...after.keys()])].toSorted()
		const diffs: Array<DiffEntry> = []
		for (const path of paths) {
			const b = before.get(path)
			const a = after.get(path)
			if (b?.sha256 === a?.sha256) {
				continue
			}
			diffs.push({
				path,
				status: b === undefined ? "added" : a === undefined ? "deleted" : "modified",
				beforeSha256: b?.sha256 ?? null,
				afterSha256: a?.sha256 ?? null,
				beforeSize: b?.size ?? null,
				afterSize: a?.size ?? null,
				mode: (a ?? b)?.mode ?? 0,
			})
		}
		return diffs
	}

	/**
	 * Commits the tree of an earlier commit of a ref as the ref's new head, so the history keeps
	 * what the restore replaced. Null when the commit is not within the ref's last
	 * `MAX_RESTORE_HISTORY` commits.
	 */
	const restoreCommit = (input: {
		readonly refName: string
		readonly targetCommitId: string
		readonly author: string
	}): Promise<CommitRecord | null> =>
		withSharedLock(async () => {
			const history = listCommitHistory(input.refName, MAX_RESTORE_HISTORY)
			const target = history.find((commit) => commit.commitId === input.targetCommitId)
			if (target === undefined) {
				return null
			}
			if (history[0] === target) {
				return target
			}
			const restored = await withHeadTurn(() =>
				commitRefUnlocked({
					refName: input.refName,
					treeId: target.treeId,
					author: input.author,
					message: `restore ${input.targetCommitId.slice(0, 12)}`,
					metadata: { restored_from: input.targetCommitId },
				}),
			)
			return restored.commit
		})

	/**
	 * The commits whose changes the ref's files hold, newest first. A restore goes on from the commit
	 * it put back, so the commits it undid are left out.
	 */
	const filesHistory = (
		refName: string,
	): ReadonlyMap<string, { readonly mergedFrom: string | undefined }> => {
		const history = new Map<string, { readonly mergedFrom: string | undefined }>()
		let cursor = getRef(refName)?.commitId ?? null
		while (cursor !== null && cursor !== "" && !history.has(cursor)) {
			const commit = getCommit(cursor)
			if (commit === null) {
				break
			}
			const origin = Option.getOrUndefined(decodeCommitOrigin(commit.metadataJson))
			history.set(cursor, { mergedFrom: origin?.merged_from })
			cursor = origin?.restored_from ?? commit.parentId
		}
		return history
	}

	/** The newest commit of `sourceRef` whose changes `refName` holds already, and its head. */
	const mergeBounds = (refName: string, sourceRef: string): MergeBounds => {
		const held = new Set(
			[...filesHistory(refName)].flatMap(([commitId, { mergedFrom }]) =>
				mergedFrom === undefined ? [commitId] : [commitId, mergedFrom],
			),
		)
		const source = [...filesHistory(sourceRef).keys()]
		return { base: source.find((commitId) => held.has(commitId)) ?? null, head: source[0] ?? null }
	}

	/** Merges what `sourceRef` changed since `mergeBounds` into `refName`, as one commit. */
	const mergeRef = (input: {
		readonly refName: string
		readonly sourceRef: string
		readonly label: string
		readonly author: string
		readonly message: string
	}): Promise<RefMerge> =>
		withSharedLock(async () => {
			const { base, head } = mergeBounds(input.refName, input.sourceRef)
			if (head === null) {
				return { commit: null, changed: [], conflicts: [] }
			}
			const from = chunksOfCommit(base)
			const to = chunksOfCommit(head)
			const ours = commitOfRef(input.refName)
			const merged = await mergeTrees({
				files: new Map(entriesOfRef(input.refName).map((entry) => [entry.path, entry])),
				before: filesOnlyIn(from, to),
				after: filesOnlyIn(to, from),
				label: input.label,
				isDirectory: (entry) => isDirectoryMode(entry.mode),
				read: async (entry) =>
					isRegularFileMode(entry.mode) && entry.size <= MAX_CACHED_BLOB_BYTES
						? textOf((await getBlob(entry.sha256))?.bytes ?? null)
						: null,
				write: (text) => putBlobUnlocked(textEncoder.encode(text)),
			})
			const { changed, conflicts } = merged
			if (changed.length === 0 && conflicts.every(({ incoming }) => incoming === undefined)) {
				return { commit: null, changed, conflicts }
			}
			const { commit } = await commitRefUnlocked({
				refName: input.refName,
				treeId: await createTreeUnlocked([...merged.files.values()]),
				author: input.author,
				message: input.message,
				metadata: { merged_from: head },
				expectedParentId: ours?.commitId ?? null,
			})
			return { commit, changed, conflicts }
		})

	/**
	 * Bounded search of a ref's files for lines holding `query`, with no machine. Caps blob fetches
	 * from R2, bytes scanned and matches, and says when a search was cut short.
	 */
	const grepRef = async (input: {
		readonly refName: string
		readonly query: string
		readonly pathPrefix?: string
		readonly maxR2Fetches?: number
		readonly maxMatches?: number
	}): Promise<GrepResult> => {
		const maxR2Fetches = input.maxR2Fetches ?? DEFAULT_GREP_MAX_R2_FETCHES
		const maxMatches = input.maxMatches ?? DEFAULT_GREP_MAX_MATCHES
		const prefix = input.pathPrefix === undefined ? "" : normalizeTreePath(input.pathPrefix)
		const entries = entriesOfRef(input.refName).filter(
			(entry) =>
				isRegularFileMode(entry.mode) &&
				(prefix === "" || entry.path === prefix || entry.path.startsWith(`${prefix}/`)) &&
				!holdsGitData(prefix === "" ? entry.path : entry.path.slice(prefix.length)),
		)

		const matches: Array<GrepMatch> = []
		let scannedFiles = 0
		let scannedBytes = 0
		let r2Fetches = 0
		let truncated = false
		const decoder = new TextDecoder()

		for (const entry of entries) {
			if (matches.length >= maxMatches || scannedBytes + entry.size > DEFAULT_GREP_MAX_SCAN_BYTES) {
				truncated = true
				break
			}
			const isCached =
				sqlOne(sql, "SELECT sha256 FROM blobs_cache WHERE sha256 = ?", entry.sha256) !== undefined
			if (!isCached && r2Fetches >= maxR2Fetches) {
				truncated = true
				break
			}
			const loaded = await getBlob(entry.sha256, () => {
				r2Fetches += 1
			})
			if (loaded === null) {
				return {
					matches: [],
					scannedFiles,
					scannedBytes,
					r2Fetches,
					truncated: true,
					unavailable: true,
				}
			}
			scannedFiles += 1
			scannedBytes += loaded.bytes.byteLength
			// Skip binary files containing NUL bytes.
			if (loaded.bytes.includes(0)) {
				continue
			}
			const lines = decoder.decode(loaded.bytes).split("\n")
			if (lines.at(-1) === "") {
				lines.pop()
			}
			for (let i = 0; i < lines.length; i += 1) {
				if (matches.length >= maxMatches) {
					truncated = true
					break
				}
				const lineText = lines[i] ?? ""
				if (lineText.includes(input.query)) {
					matches.push({ path: entry.path, line: i + 1, text: lineText.slice(0, 500) })
				}
			}
		}

		return { matches, scannedFiles, scannedBytes, r2Fetches, truncated }
	}

	/** The entry a ref's head holds at a path, or null. */
	const entryAtRef = (refName: string, rawPath: string, at?: string): TreeEntry | null => {
		const treeId =
			at === undefined ? headTreeOf(refName) : (commitOfRef(refName, at)?.treeId ?? null)
		return treeId === null ? null : (entryOfTree(treeId, normalizeTreePath(rawPath)) ?? null)
	}

	/**
	 * The files and directories directly inside a directory of a ref's head, by name, after `after`.
	 * The root is the empty path. Null when the head holds no such directory.
	 */
	const listDirectoryAtRef = (input: {
		readonly refName: string
		readonly path: string
		readonly after?: string
		readonly limit: number
	}): DirectoryPage | null => {
		const directory = input.path === "" ? "" : normalizeTreePath(input.path)
		const prefix = directory === "" ? "" : `${directory}/`
		const treeId = headTreeOf(input.refName)
		const own = treeId === null || directory === "" ? undefined : entryOfTree(treeId, directory)
		if (own !== undefined && !isDirectoryMode(own.mode)) {
			return null
		}
		const children = new Map<string, DirectoryEntry>()
		let found = directory === "" || own !== undefined
		const chunks = treeId === null ? [] : (treeChunks(treeId) ?? [])
		for (let index = chunkIndexOf(chunks, prefix); index < chunks.length;) {
			// The first path past the last directory seen, so the chunks that only hold its contents are not read.
			let past = ""
			let ended = false
			for (const entry of parseChunk(chunkJson(chunks[index]?.id ?? ""))) {
				if (!entry.path.startsWith(prefix)) {
					ended = comparePaths(entry.path, prefix) > 0
					if (ended) {
						break
					}
					continue
				}
				found = true
				const rest = entry.path.slice(prefix.length)
				const slash = rest.indexOf("/")
				const name = slash === -1 ? rest : rest.slice(0, slash)
				if (slash !== -1 || isDirectoryMode(entry.mode)) {
					children.set(name, { name, type: "directory", size: null })
				} else {
					children.set(name, {
						name,
						type: isRegularFileMode(entry.mode) ? "file" : "symlink",
						size: entry.size,
					})
				}
				past = slash === -1 ? "" : `${prefix}${name}0`
			}
			if (ended) {
				break
			}
			index = Math.max(index + 1, past === "" ? 0 : chunkIndexOf(chunks, past))
		}
		if (!found) {
			return null
		}
		const names = [...children.keys()]
			.filter((name) => input.after === undefined || name > input.after)
			.toSorted()
		const page = names.slice(0, input.limit)
		return {
			entries: page.flatMap((name) => children.get(name) ?? []),
			nextAfter: names.length > page.length ? (page.at(-1) ?? null) : null,
		}
	}

	// --- Exact Single-DO Reachability Garbage Collection ---
	const collectGarbageUnlocked = async (): Promise<GcReport> => {
		const refs = listRefs()
		const liveCommits = new Set<string>()
		const liveTrees = new Set<string>()
		const liveChunks = new Set<string>()
		const liveBlobs = new Set<string>()

		for (const ref of refs) {
			let cursor: string | null = ref.commitId === "" ? null : ref.commitId
			while (cursor !== null && !liveCommits.has(cursor)) {
				const commit = getCommit(cursor)
				if (commit === null) {
					break
				}
				liveCommits.add(commit.commitId)
				if (!liveTrees.has(commit.treeId)) {
					liveTrees.add(commit.treeId)
					for (const chunk of treeChunks(commit.treeId) ?? []) {
						if (!liveChunks.has(chunk.id)) {
							liveChunks.add(chunk.id)
							for (const entry of parseChunk(chunkJson(chunk.id))) {
								liveBlobs.add(entry.sha256)
							}
						}
					}
				}
				cursor = commit.parentId
			}
		}
		for (const row of sqlAll(sql, "SELECT sha256 FROM blob_grants")) {
			liveBlobs.add(rowString(row, "sha256"))
		}

		const deadBlobs = sqlAll(sql, "SELECT sha256 FROM blobs_index")
			.map((row) => rowString(row, "sha256"))
			.filter((sha) => !liveBlobs.has(sha))
		const deadTrees = sqlAll(sql, "SELECT tree_id FROM trees")
			.map((row) => rowString(row, "tree_id"))
			.filter((id) => !liveTrees.has(id))
		const deadChunks = sqlAll(sql, "SELECT chunk_id FROM tree_chunks")
			.map((row) => rowString(row, "chunk_id"))
			.filter((id) => !liveChunks.has(id))
		const deadCommits = sqlAll(sql, "SELECT commit_id FROM commits")
			.map((row) => rowString(row, "commit_id"))
			.filter((id) => !liveCommits.has(id))

		// The index rows go last: until then they name what is still to be deleted from R2, and no
		// longer call it stored, so a write after a cut stores it again.
		sql.transaction(() => {
			for (const sha of deadBlobs) {
				sql.exec("DELETE FROM r2_outbox WHERE sha256 = ?", sha)
				sql.exec("DELETE FROM blobs_cache WHERE sha256 = ?", sha)
				sql.exec("UPDATE blobs_index SET r2_synced = 0 WHERE sha256 = ?", sha)
			}
			for (const id of deadTrees) {
				sql.exec("DELETE FROM trees WHERE tree_id = ?", id)
			}
			for (const id of deadChunks) {
				sql.exec("DELETE FROM tree_chunks WHERE chunk_id = ?", id)
			}
			for (const id of deadCommits) {
				sql.exec("DELETE FROM commits WHERE commit_id = ?", id)
			}
		})
		// Delete unreachable R2 blobs in bounded chunks (<=6 concurrent requests).
		if (deadBlobs.length > 0) {
			const lineage = getLineage()
			const chunks: Array<ReadonlyArray<string>> = []
			for (let i = 0; i < deadBlobs.length; i += 100) {
				chunks.push(
					deadBlobs
						.slice(i, i + 100)
						.map((sha) => lineageBlobKey(lineage.tenantId, lineage.lineageId, sha)),
				)
			}
			await runBoundedConcurrency(chunks, MAX_R2_CONCURRENCY, (keys) => r2.deleteMany(keys))
		}

		sql.transaction(() => {
			for (const sha of deadBlobs) {
				// a read during the deletes above may have cached it again
				sql.exec("DELETE FROM blobs_cache WHERE sha256 = ?", sha)
				sql.exec("DELETE FROM blobs_index WHERE sha256 = ?", sha)
			}
		})

		return {
			liveRefs: refs.length,
			liveCommits: liveCommits.size,
			deletedBlobs: deadBlobs.length,
			deletedTrees: deadTrees.length,
			deletedCommits: deadCommits.length,
		}
	}

	const collectGarbage = (): Promise<GcReport> =>
		withExclusiveGcLock(() => collectGarbageUnlocked())

	const deleteRefsAndGc = (refs: ReadonlyArray<string>): Promise<GcReport> =>
		withExclusiveGcLock(async () => {
			if (refs.length > 0) {
				sql.transaction(() => {
					for (const refName of refs) {
						deleteRef(refName)
					}
				})
			}
			return collectGarbageUnlocked()
		})

	return {
		migrationReport,
		ensureLineage,
		sqliteCacheBytes,
		pruneBlobCache,
		putBlob,
		uploadBlob,
		unsentBlobs,
		getBlob: (sha256: string) => getBlob(sha256),
		getRefBlob,
		hasBlobs,
		nextR2OutboxAttemptAt,
		flushR2Outbox,
		createTree,
		getTree,
		treeJson,
		getCommit,
		getRef,
		listRefs,
		commitRef,
		commitChanges,
		forkRef,
		deleteRef,
		listCommitHistory,
		entriesOfRef,
		readFileAtRef,
		applyFileChanges,
		diffCommits,
		restoreCommit,
		placeInMemoryHistory,
		mergeBounds,
		mergeRef,
		grepRef,
		entryAtRef,
		listDirectoryAtRef,
		collectGarbage,
		deleteRefsAndGc,
		withMutationGate: withSharedLock,
	}
}

/** Instance type of a `RepoLineageDO` repository store. */
export type RepoStore = ReturnType<typeof makeRepoStore>

/** The entries of a tree in `store` as one JSON array, read a chunk at a time. */
export const readTreeOf = (store: RepoStore, treeId: string): Stream.Stream<Uint8Array> =>
	Stream.suspend(() => {
		const pieces = store.treeJson(treeId)
		return pieces === null
			? Stream.die(new Error(`Unknown tree ${treeId}`))
			: Stream.encodeText(Stream.fromIterable(pieces))
	})
