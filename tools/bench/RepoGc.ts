import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { makeRepoStore } from "../../apps/api/src/Repo/RepoStore.ts"
import { makeMemoryR2 } from "../../apps/api/src/Repo/RepoClientMemory.ts"
import { makeTestDoSql } from "../../apps/api/test/helpers/DoSqlite.ts"
import { rowString, sqlAll } from "../../apps/api/src/Sqlite/SqlStorage.ts"
import type { DoSql } from "../../apps/api/src/Sqlite/SqlStorage.ts"
import { sha256Hex } from "../../apps/api/src/Sha256Hex.ts"
import type { RepoGcSample } from "./Schema.ts"

const bytes = (text: string) => new TextEncoder().encode(text)
const main = "refs/heads/main"
const fork = "refs/forks/live"

export const benchmarkRepoGc = async (
	history: number,
	pageCache: RepoGcSample["page_cache"],
	failFirst = false,
): Promise<RepoGcSample> => {
	assert(Number.isSafeInteger(history) && history >= 2, "Expected at least 2 history commits")
	const dir = mkdtempSync(join(tmpdir(), "repo-gc-"))
	const path = join(dir, "lineage.sqlite")
	const r2 = makeMemoryR2(new Map())
	const options = { now: () => 1000 }
	const dead = Math.ceil(history / 4)
	let db = makeTestDoSql(path)
	try {
		// Commit the fixture before fault injection, reopening the connection or timing collection.
		db.db.exec("BEGIN")
		const seed = makeRepoStore(db.sql, r2, options)
		seed.ensureLineage("bench", "lineage")
		const shared = bytes("shared")
		const write = async (index: number, refName = main) =>
			seed.applyFileChanges({
				refName,
				author: "bench",
				message: String(index),
				writes: [
					{ path: "revision", bytes: bytes(String(index)) },
					...(index === 0 ? [{ path: "shared", bytes: shared }] : []),
				],
			})
		for (let i = 0; i < history; i++) {
			const { commit } = await write(i)
			if (i === Math.floor(history / 2)) {
				seed.forkRef({ sourceCommitId: commit.commitId, newRefName: "refs/forks/middle" })
			}
			if (i === history - 1) {
				seed.forkRef({ sourceCommitId: commit.commitId, newRefName: fork })
			}
		}
		// Retain a remote shared blob and leave the fork head, grant and dead branch queued.
		while (seed.nextR2OutboxAttemptAt() !== null) {
			const result = await seed.flushR2Outbox()
			assert.equal(result.failed, 0)
		}
		await write(-1, fork)
		const granted = bytes("granted")
		const grant = await sha256Hex(granted)
		await seed.uploadBlob(fork, grant, granted.length, granted)
		for (let i = history; i < history + dead; i++) {
			await write(i)
		}
		assert(seed.deleteRef(main))
		db.db.exec("COMMIT")
		const pending = () =>
			sqlAll(db.sql, "SELECT sha256 FROM r2_outbox")
				.map((row) => rowString(row, "sha256"))
				.sort()
		const before = pending()
		const survivors = [grant, await sha256Hex(bytes("-1"))].sort()
		assert.equal(before.length, dead + 2)
		assert(survivors.every((sha) => before.includes(sha)))
		if (failFirst) {
			const failed = makeRepoStore(
				db.sql,
				{
					...r2,
					deleteMany: async () => {
						throw new Error("fake R2 unavailable")
					},
				},
				options,
			)
			await assert.rejects(failed.collectGarbage(), /fake R2 unavailable/u)
			// The cut collection has dropped the dead rows. The uploads still needed wait as before.
			assert.deepEqual(pending(), survivors)
		}
		if (pageCache === "reopened") {
			db.close()
			db = makeTestDoSql(path)
		}
		const pragma = (name: string) => Number(db.db.prepare("PRAGMA " + name).get()?.[name])
		const pageSize = pragma("page_size")
		const sqliteBytes = pageSize * pragma("page_count")
		let statements = 0,
			rows = 0,
			acquired = 0,
			firstDelete = 0,
			batches = 0,
			keys = 0
		let measuring = false
		const measured: DoSql = {
			...db.sql,
			exec: (query, ...args) => {
				if (!measuring) {
					return db.sql.exec(query, ...args)
				}
				if (!acquired) {
					acquired = performance.now()
				}
				const result = sqlAll(db.sql, query, ...args)
				statements++
				rows += result.length
				return result
			},
		}
		const store = makeRepoStore(
			measured,
			{
				...r2,
				deleteMany: async (batch) => {
					if (!firstDelete) {
						firstDelete = performance.now()
					}
					batches++
					keys += batch.length
					await r2.deleteMany(batch)
				},
			},
			options,
		)
		// The first SQL call is listRefs immediately inside the exclusive section.
		measuring = true
		const start = performance.now()
		const report = await store.collectGarbage()
		const end = performance.now()
		measuring = false
		assert.equal(report.liveRefs, 2)
		assert.equal(report.liveCommits, history + 1)
		assert.equal(report.deletedCommits, failFirst ? 0 : dead)
		assert.equal(report.deletedBlobs, dead)
		assert.equal(keys, dead)
		const after = pending()
		assert.deepEqual(after, survivors)
		assert.deepEqual((await store.getBlob(grant))?.bytes, granted)
		assert.deepEqual((await store.readFileAtRef(fork, "revision"))?.bytes, bytes("-1"))
		assert.deepEqual((await store.readFileAtRef("refs/forks/middle", "shared"))?.bytes, shared)
		assert.equal(await store.getBlob(await sha256Hex(bytes(String(history)))), null)
		return {
			page_cache: pageCache,
			history,
			live_refs: report.liveRefs,
			live_commits: report.liveCommits,
			deleted_commits: report.deletedCommits,
			deleted_blobs: report.deletedBlobs,
			sqlite_bytes: sqliteBytes,
			sqlite_free_bytes_after: pageSize * pragma("freelist_count"),
			sql_statements: statements,
			rows_returned: rows,
			pending_before: before.length,
			pending_after: after.length,
			fake_r2_batches: batches,
			fake_r2_keys: keys,
			lock_wait_ms: acquired - start,
			lock_hold_ms: end - acquired,
			mark_scan_ms: firstDelete - acquired,
		}
	} finally {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
}
