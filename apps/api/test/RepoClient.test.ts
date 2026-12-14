import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import {
	MemoryVersionNotFound,
	makeVersionedMemoryStoreFromStub,
	resolveZeroCopyOutputsFromStub,
} from "../src/Memory/VersionedMemoryStore.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { MAX_CACHED_BLOB_BYTES, lineageBlobKey } from "../src/Repo/RepoStore.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

describe("RepoClient + RepoClientMemory + VersionedMemoryStore", () => {
	it("isolates multiple lineages in makeRepoClientMemory and scopes R2 keys and GC per lineage", async () => {
		let clock = 10_000
		const repoMemory = makeRepoClientMemory(() => {
			clock += 10
			return clock
		})
		try {
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const repoClient = yield* RepoClient
					const lineageA = repoClient.forLineage("lin_a")
					const lineageB = repoClient.forLineage("lin_b")

					yield* lineageA.init("t_acme", "lin_a")
					yield* lineageB.init("t_acme", "lin_b")

					const commitA1 = yield* lineageA.applyFileChanges({
						refName: "refs/heads/main",
						author: "agent-a",
						message: "seed A",
						writes: [{ path: "src/app.txt", bytes: encoder.encode("from-lineage-a") }],
					})
					const commitA2 = yield* lineageA.applyFileChanges({
						refName: "refs/heads/main",
						author: "agent-a",
						message: "update A",
						writes: [{ path: "src/app.txt", bytes: encoder.encode("from-lineage-a-v2") }],
					})
					const commitB1 = yield* lineageB.applyFileChanges({
						refName: "refs/heads/main",
						author: "agent-b",
						message: "seed B",
						writes: [{ path: "src/app.txt", bytes: encoder.encode("from-lineage-b") }],
					})

					yield* lineageA.flushOutbox()
					yield* lineageB.flushOutbox()

					const fileA = yield* lineageA.readFileAtRef("refs/heads/main", "src/app.txt")
					const fileB = yield* lineageB.readFileAtRef("refs/heads/main", "src/app.txt")
					const historyA = yield* lineageA.listCommitHistory("refs/heads/main")
					const historyB = yield* lineageB.listCommitHistory("refs/heads/main")
					const fetchedA1 = yield* lineageA.getCommit(commitA1.commit.commitId)
					const crossLookup = yield* lineageB.getCommit(commitA1.commit.commitId)
					const diffA = yield* lineageA.diffCommits(
						commitA1.commit.commitId,
						commitA2.commit.commitId,
					)

					const keyA2 = lineageBlobKey("t_acme", "lin_a", fileA!.entry.sha256)
					const keyB1 = lineageBlobKey("t_acme", "lin_b", fileB!.entry.sha256)
					const hadBothKeysBeforeGc =
						repoMemory.r2Objects.has(keyA2) && repoMemory.r2Objects.has(keyB1)

					// Erasing lineage A must not affect lineage B refs, commits, or R2 blobs.
					const gcA = yield* lineageA.deleteRefsAndGc(["refs/heads/main"])
					const fileBAfterGc = yield* lineageB.readFileAtRef("refs/heads/main", "src/app.txt")
					const refsAAfterGc = yield* lineageA.listRefs()

					return {
						commitA1: commitA1.commit,
						commitA2: commitA2.commit,
						commitB1: commitB1.commit,
						textA: decoder.decode(fileA!.bytes),
						textB: decoder.decode(fileB!.bytes),
						historyA,
						historyB,
						fetchedA1,
						crossLookup,
						diffA,
						keyA2,
						keyB1,
						hadBothKeysBeforeGc,
						gcA,
						textBAfterGc: decoder.decode(fileBAfterGc!.bytes),
						refsAAfterGc,
					}
				}).pipe(Effect.provide(repoMemory.layer)),
			)

			expect(result.textA).toBe("from-lineage-a-v2")
			expect(result.textB).toBe("from-lineage-b")
			expect(result.historyA.map((c) => c.commitId)).toEqual([
				result.commitA2.commitId,
				result.commitA1.commitId,
			])
			expect(result.historyB.map((c) => c.commitId)).toEqual([result.commitB1.commitId])
			expect(result.fetchedA1?.commitId).toBe(result.commitA1.commitId)
			expect(result.crossLookup).toBeNull()
			expect(result.diffA).toMatchObject([{ path: "src/app.txt", status: "modified" }])
			expect(result.hadBothKeysBeforeGc).toBe(true)

			expect(result.gcA).toEqual({
				liveRefs: 0,
				liveCommits: 0,
				deletedBlobs: 2,
				deletedTrees: 2,
				deletedCommits: 2,
			})
			expect(result.refsAAfterGc).toEqual([])
			expect(repoMemory.r2Objects.has(result.keyA2)).toBe(false)
			expect(repoMemory.r2Objects.has(result.keyB1)).toBe(true)
			expect(result.textBAfterGc).toBe("from-lineage-b")
			expect(repoMemory.storeFor("lin_b").listRefs()).toHaveLength(1)
		} finally {
			repoMemory.close()
		}
	})

	it("supports zero-copy forkRef and deleteRefsAndGc keeping surviving fork blobs intact", async () => {
		let clock = 20_000
		const repoMemory = makeRepoClientMemory(() => {
			clock += 10
			return clock
		})
		try {
			const bigPayload = new Uint8Array(MAX_CACHED_BLOB_BYTES + 2048).fill(42)

			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const repoClient = yield* RepoClient
					const stub = repoClient.forLineage("lin_fork")
					yield* stub.init("t_acme", "lin_fork")

					const base = yield* stub.applyFileChanges({
						refName: "refs/heads/main",
						author: "parent",
						message: "initial workspace",
						writes: [
							{ path: "assets/large.bin", bytes: bigPayload },
							{ path: "README.md", bytes: encoder.encode("shared-readme") },
						],
					})
					yield* stub.flushOutbox()
					const r2CountBeforeFork = repoMemory.r2Objects.size

					// Zero-copy fork points at the exact same commit with 0 extra bytes stored.
					const forked = yield* stub.forkRef({
						sourceCommitId: base.commit.commitId,
						newRefName: "refs/forks/sess_child",
					})
					const r2CountAfterFork = repoMemory.r2Objects.size

					// Parent adds a parent-only file + harness-home ref; fork adds its own file.
					yield* stub.applyFileChanges({
						refName: "refs/heads/main",
						author: "parent",
						message: "parent-only change",
						writes: [{ path: "parent-only.txt", bytes: encoder.encode("ephemeral-parent") }],
					})
					yield* stub.applyFileChanges({
						refName: "refs/harness-home/sess_parent",
						author: "parent",
						message: "harness state",
						writes: [{ path: "state.json", bytes: encoder.encode('{"ok":true}') }],
					})
					yield* stub.applyFileChanges({
						refName: "refs/forks/sess_child",
						author: "child",
						message: "child change",
						writes: [{ path: "child-only.txt", bytes: encoder.encode("kept-child") }],
					})
					yield* stub.flushOutbox()
					const r2CountBeforeGc = repoMemory.r2Objects.size

					// Delete parent + harness-home refs and GC in a single RPC.
					const gc = yield* stub.deleteRefsAndGc([
						"refs/heads/main",
						"refs/harness-home/sess_parent",
					])
					const r2CountAfterGc = repoMemory.r2Objects.size

					// Surviving fork reads 100% of shared large/small blobs + child-only file intact.
					const forkLarge = yield* stub.readFileAtRef("refs/forks/sess_child", "assets/large.bin")
					const forkReadme = yield* stub.readFileAtRef("refs/forks/sess_child", "README.md")
					const forkChild = yield* stub.readFileAtRef("refs/forks/sess_child", "child-only.txt")
					const forkParentOnly = yield* stub.readFileAtRef(
						"refs/forks/sess_child",
						"parent-only.txt",
					)

					// Idempotent erasure on a completely empty/uninitialized lineage succeeds cleanly.
					const emptyGc = yield* repoClient
						.forLineage("lin_never_written")
						.deleteRefsAndGc(["refs/heads/main"])

					return {
						baseCommitId: base.commit.commitId,
						forked,
						r2CountBeforeFork,
						r2CountAfterFork,
						r2CountBeforeGc,
						r2CountAfterGc,
						gc,
						forkLarge,
						forkReadme,
						forkChild,
						forkParentOnly,
						emptyGc,
					}
				}).pipe(Effect.provide(repoMemory.layer)),
			)

			expect(result.forked.commitId).toBe(result.baseCommitId)
			expect(result.r2CountBeforeFork).toBe(2)
			expect(result.r2CountAfterFork).toBe(2)
			expect(result.r2CountBeforeGc).toBe(5)
			expect(result.gc).toEqual({
				liveRefs: 1,
				liveCommits: 2,
				deletedBlobs: 2,
				deletedTrees: 2,
				deletedCommits: 2,
			})
			expect(result.r2CountAfterGc).toBe(3)
			expect(result.forkLarge?.bytes.byteLength).toBe(bigPayload.byteLength)
			expect(result.forkLarge?.bytes[0]).toBe(42)
			expect(decoder.decode(result.forkReadme!.bytes)).toBe("shared-readme")
			expect(decoder.decode(result.forkChild!.bytes)).toBe("kept-child")
			expect(result.forkParentOnly).toBeNull()
			expect(result.emptyGc).toEqual({
				liveRefs: 0,
				liveCommits: 0,
				deletedBlobs: 0,
				deletedTrees: 0,
				deletedCommits: 0,
			})
		} finally {
			repoMemory.close()
		}
	})

	it("runs full VersionedMemoryStore lifecycle via RepoClient stub (write -> history -> readAtVersion -> redactVersion -> delete)", async () => {
		let clock = 30_000
		const repoMemory = makeRepoClientMemory(() => {
			clock += 10
			return clock
		})
		try {
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const repoClient = yield* RepoClient
					const stub = repoClient.forLineage("mem_store_1")
					const memory = makeVersionedMemoryStoreFromStub(stub, {
						tenantId: "t_acme",
						lineageId: "mem_store_1",
					})

					const c1 = yield* memory.writeMemory({
						path: "/notes/prefs.md",
						content: "secret-v1",
						author: "sess_1",
						message: "initial prefs",
					})
					const c2 = yield* memory.writeMemory({
						path: "/notes/prefs.md",
						content: "clean-v2",
						author: "sess_2",
						message: "updated prefs",
					})
					const c3 = yield* memory.writeMemory({
						path: "notes/public.md",
						content: "public-info",
						author: "sess_2",
					})

					const filesBeforeDelete = yield* memory.listFiles()
					const historyBeforeRedact = yield* memory.listVersions()
					const readV1BeforeRedact = yield* memory.readAtVersion(c1.commitId, "/notes/prefs.md")
					const readV2 = yield* memory.readAtVersion(c2.commitId, "notes/prefs.md")

					yield* memory.redactVersion({
						commitId: c1.commitId,
						reason: "PII removed",
						author: "admin",
					})

					const historyAfterRedact = yield* memory.listVersions()
					const readV1AfterRedact = yield* memory.readAtVersion(c1.commitId, "notes/prefs.md")
					const readV2AfterRedact = yield* memory.readAtVersion(c2.commitId, "/notes/prefs.md")

					const cDelete = yield* memory.deleteMemory({
						path: "/notes/prefs.md",
						author: "sess_3",
					})
					const filesAfterDelete = yield* memory.listFiles()
					const readV2AfterDelete = yield* memory.readAtVersion(c2.commitId, "notes/prefs.md")
					const readV1AfterDelete = yield* memory.readAtVersion(c1.commitId, "notes/prefs.md")

					// Unknown commit redaction fails with typed MemoryVersionNotFound.
					const missingError = yield* Effect.flip(
						memory.redactVersion({
							commitId: "0".repeat(64),
							reason: "missing",
							author: "admin",
						}),
					)

					// Zero-copy outputs resolver via RepoStub.
					yield* stub.applyFileChanges({
						refName: "refs/heads/sess_out",
						author: "agent",
						message: "emit outputs",
						writes: [
							{
								path: "mnt/session/outputs/summary.md",
								bytes: encoder.encode("# Summary"),
							},
						],
					})
					const outputs = yield* resolveZeroCopyOutputsFromStub(
						stub,
						"mem_store_1",
						"refs/heads/sess_out",
					)

					return {
						c1,
						c2,
						c3,
						cDelete,
						filesBeforeDelete,
						historyBeforeRedact,
						readV1BeforeRedact,
						readV2,
						historyAfterRedact,
						readV1AfterRedact,
						readV2AfterRedact,
						filesAfterDelete,
						readV2AfterDelete,
						readV1AfterDelete,
						missingError,
						outputs,
					}
				}).pipe(Effect.provide(repoMemory.layer)),
			)

			expect(result.filesBeforeDelete.map((e) => e.path)).toEqual([
				"notes/prefs.md",
				"notes/public.md",
			])
			expect(result.historyBeforeRedact.map((v) => v.commitId)).toEqual([
				result.c3.commitId,
				result.c2.commitId,
				result.c1.commitId,
			])
			expect(result.readV1BeforeRedact).toEqual({ content: "secret-v1", redacted: false })
			expect(result.readV2).toEqual({ content: "clean-v2", redacted: false })

			expect(
				result.historyAfterRedact.find((v) => v.commitId === result.c1.commitId),
			).toMatchObject({
				redacted: true,
				message: "[REDACTED]",
				redactionReason: "PII removed",
			})
			expect(
				result.historyAfterRedact.find((v) => v.commitId === result.c2.commitId),
			).toMatchObject({
				redacted: false,
				message: "updated prefs",
				redactionReason: null,
			})
			expect(result.readV1AfterRedact).toEqual({ content: "[REDACTED]", redacted: true })
			expect(result.readV2AfterRedact).toEqual({ content: "clean-v2", redacted: false })

			expect(result.filesAfterDelete.map((e) => e.path)).toEqual(["notes/public.md"])
			expect(result.readV2AfterDelete).toEqual({ content: "clean-v2", redacted: false })
			expect(result.readV1AfterDelete).toEqual({ content: "[REDACTED]", redacted: true })
			expect(result.missingError).toBeInstanceOf(MemoryVersionNotFound)
			expect(result.missingError._tag).toBe("MemoryVersionNotFound")

			expect(result.outputs).toHaveLength(1)
			expect(result.outputs[0]).toMatchObject({
				lineageId: "mem_store_1",
				refName: "refs/heads/sess_out",
				path: "summary.md",
				size: 9,
			})
		} finally {
			repoMemory.close()
		}
	})

	it("round-trips low-level blob, tree, lease, commit, and grep RPC methods via RepoStub", async () => {
		let clock = 40_000
		const repoMemory = makeRepoClientMemory(() => {
			clock += 10
			return clock
		})
		try {
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const repoClient = yield* RepoClient
					const stub = repoClient.forLineage("lin_lowlevel")
					yield* stub.init("t_acme", "lin_lowlevel")

					const stored = yield* stub.putBlob(encoder.encode("export const marker = 7\n"))
					const missingBefore = yield* stub.hasBlobs([stored.sha256, "f".repeat(64)])
					const loaded = yield* stub.getBlob(stored.sha256)
					const treeId = yield* stub.createTree([
						{ path: "src/index.ts", sha256: stored.sha256, size: stored.size, mode: 0o644 },
					])
					const tree = yield* stub.getTree(treeId)

					const lease = yield* stub.acquireRefLease({
						refName: "refs/heads/main",
						holder: "worker-1",
						ttlMs: 30_000,
					})
					if (!lease.ok) {
						return yield* Effect.die(new Error("Expected lease acquisition to succeed"))
					}

					const committed = yield* stub.commitRef({
						refName: "refs/heads/main",
						treeId,
						author: "worker-1",
						message: "initial commit",
						leaseEpoch: lease.epoch,
					})
					const grep = yield* stub.grepRef({
						refName: "refs/heads/main",
						pattern: "marker = 7",
					})
					const ref = yield* stub.getRef("refs/heads/main")

					return { stored, missingBefore, loaded, tree, committed, grep, ref }
				}).pipe(Effect.provide(repoMemory.layer)),
			)

			expect(result.missingBefore).toEqual(["f".repeat(64)])
			expect(decoder.decode(result.loaded!)).toBe("export const marker = 7\n")
			expect(result.tree).toHaveLength(1)
			expect(result.committed).toMatchObject({
				committed: true,
				commit: { commitId: result.ref?.commitId },
			})
			expect(result.grep.matches).toEqual([
				{ path: "src/index.ts", line: 1, text: "export const marker = 7" },
			])
		} finally {
			repoMemory.close()
		}
	})
})
