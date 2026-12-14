import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { OUTBOX_FLUSH_JOB_ID, makeRepoLineageController } from "../src/Repo/RepoLineage.do.ts"
import {
	MAX_CACHED_BLOB_BYTES,
	MAX_R2_CONCURRENCY,
	MAX_TREE_PATH_LENGTH,
	MAX_TREE_ROOT_BYTES,
	RepoCommitMissingBlobs,
	RepoParentConflict,
	RepoTreeTooLarge,
	environmentSeedDepCacheKey,
	lineageBlobKey,
	makeRepoStore,
	putStreamBuffered,
	sessionDepCacheKey,
	sha256BytesHex,
} from "../src/Repo/RepoStore.ts"
import type { RepoR2Port } from "../src/Repo/RepoStore.ts"
import { makeMemoryR2 as memoryR2Port } from "../src/Repo/RepoClientMemory.ts"
import { REPO_MIGRATIONS } from "../src/Repo/RepoMigrations.ts"
import { applyMigrations, assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
import { rowNumber, sqlOne } from "../src/Sqlite/SqlStorage.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const makeMemoryR2 = () => {
	const objects = new Map<string, Uint8Array>()
	let inFlight = 0
	let peakConcurrency = 0
	let failNextPuts = 0

	const track = async <T>(fn: () => Promise<T>): Promise<T> => {
		inFlight += 1
		peakConcurrency = Math.max(peakConcurrency, inFlight)
		try {
			await Promise.resolve()
			return await fn()
		} finally {
			inFlight -= 1
		}
	}

	const put: RepoR2Port["put"] = (key, bytes) =>
		track(async () => {
			if (failNextPuts > 0) {
				failNextPuts -= 1
				throw new Error("R2 transient error")
			}
			objects.set(key, Uint8Array.from(bytes))
		})
	const port: RepoR2Port = {
		put,
		putStream: putStreamBuffered(put),
		get: (key) => track(async () => objects.get(key) ?? null),
		deleteMany: (keys) =>
			track(async () => {
				for (const key of keys) {
					objects.delete(key)
				}
			}),
	}

	return {
		port,
		objects,
		peakConcurrency: () => peakConcurrency,
		setFailNextPuts: (count: number) => {
			failNextPuts = count
		},
	}
}

