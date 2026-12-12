import { describe, expect, it } from "vitest"
import { MAX_CACHED_BLOB_BYTES, lineageBlobKey, makeRepoStore } from "../src/Repo/RepoStore.ts"
import type { RepoR2Port } from "../src/Repo/RepoStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const makeSharedMemoryR2 = () => {
	const objects = new Map<string, Uint8Array>()
	const port: RepoR2Port = {
		put: (key, bytes) => {
			objects.set(key, Uint8Array.from(bytes))
			return Promise.resolve()
		},
		get: (key) => Promise.resolve(objects.get(key) ?? null),
		deleteMany: (keys) => {
			for (const key of keys) {
				objects.delete(key)
			}
			return Promise.resolve()
		},
	}
	return { objects, port }
}

describe("RepoLineageDO R2 and blob isolation", () => {
	it("prevents lineage-b from reading lineage-a secret blobs even on a shared R2 bucket with known sha256", async () => {
		const dbA = makeTestDoSql()
		const dbB = makeTestDoSql()
		const r2 = makeSharedMemoryR2()
		const clock = 10_000
		try {
			const storeA = makeRepoStore(dbA.sql, r2.port, { now: () => clock })
			const storeB = makeRepoStore(dbB.sql, r2.port, { now: () => clock })
			storeA.ensureLineage("t_acme", "lineage-a")
			storeB.ensureLineage("t_acme", "lineage-b")

			const smallSecret = new TextEncoder().encode("top-secret-small-blob-lineage-a")
			const storedSmall = await storeA.putBlob(smallSecret)
			const flush = await storeA.flushR2Outbox(clock + 100)
			expect(flush.flushed).toBe(1)
			expect(flush.remaining).toBe(0)

			const largeSecret = new Uint8Array(MAX_CACHED_BLOB_BYTES + 2048).fill(0x5a)
			const storedLarge = await storeA.putBlob(largeSecret)

			const expectedSmallKey = `blobs/t_acme/lineage-a/${storedSmall.sha256}`
			const expectedLargeKey = `blobs/t_acme/lineage-a/${storedLarge.sha256}`
			expect(expectedSmallKey).toBe(lineageBlobKey("t_acme", "lineage-a", storedSmall.sha256))
			expect(expectedLargeKey).toBe(lineageBlobKey("t_acme", "lineage-a", storedLarge.sha256))
			expect([...r2.objects.keys()].toSorted()).toEqual(
				[expectedSmallKey, expectedLargeKey].toSorted(),
			)

			// lineage-b cannot read either blob even when given the exact sha256 digest.
			expect(await storeB.getBlob(storedSmall.sha256)).toBeNull()
			expect(await storeB.getBlob(storedLarge.sha256)).toBeNull()
			expect(storeB.hasBlobs([storedSmall.sha256, storedLarge.sha256])).toEqual([
				storedSmall.sha256,
				storedLarge.sha256,
			])
			expect(
				await r2.port.get(lineageBlobKey("t_acme", "lineage-b", storedSmall.sha256)),
			).toBeNull()
			expect(
				await r2.port.get(lineageBlobKey("t_acme", "lineage-b", storedLarge.sha256)),
			).toBeNull()
		} finally {
			dbA.close()
			dbB.close()
		}
	})

	it("scopes R2 keys by tenantId and lineageId so GC in one lineage never deletes another tenant's blob", async () => {
		const dbAlpha = makeTestDoSql()
		const dbBeta = makeTestDoSql()
		const r2 = makeSharedMemoryR2()
		const clock = 20_000
		try {
			const storeAlpha = makeRepoStore(dbAlpha.sql, r2.port, {
				maxSqliteCacheBytes: 0,
				now: () => clock,
			})
			const storeBeta = makeRepoStore(dbBeta.sql, r2.port, {
				maxSqliteCacheBytes: 0,
				now: () => clock,
			})
			storeAlpha.ensureLineage("t_alpha", "shared-lineage-id")
			storeBeta.ensureLineage("t_beta", "shared-lineage-id")

			const sharedContent = new TextEncoder().encode("identical-content-across-tenants")
			const alphaCommit = await storeAlpha.applyFileChanges({
				refName: "refs/heads/main",
				author: "alpha",
				message: "write secret",
				writes: [{ path: "secret.txt", bytes: sharedContent }],
			})
			await storeAlpha.flushR2Outbox(clock + 100)
			storeAlpha.pruneBlobCache(0)

			const alphaEntry = storeAlpha.entriesOfRef("refs/heads/main")[0]
			expect(alphaEntry).toBeDefined()
			const sha = alphaEntry!.sha256
			expect(r2.objects.has(`blobs/t_alpha/shared-lineage-id/${sha}`)).toBe(true)
			expect(await storeBeta.getBlob(sha)).toBeNull()

			// Tenant beta writes identical bytes under its own tenant scope, flushes, then GCs with no live refs.
			await storeBeta.putBlob(sharedContent)
			await storeBeta.flushR2Outbox(clock + 100)
			expect(r2.objects.has(`blobs/t_beta/shared-lineage-id/${sha}`)).toBe(true)
			const gcBeta = await storeBeta.collectGarbage()
			expect(gcBeta.deletedBlobs).toBe(1)
			expect(r2.objects.has(`blobs/t_beta/shared-lineage-id/${sha}`)).toBe(false)

			// Tenant alpha's blob in R2 remains completely intact and readable after cache eviction.
			expect(r2.objects.has(`blobs/t_alpha/shared-lineage-id/${sha}`)).toBe(true)
			const alphaRead = await storeAlpha.getBlob(sha)
			expect(alphaRead?.fromR2).toBe(true)
			expect(new TextDecoder().decode(alphaRead?.bytes)).toBe("identical-content-across-tenants")
			expect(alphaCommit.commit.commitId.length).toBe(64)
		} finally {
			dbAlpha.close()
			dbBeta.close()
		}
	})
})
