import { describe, expect, it } from "vitest"
import {
	MAX_CACHED_BLOB_BYTES,
	MAX_R2_CONCURRENCY,
	MAX_TREE_ENTRIES_BYTES,
	RepoCommitMissingBlobs,
	RepoTreeTooLarge,
	environmentSeedDepCacheKey,
	lineageBlobKey,
	makeRepoStore,
	sessionDepCacheKey,
	sha256BytesHex,
} from "../src/Repo/RepoStore.ts"
import type { RepoR2Port } from "../src/Repo/RepoStore.ts"
import { REPO_MIGRATIONS } from "../src/Repo/RepoMigrations.ts"
import { assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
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

	const port: RepoR2Port = {
		put: (key, bytes) =>
			track(async () => {
				if (failNextPuts > 0) {
					failNextPuts -= 1
					throw new Error("R2 transient error")
				}
				objects.set(key, Uint8Array.from(bytes))
			}),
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

	it("refuses a tree too large for one SQLite row with an error naming the limit and entry count", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeRepoStore(sql, makeMemoryR2().port)
			store.ensureLineage("t_acme", "lin_wide")
			const stored = await store.putBlob(new TextEncoder().encode("x"))
			const entryCount = 20_000
			const entries = Array.from({ length: entryCount }, (_, i) => ({
				path: `packages/some-package/node_modules/dependency/lib/file-${String(i).padStart(8, "0")}.js`,
				sha256: stored.sha256,
				size: stored.size,
				mode: 0o644,
			}))

			const refused = await store.createTree(entries).catch((error: unknown) => error)
			expect(refused).toBeInstanceOf(RepoTreeTooLarge)
			expect(refused).toMatchObject({ entryCount, limitBytes: MAX_TREE_ENTRIES_BYTES })
			expect((refused as RepoTreeTooLarge).entriesBytes).toBeGreaterThan(MAX_TREE_ENTRIES_BYTES)
			expect((refused as Error).message).toContain(`${entryCount} entries`)
			expect((refused as Error).message).toContain(`${MAX_TREE_ENTRIES_BYTES}-byte`)

			// A tree under the limit is unaffected.
			const treeId = await store.createTree(entries.slice(0, 1000))
			expect(store.getTree(treeId)).toHaveLength(1000)
		} finally {
			close()
		}
	})
})