describe("RepoLineageDO SQLite + R2 content-addressed store", () => {
	it("enforces monotonic migrations and lineage/cache R2 key separation", () => {
		expect(() => assertMonotonicMigrations(REPO_MIGRATIONS)).not.toThrow()
		expect(lineageBlobKey("t1", "lin_1", "a".repeat(64))).toBe(`blobs/t1/lin_1/${"a".repeat(64)}`)
		expect(sessionDepCacheKey("t1", "sess_1")).toBe("dep-cache/t1/sessions/sess_1.tar.gz")
		expect(
			environmentSeedDepCacheKey({
				tenantId: "t1",
				environmentId: "env_1",
				imageDigest: "sha256_abc",
				arch: "amd64",
				lockfileHash: "deadbeef",
			}),
		).toBe("dep-cache/t1/seeds/env_1/sha256_abc/amd64/deadbeef.tar.gz")
	})

	it("enforces CAS ref leases, flushes R2 outbox with <=6 concurrency, and recovers from R2 errors", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		let clock = 10_000
		try {
			const store = makeRepoStore(sql, r2.port, { now: () => clock })
			store.ensureLineage("t_acme", "lin_root")

			// Queue 20 small blobs -> flush with 2 initial failures, then retry cleanly.
			const shas: Array<string> = []
			for (let i = 0; i < 20; i += 1) {
				const res = await store.putBlob(new TextEncoder().encode(`blob-content-${i}`))
				shas.push(res.sha256)
			}
			r2.setFailNextPuts(2)
			const firstFlush = await store.flushR2Outbox(clock + 100)
			expect(firstFlush.attempted).toBe(20)
			expect(firstFlush.flushed).toBe(18)
			expect(firstFlush.failed).toBe(2)
			expect(firstFlush.remaining).toBe(2)
			expect(r2.peakConcurrency()).toBeLessThanOrEqual(MAX_R2_CONCURRENCY)

			clock += 5000
			const secondFlush = await store.flushR2Outbox(clock)
			expect(secondFlush.flushed).toBe(2)
			expect(secondFlush.remaining).toBe(0)
			expect(r2.objects.size).toBe(20)

			// CAS ref leases: holder A acquires epoch 1; holder B rejected while unexpired.
			const leaseA = store.acquireRefLease({
				refName: "refs/heads/main",
				holder: "worker-a",
				ttlMs: 30_000,
			})
			expect(leaseA).toMatchObject({ ok: true, epoch: 1 })
			const leaseB = store.acquireRefLease({
				refName: "refs/heads/main",
				holder: "worker-b",
				ttlMs: 30_000,
			})
			expect(leaseB.ok).toBe(false)

			const treeId = await store.createTree([
				{ path: "a.txt", sha256: shas[0]!, size: 14, mode: 0o644 },
			])
			await expect(
				store.commitRef({
					refName: "refs/heads/main",
					treeId,
					author: "agent",
					message: "stale",
					leaseEpoch: 99,
				}),
			).rejects.toThrow(/Stale lease epoch/)

			const committed = await store.commitRef({
				refName: "refs/heads/main",
				treeId,
				author: "agent",
				message: "valid",
				leaseEpoch: 1,
			})
			expect(committed.commit.treeId).toBe(treeId)
		} finally {
			close()
		}
	})

	it("keeps SQLite cache strictly bounded even when storing large blobs and supports zero-copy fork + safe GC", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		let clock = 1000
		try {
			const store = makeRepoStore(sql, r2.port, {
				maxSqliteCacheBytes: 32 * 1024,
				now: () => clock,
			})
			store.ensureLineage("t_acme", "lin_big")

			// Store 4 large blobs (>256 KiB each) -> streamed directly to R2, 0 bytes in SQLite cache.
			const bigBlob = new Uint8Array(MAX_CACHED_BLOB_BYTES + 1024).fill(7)
			const bigStored = await store.putBlob(bigBlob)
			expect(store.sqliteCacheBytes()).toBe(0)
			expect(r2.objects.has(lineageBlobKey("t_acme", "lin_big", bigStored.sha256))).toBe(true)

			// Commit initial tree on main with bigBlob + small file.
			const smallBytes = new TextEncoder().encode("shared-hello")
			const smallStored = await store.putBlob(smallBytes)
			await store.flushR2Outbox(clock + 100)
			const baseTree = await store.createTree([
				{ path: "big.bin", sha256: bigStored.sha256, size: bigStored.size, mode: 0o644 },
				{ path: "readme.md", sha256: smallStored.sha256, size: smallStored.size, mode: 0o644 },
			])
			const c1 = await store.commitRef({
				refName: "refs/heads/main",
				treeId: baseTree,
				author: "user",
				message: "init",
			})

			// Zero-copy fork into refs/forks/sess_fork at c1.
			const forked = store.forkRef({
				sourceCommitId: c1.commit.commitId,
				newRefName: "refs/forks/sess_fork",
			})
			expect(forked.commitId).toBe(c1.commit.commitId)

			// Parent writes a parent-only file, then parent ref is deleted and GC runs.
			clock += 100
			await store.applyFileChanges({
				refName: "refs/heads/main",
				author: "parent",
				message: "parent-only edit",
				writes: [{ path: "parent-only.txt", bytes: new TextEncoder().encode("ephemeral") }],
			})
			await store.flushR2Outbox(clock + 100)
			expect(store.deleteRef("refs/heads/main")).toBe(true)

			const gc = await store.collectGarbage()
			expect(gc.liveRefs).toBe(1)
			expect(gc.deletedCommits).toBe(1)
			expect(gc.deletedBlobs).toBe(1)

			// Fork still reads 100% of its shared blobs intact after parent deletion + GC!
			const forkBig = await store.readFileAtRef("refs/forks/sess_fork", "big.bin")
			expect(forkBig?.bytes.byteLength).toBe(bigBlob.byteLength)
			const forkSmall = await store.readFileAtRef("refs/forks/sess_fork", "readme.md")
			expect(new TextDecoder().decode(forkSmall!.bytes)).toBe("shared-hello")
		} finally {
			close()
		}
	})

	it("runs 0-VM file tools (read/write/edit/delete/diff/restore) and bounded 0-VM grep with wake hint", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		let clock = 5000
		try {
			const store = makeRepoStore(sql, r2.port, { maxSqliteCacheBytes: 0, now: () => clock })
			store.ensureLineage("t_acme", "lin_tools")

			const c1 = await store.applyFileChanges({
				refName: "refs/heads/main",
				author: "agent",
				message: "seed files",
				writes: [
					{ path: "src/app.ts", bytes: new TextEncoder().encode("export const needle = 1\n") },
					{ path: "src/other.ts", bytes: new TextEncoder().encode("export const x = 2\n") },
					{ path: "docs/a.md", bytes: new TextEncoder().encode("needle in docs\n") },
				],
			})
			await store.flushR2Outbox(clock + 100)

			// Edit & diff
			clock += 10
			const c2 = await store.editFileAtRef({
				refName: "refs/heads/main",
				path: "src/app.ts",
				oldText: "needle = 1",
				newText: "needle = 42",
				author: "agent",
			})
			expect(store.diffCommits(c1.commit.commitId, c2.commit.commitId)).toMatchObject([
				{ path: "src/app.ts", status: "modified" },
			])

			// Restore back to c1
			clock += 10
			await store.restoreCommit({
				refName: "refs/heads/main",
				targetCommitId: c1.commit.commitId,
				author: "agent",
			})
			const restored = await store.readFileAtRef("refs/heads/main", "src/app.ts")
			expect(new TextDecoder().decode(restored!.bytes)).toBe("export const needle = 1\n")

			// Bounded 0-VM grep: when R2 fetch budget is 1 and cache is empty (budget 0), stops cleanly & sets wakeContainerRecommended.
			store.pruneBlobCache(0)
			const bounded = await store.grepRef({
				refName: "refs/heads/main",
				pattern: "needle",
				maxR2Fetches: 1,
			})
			expect(bounded.r2Fetches).toBe(1)
			expect(bounded.truncated).toBe(true)
			expect(bounded.wakeContainerRecommended).toBe(true)

			// Higher budget scans everything and finds both matches.
			const full = await store.grepRef({
				refName: "refs/heads/main",
				pattern: "needle",
				maxR2Fetches: 10,
			})
			expect(full.matches).toEqual([
				{ path: "docs/a.md", line: 1, text: "needle in docs" },
				{ path: "src/app.ts", line: 1, text: "export const needle = 1" },
			])
			expect(full.wakeContainerRecommended).toBe(false)
		} finally {
			close()
		}
	})

	it("refuses a commit whose tree names content the store does not hold, and leaves the ref restorable", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		let clock = 20_000
		try {
			const store = makeRepoStore(sql, r2.port, { now: () => clock })
			store.ensureLineage("t_acme", "lin_integrity")
			const encoder = new TextEncoder()

			const first = await store.applyFileChanges({
				refName: "refs/heads/main",
				author: "agent",
				message: "first",
				writes: [{ path: "kept.txt", bytes: encoder.encode("kept") }],
			})
			const kept = store.entriesOfRef("refs/heads/main")[0]!

			// A tree may be created before its blobs arrive, but it cannot become a ref's head.
			const lateBytes = encoder.encode("uploaded after the first attempt")
			const lateSha = await sha256BytesHex(lateBytes)
			const absent = ["e".repeat(64), "c".repeat(64), "a".repeat(64), "d".repeat(64)]
			const treeId = await store.createTree([
				kept,
				{ path: "late.txt", sha256: lateSha, size: lateBytes.byteLength, mode: 0o644 },
				...absent.map((sha256, i) => ({ path: `absent/${i}`, sha256, size: 1, mode: 0o644 })),
				{ path: "absent/again", sha256: absent[0]!, size: 1, mode: 0o644 },
			])
			clock += 10
			const refused = await store
				.commitRef({ refName: "refs/heads/main", treeId, author: "agent", message: "bad" })
				.catch((error: unknown) => error)
			expect(refused).toBeInstanceOf(RepoCommitMissingBlobs)
			// Each missing digest counts once; the error lists the lowest three.
			const firstMissing = [...absent, lateSha].toSorted().slice(0, 3)
			expect(refused).toMatchObject({ treeId, missingCount: 5, firstMissing })
			expect((refused as Error).message).toContain("5 blobs")
			expect((refused as Error).message).toContain(firstMissing.join(", "))

			// The ref did not move, no commit was recorded, and the previous state still restores.
			expect(store.getRef("refs/heads/main")?.commitId).toBe(first.commit.commitId)
			expect(store.listCommitHistory("refs/heads/main")).toHaveLength(1)
			const restored = await store.readFileAtRef("refs/heads/main", "kept.txt")
			expect(new TextDecoder().decode(restored!.bytes)).toBe("kept")

			// Once every named blob is uploaded, a tree of the same shape commits and reads back.
			await store.putBlob(lateBytes, lateSha)
			const completeTree = await store.createTree([
				kept,
				{ path: "late.txt", sha256: lateSha, size: lateBytes.byteLength, mode: 0o644 },
			])
			const second = await store.commitRef({
				refName: "refs/heads/main",
				treeId: completeTree,
				author: "agent",
				message: "good",
				expectedParentId: first.commit.commitId,
			})
			expect(store.getRef("refs/heads/main")?.commitId).toBe(second.commit.commitId)
			const late = await store.readFileAtRef("refs/heads/main", "late.txt")
			expect(late?.bytes).toEqual(lateBytes)

			// A blob held only in R2 (flushed, then evicted from SQLite) still counts as present.
			await store.flushR2Outbox(clock + 100)
			store.pruneBlobCache(0)
			expect(store.sqliteCacheBytes()).toBe(0)
			clock += 10
			const third = await store.commitRef({
				refName: "refs/heads/main",
				treeId: completeTree,
				author: "agent",
				message: "from r2",
			})
			expect(third.commit.parentId).toBe(second.commit.commitId)
		} finally {
			close()
		}
	})

	it("stores a tree larger than one row in chunks, shares the chunks a change leaves alone, and refuses a root over its limit", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const r2 = makeMemoryR2().port
			const store = makeRepoStore(sql, r2)
			store.ensureLineage("t_acme", "lin_wide")
			const stored = await store.putBlob(new TextEncoder().encode("x"))
			const other = await store.putBlob(new TextEncoder().encode("y"))
			const entryCount = 20_000
			const entries = Array.from({ length: entryCount }, (_, i) => ({
				path: `packages/some-package/node_modules/dependency/lib/file-${String(i).padStart(8, "0")}.js`,
				sha256: stored.sha256,
				size: stored.size,
				mode: 0o644,
			}))
			expect(new TextEncoder().encode(JSON.stringify(entries)).byteLength).toBeGreaterThan(
				MAX_TREE_ROOT_BYTES,
			)
			const chunkRows = () =>
				rowNumber(sqlOne(sql, "SELECT COUNT(*) AS n FROM tree_chunks") ?? { n: 0 }, "n")

			const treeId = await store.createTree(entries.toReversed())
			expect(store.getTree(treeId)).toEqual(entries)
			const chunks = chunkRows()
			expect(chunks).toBeGreaterThan(20)

			const changed = entries.map((entry, i) =>
				i === 12_345 ? { ...entry, sha256: other.sha256 } : entry,
			)
			const changedId = await store.createTree(changed)
			expect(chunkRows()).toBe(chunks + 1)
			expect(JSON.parse([...(store.treeJson(changedId) ?? [])].join(""))).toEqual(changed)
			expect(await store.createTree(changed)).toBe(changedId)
			expect(chunkRows()).toBe(chunks + 1)

			const committed = await store.commitRef({
				refName: "refs/heads/main",
				treeId: changedId,
				author: "agent",
				message: "wide",
			})
			const read = await store.readFileAtRef(
				"refs/heads/main",
				"packages/some-package/node_modules/dependency/lib/file-00012345.js",
			)
			expect(read?.entry.sha256).toBe(other.sha256)
			expect(new TextDecoder().decode(read?.bytes)).toBe("y")
			expect(committed.commit.treeId).toBe(changedId)
			const gc = await store.collectGarbage()
			expect(gc.deletedTrees).toBe(1)
			expect(chunkRows()).toBe(chunks)
			expect(store.getTree(changedId)).toEqual(changed)

			const narrow = makeRepoStore(sql, r2, { maxTreeRootBytes: 1000 })
			const refused = await narrow.createTree(entries).catch((error: unknown) => error)
			expect(refused).toBeInstanceOf(RepoTreeTooLarge)
			expect(refused).toMatchObject({ entryCount, limitBytes: 1000 })
			expect((refused as RepoTreeTooLarge).rootBytes).toBeGreaterThan(1000)
			expect((refused as Error).message).toContain(`${entryCount} entries`)
			expect((refused as Error).message).toContain("1000-byte limit")
			expect(store.getTree(await narrow.createTree(entries.slice(0, 10)))).toHaveLength(10)
		} finally {
			close()
		}
	}, 60_000)

	it("orders paths by code point and refuses a path longer than a tree holds", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeRepoStore(sql, makeMemoryR2().port)
			store.ensureLineage("t_acme", "lin_order")
			const stored = await store.putBlob(new TextEncoder().encode("x"))
			const entry = (path: string) => ({ path, sha256: stored.sha256, size: 1, mode: 0o644 })
			const paths = ["\u{1F600}.txt", "\uFF5E.txt", "a.txt", "\u00E9.txt"]
			const treeId = await store.createTree(paths.map(entry))
			expect(store.getTree(treeId)?.map((item) => item.path)).toEqual([
				"a.txt",
				"\u00E9.txt",
				"\uFF5E.txt",
				"\u{1F600}.txt",
			])
			await expect(store.createTree([entry("a".repeat(MAX_TREE_PATH_LENGTH))])).resolves.toMatch(
				/^[0-9a-f]{64}$/u,
			)
			await expect(store.createTree([entry("a".repeat(MAX_TREE_PATH_LENGTH + 1))])).rejects.toThrow(
				"Invalid repository path",
			)
		} finally {
			close()
		}
	})

	it("keeps the trees a lineage stored before trees were chunked", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			applyMigrations(sql, REPO_MIGRATIONS.slice(0, 1), 1)
			const bytes = new TextEncoder().encode("legacy")
			const sha = await sha256BytesHex(bytes)
			const entries = [
				{ path: "a.txt", sha256: sha, size: bytes.byteLength, mode: 0o644 },
				{ path: "b/c.txt", sha256: sha, size: bytes.byteLength, mode: 0o644 },
			]
			const [treeId, emptyId, commitId] = ["1".repeat(64), "2".repeat(64), "3".repeat(64)]
			sql.exec(
				"INSERT INTO lineage_meta (id, tenant_id, lineage_id, created_at) VALUES (1, 't_acme', 'lin_legacy', 1)",
			)
			sql.exec(
				"INSERT INTO blobs_index (sha256, size, r2_synced, created_at) VALUES (?, ?, 0, 1)",
				sha,
				bytes.byteLength,
			)
			sql.exec(
				"INSERT INTO blobs_cache (sha256, bytes, size, last_accessed_at) VALUES (?, ?, ?, 1)",
				sha,
				bytes,
				bytes.byteLength,
			)
			for (const [id, tree] of [
				[treeId, entries],
				[emptyId, []],
			] as const) {
				sql.exec(
					"INSERT INTO trees (tree_id, entries_json, file_count, total_bytes, created_at) VALUES (?, ?, ?, ?, 1)",
					id,
					JSON.stringify(tree),
					tree.length,
					tree.length * bytes.byteLength,
				)
			}
			sql.exec(
				"INSERT INTO commits (commit_id, parent_id, tree_id, author, message, metadata_json, created_at) VALUES (?, NULL, ?, 'a', 'm', '{}', 1)",
				commitId,
				treeId,
			)
			sql.exec(
				"INSERT INTO refs (ref_name, commit_id, lease_holder, lease_epoch, lease_expires_at, updated_at) VALUES ('refs/heads/main', ?, NULL, 0, NULL, 1)",
				commitId,
			)

			const store = makeRepoStore(sql, makeMemoryR2().port)
			expect(store.migrationReport.applied).toEqual([2])
			expect(store.entriesOfRef("refs/heads/main")).toEqual(entries)
			expect(store.getTree(emptyId)).toEqual([])
			const read = await store.readFileAtRef("refs/heads/main", "b/c.txt")
			expect(new TextDecoder().decode(read?.bytes)).toBe("legacy")
			const next = await store.applyFileChanges({
				refName: "refs/heads/main",
				author: "agent",
				message: "after",
				writes: [{ path: "a.txt", bytes: new TextEncoder().encode("new") }],
			})
			expect(next.commit.parentId).toBe(commitId)
			expect(store.entriesOfRef("refs/heads/main").map((entry) => entry.path)).toEqual([
				"a.txt",
				"b/c.txt",
			])
			expect((await store.collectGarbage()).deletedTrees).toBe(1)
			expect(store.getTree(treeId)).toEqual(entries)
		} finally {
			close()
		}
	})

	it("prevents concurrent GC from corrupting a live ref committed across r2.deleteMany", async () => {
		const { sql, close } = makeTestDoSql()
		const objects = new Map<string, Uint8Array>()
		let deleteStarted!: () => void
		const deleteStartedPromise = new Promise<void>((resolve) => {
			deleteStarted = resolve
		})
		let releaseDelete!: () => void
		const releaseDeletePromise = new Promise<void>((resolve) => {
			releaseDelete = resolve
		})
		const r2Port: RepoR2Port = {
			...memoryR2Port(objects),
			deleteMany: async (keys) => {
				deleteStarted()
				await releaseDeletePromise
				for (const key of keys) {
					objects.delete(key)
				}
			},
		}
		let clock = 100_000
		try {
			const store = makeRepoStore(sql, r2Port, { maxSqliteCacheBytes: 0, now: () => clock })
			store.ensureLineage("t_acme", "lin_gc_race")
			const bytes = new TextEncoder().encode("revived-during-gc")
			const stored = await store.putBlob(bytes)
			await store.flushR2Outbox(clock + 10)
			const r2Key = lineageBlobKey("t_acme", "lin_gc_race", stored.sha256)
			expect(objects.has(r2Key)).toBe(true)

			// Start GC while the blob is unreachable; pause inside r2.deleteMany.
			const gcPromise = store.collectGarbage()
			await deleteStartedPromise

			// Concurrently re-upload the same blob, build a tree, and commit a new live ref.
			let commitCompletedDuringGc = false
			const commitPromise = (async () => {
				const rePut = await store.putBlob(bytes)
				const treeId = await store.createTree([
					{ path: "live.txt", sha256: rePut.sha256, size: rePut.size, mode: 0o644 },
				])
				const committed = await store.commitRef({
					refName: "refs/heads/sibling",
					treeId,
					author: "sibling",
					message: "commit during gc",
				})
				commitCompletedDuringGc = true
				return committed
			})()

			// Give the concurrent writer enough time to finish crypto.subtle.digest and race GC.
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 25)
			})
			const racedDuringGc = commitCompletedDuringGc
			releaseDelete()

			await gcPromise
			await commitPromise
			clock += 100
			await store.flushR2Outbox(clock)

			expect(objects.has(r2Key)).toBe(true)
			expect(racedDuringGc).toBe(false)
			const blob = await store.getBlob(stored.sha256)
			expect(blob).not.toBeNull()
			expect(new TextDecoder().decode(blob!.bytes)).toBe("revived-during-gc")
			const file = await store.readFileAtRef("refs/heads/sibling", "live.txt")
			expect(file).not.toBeNull()
			expect(new TextDecoder().decode(file!.bytes)).toBe("revived-during-gc")
		} finally {
			close()
		}
	})

	it("streams a large blob to R2 only when it is the bytes named, and hands a ref only its own blobs", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		try {
			const store = makeRepoStore(sql, r2.port)
			store.ensureLineage("t_acme", "lin_stream")
			const streamOf = (bytes: Uint8Array) => new Blob([Uint8Array.from(bytes)]).stream()
			const large = new Uint8Array(MAX_CACHED_BLOB_BYTES + 1).fill(3)
			const sha = await sha256BytesHex(large)
			const key = lineageBlobKey("t_acme", "lin_stream", sha)

			await expect(
				store.putBlobStream(sha, large.byteLength, streamOf(large.slice().fill(4))),
			).rejects.toThrow(/mismatch/u)
			await expect(
				store.putBlobStream(sha, large.byteLength, streamOf(large.subarray(1))),
			).rejects.toThrow(/declared/u)
			expect(r2.objects.has(key)).toBe(false)
			expect(store.hasBlobs([sha])).toEqual([sha])

			expect(await store.putBlobStream(sha, large.byteLength, streamOf(large))).toMatchObject({
				size: large.byteLength,
				deduplicated: false,
			})
			expect(r2.objects.get(key)?.byteLength).toBe(large.byteLength)
			expect(store.sqliteCacheBytes()).toBe(0)
			// A blob already stored is still checked against the bytes sent under its name.
			await expect(
				store.putBlobStream(sha, large.byteLength, streamOf(large.slice().fill(4))),
			).rejects.toThrow(/mismatch/u)
			expect(r2.objects.get(key)).toEqual(large)
			expect(await store.putBlobStream(sha, large.byteLength, streamOf(large))).toMatchObject({
				deduplicated: true,
			})

			// A small blob given as a stream is cached and queued like one given whole.
			const small = new TextEncoder().encode("small")
			const smallSha = await sha256BytesHex(small)
			expect(await store.putBlobStream(smallSha, small.byteLength, streamOf(small))).toMatchObject({
				queuedOutbox: true,
			})

			// Neither blob is on a ref yet, so neither ref is handed it.
			expect(await store.getRefBlob("refs/heads/main", sha)).toBeNull()
			const treeId = await store.createTree([
				{ path: "large.bin", sha256: sha, size: large.byteLength, mode: 0o644 },
				{ path: "small.txt", sha256: smallSha, size: small.byteLength, mode: 0o644 },
			])
			await store.commitRef({ refName: "refs/heads/main", treeId, author: "a", message: "m" })
			expect(await store.getRefBlob("refs/heads/main", sha)).toEqual({
				size: large.byteLength,
				bytes: null,
				key,
			})
			expect(await store.getRefBlob("refs/heads/main", smallSha)).toEqual({
				size: small.byteLength,
				bytes: small,
			})
			expect(await store.getRefBlob("refs/heads/other", sha)).toBeNull()

			// A ref that moves off a blob stops handing it out.
			const emptied = await store.createTree([])
			await store.commitRef({
				refName: "refs/heads/main",
				treeId: emptied,
				author: "a",
				message: "m",
			})
			expect(await store.getRefBlob("refs/heads/main", sha)).toBeNull()
		} finally {
			close()
		}
	})

	it("enforces commitRef CAS expectedParentId and leaseEpoch atomically across concurrent commits", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		let clock = 200_000
		try {
			const store = makeRepoStore(sql, r2.port, { now: () => clock })
			store.ensureLineage("t_acme", "lin_cas_race")
			const b1 = await store.putBlob(new TextEncoder().encode("v1"))
			const b2 = await store.putBlob(new TextEncoder().encode("v2"))
			const t1 = await store.createTree([
				{ path: "f.txt", sha256: b1.sha256, size: b1.size, mode: 0o644 },
			])
			const t2 = await store.createTree([
				{ path: "f.txt", sha256: b2.sha256, size: b2.size, mode: 0o644 },
			])
			const base = await store.commitRef({
				refName: "refs/heads/main",
				treeId: t1,
				author: "init",
				message: "base",
			})

			// Two concurrent CAS commits targeting the exact same expectedParentId cannot both succeed.
			clock += 10
			const casResults = await Promise.allSettled([
				store.commitRef({
					refName: "refs/heads/main",
					treeId: t1,
					author: "w1",
					message: "race-1",
					expectedParentId: base.commit.commitId,
				}),
				store.commitRef({
					refName: "refs/heads/main",
					treeId: t2,
					author: "w2",
					message: "race-2",
					expectedParentId: base.commit.commitId,
				}),
			])
			const fulfilled = casResults.filter((r) => r.status === "fulfilled")
			const rejected = casResults.filter((r) => r.status === "rejected")
			expect(fulfilled).toHaveLength(1)
			expect(rejected).toHaveLength(1)
			expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(RepoParentConflict)

			// A commit racing with acquireRefLease (bumping leaseEpoch across sha256) must fail.
			const lease1 = store.acquireRefLease({
				refName: "refs/heads/leased",
				holder: "holder-a",
				ttlMs: 1000,
			})
			expect(lease1).toMatchObject({ ok: true, epoch: 1 })
			const racingCommit = store.commitRef({
				refName: "refs/heads/leased",
				treeId: t1,
				author: "holder-a",
				message: "stale-after-await",
				leaseEpoch: 1,
			})
			// Lease expires and holder-b takes epoch 2 before holder-a finishes sha256 + SQLite commit.
			clock += 2000
			const lease2 = store.acquireRefLease({
				refName: "refs/heads/leased",
				holder: "holder-b",
				ttlMs: 10_000,
			})
			expect(lease2).toMatchObject({ ok: true, epoch: 2 })
			await expect(racingCommit).rejects.toThrow(/Stale lease epoch/)
		} finally {
			close()
		}
	})

	it("evicts more than 500 synced cached blobs in pruneBlobCache to satisfy byte budget", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		let clock = 300_000
		try {
			const store = makeRepoStore(sql, r2.port, { now: () => clock })
			store.ensureLineage("t_acme", "lin_prune_many")
			const encoder = new TextEncoder()
			for (let i = 0; i < 620; i += 1) {
				clock += 1
				await store.putBlob(encoder.encode(`prune-blob-${i}`))
			}
			// Flush all 620 blobs across two outbox batches (MAX_R2_OUTBOX_BATCH = 500).
			clock += 100
			const first = await store.flushR2Outbox(clock)
			expect(first.flushed).toBe(500)
			const second = await store.flushR2Outbox(clock + 1)
			expect(second.flushed).toBe(120)
			expect(second.remaining).toBe(0)
			expect(store.sqliteCacheBytes()).toBeGreaterThan(0)

			const evicted = store.pruneBlobCache(0)
			expect(evicted).toBe(620)
			expect(store.sqliteCacheBytes()).toBe(0)
		} finally {
			close()
		}
	})

	it("avoids outbox alarm starvation under sustained writes, skips alarms for direct R2 blobs, and aligns retry backoff", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		let clock = 400_000
		let platformAlarmAt: number | null = null
		const readOutboxDueAt = (): number | null => {
			const row = sqlOne(sql, "SELECT due_at FROM alarm_jobs WHERE job_id = ?", OUTBOX_FLUSH_JOB_ID)
			return row === undefined ? null : rowNumber(row, "due_at")
		}
		try {
			const controller = makeRepoLineageController({
				sql,
				r2: r2.port,
				alarmPlatform: {
					setAlarm: (atMs) => {
						platformAlarmAt = atMs
					},
					deleteAlarm: () => {
						platformAlarmAt = null
					},
				},
				now: () => clock,
			})
			await Effect.runPromise(controller.init("t_acme", "lin_outbox_alarm"))

			// Direct-to-R2 large blobs must NOT schedule an outbox flush alarm.
			const large = new Uint8Array(MAX_CACHED_BLOB_BYTES + 512).fill(9)
			await Effect.runPromise(controller.putBlob(large))
			expect(readOutboxDueAt()).toBeNull()
			expect(platformAlarmAt).toBeNull()
			await Effect.runPromise(
				controller.applyFileChanges({
					refName: "refs/heads/large",
					author: "agent",
					message: "large only",
					writes: [{ path: "big.bin", bytes: large }],
				}),
			)
			expect(readOutboxDueAt()).toBeNull()
			expect(platformAlarmAt).toBeNull()

			// Sustained small writes spaced <3s apart must NOT push due_at past initial t0 + 3000.
			const encoder = new TextEncoder()
			const t0 = clock
			await Effect.runPromise(controller.putBlob(encoder.encode("w0")))
			expect(readOutboxDueAt()).toBe(t0 + 3000)

			for (let i = 1; i <= 5; i += 1) {
				clock += 1000
				await Effect.runPromise(controller.putBlob(encoder.encode(`w${i}`)))
				expect(readOutboxDueAt()).toBe(t0 + 3000)
			}

			// Firing alarm at current monotonic clock while R2 fails repeatedly aligns next due_at with exponential backoff (>5s).
			r2.setFailNextPuts(100)
			await Effect.runPromise(controller.alarm())
			expect(readOutboxDueAt()).toBe(clock + 5000)
			// Advance through 4 more failed attempts so outboxBackoffMs(5) = 16_000ms > 5000ms.
			for (let attempt = 2; attempt <= 5; attempt += 1) {
				clock = readOutboxDueAt()!
				await Effect.runPromise(controller.alarm())
			}
			// After attempt 5 fails at `clock`, next_attempt_at = clock + 16_000.
			expect(readOutboxDueAt()).toBe(clock + 16_000)
			expect(platformAlarmAt).toBe(clock + 16_000)

			// Once R2 recovers, firing the alarm drains the outbox and clears the alarm.
			r2.setFailNextPuts(0)
			clock = readOutboxDueAt()!
			await Effect.runPromise(controller.alarm())
			expect(readOutboxDueAt()).toBeNull()
			expect(platformAlarmAt).toBeNull()

			// Deduplicated synced small blob must NOT re-arm the outbox alarm.
			await Effect.runPromise(controller.putBlob(encoder.encode("w0")))
			expect(readOutboxDueAt()).toBeNull()
		} finally {
			close()
		}
	})

	it("re-arms a lost outbox alarm when the object wakes, so a commit killed before upload still reaches R2", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		let clock = 900_000
		const armed: Array<number | null> = []
		const wake = () =>
			makeRepoLineageController({
				sql,
				r2: r2.port,
				alarmPlatform: {
					setAlarm: (atMs) => {
						armed.push(atMs)
					},
					deleteAlarm: () => {
						armed.push(null)
					},
				},
				now: () => clock,
			})
		const dueAt = () => {
			const row = sqlOne(sql, "SELECT due_at FROM alarm_jobs WHERE job_id = ?", OUTBOX_FLUSH_JOB_ID)
			return row === undefined ? null : rowNumber(row, "due_at")
		}
		try {
			const first = wake()
			await Effect.runPromise(first.init("t_acme", "lin_lost_alarm"))
			const bytes = new TextEncoder().encode("committed before the kill")
			const { sha256 } = await Effect.runPromise(first.putBlob(bytes))
			expect(armed).toEqual([clock + 3000])

			// The process dies with the outbox row and its job committed, and the platform alarm lost.
			armed.length = 0
			clock += 1000
			await Effect.runPromise(wake().resume())
			expect(armed).toEqual([])

			clock += 10_000
			const woken = wake()
			await Effect.runPromise(woken.resume())
			expect(armed).toEqual([clock])
			await Effect.runPromise(woken.alarm())
			expect(r2.objects.get(lineageBlobKey("t_acme", "lin_lost_alarm", sha256))).toEqual(bytes)
			expect(dueAt()).toBeNull()

			// A pending row whose job is gone is scheduled again on wake.
			await Effect.runPromise(woken.putBlob(new TextEncoder().encode("second")))
			sql.exec("DELETE FROM alarm_jobs WHERE job_id = ?", OUTBOX_FLUSH_JOB_ID)
			armed.length = 0
			await Effect.runPromise(wake().resume())
			expect(dueAt()).toBe(clock + 3000)
			expect(armed).toEqual([clock + 3000])
		} finally {
			close()
		}
	})

	it("releases the GC lock on r2.deleteMany errors and batches hasBlobs / missingBlobsOfTree across >100 digests", async () => {
		const { sql, close } = makeTestDoSql()
		const objects = new Map<string, Uint8Array>()
		let failDelete = true
		const r2Port: RepoR2Port = {
			...memoryR2Port(objects),
			deleteMany: async (keys) => {
				await Promise.resolve()
				if (failDelete) {
					throw new Error("R2 delete failed")
				}
				for (const key of keys) {
					objects.delete(key)
				}
			},
		}
		try {
			const store = makeRepoStore(sql, r2Port)
			store.ensureLineage("t_acme", "lin_batch_and_err")
			const encoder = new TextEncoder()
			const shas: Array<string> = []
			for (let i = 0; i < 120; i += 1) {
				const put = await store.putBlob(encoder.encode(`chunked-${i}`))
				shas.push(put.sha256)
			}
			const absentSha = "f".repeat(64)
			expect(store.hasBlobs([...shas, absentSha])).toEqual([absentSha])

			// Tree spanning >100 unique blobs validates cleanly with chunked missingBlobsOfTree.
			const bigTree = await store.createTree(
				shas.map((sha256, i) => ({ path: `f/${i}.txt`, sha256, size: 10, mode: 0o644 })),
			)
			const okCommit = await store.commitRef({
				refName: "refs/heads/batch",
				treeId: bigTree,
				author: "agent",
				message: "120 blobs",
			})
			expect(okCommit.commit.treeId).toBe(bigTree)

			// Failing GC must release its lock so a queued putBlob completes instead of hanging.
			const dead = await store.putBlob(encoder.encode("dead-blob"))
			const gcErr = store.collectGarbage()
			const queuedPut = store.putBlob(encoder.encode("after-failed-gc"))
			await expect(gcErr).rejects.toThrow(/R2 delete failed/)
			expect((await queuedPut).sha256).toHaveLength(64)

			// Subsequent GC succeeds cleanly once R2 recovers.
			failDelete = false
			const report = await store.collectGarbage()
			expect(report.deletedBlobs).toBe(2)
			expect(await store.getBlob(dead.sha256)).toBeNull()
		} finally {
			close()
		}
	})
})
