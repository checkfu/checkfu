import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { OUTBOX_FLUSH_JOB_ID, makeRepoLineageController } from "../src/Repo/RepoLineage.do.ts"
import {
	MAX_CACHED_BLOB_BYTES,
	MAX_R2_CONCURRENCY,
	MAX_TREE_PATH_LENGTH,
	MAX_TREE_ROOT_BYTES,
	RepoBlobOutOfScope,
	RepoCommitMissingBlobs,
	RepoParentConflict,
	RepoTreeTooLarge,
	commitOutcome,
	lineageBlobKey,
	makeRepoStore,
	putStreamBuffered,
} from "../src/Repo/RepoStore.ts"
import type { RepoR2Port, TreeEntry } from "../src/Repo/RepoStore.ts"
import { makeMemoryR2 as memoryR2Port } from "../src/Repo/RepoClientMemory.ts"
import { comparePaths } from "../src/Repo/TreeChunks.ts"
import type { TreeChange } from "../src/Repo/TreeChunks.ts"
import { REPO_MIGRATIONS } from "../src/Repo/RepoMigrations.ts"
import { applyMigrations, assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
import { rowNumber, sqlOne } from "../src/Sqlite/SqlStorage.ts"
import { sha256Hex } from "../src/Sha256Hex.ts"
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
	it("enforces monotonic migrations and lineage R2 key separation", () => {
		expect(() => assertMonotonicMigrations(REPO_MIGRATIONS)).not.toThrow()
		expect(lineageBlobKey("t1", "lin_1", "a".repeat(64))).toBe(`blobs/t1/lin_1/${"a".repeat(64)}`)
	})

	it("commits a ref, flushes R2 outbox with <=6 concurrency, and recovers from R2 errors", async () => {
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

			const treeId = await store.createTree([
				{ path: "a.txt", sha256: shas[0]!, size: 14, mode: 0o644 },
			])
			const committed = await store.commitRef({
				refName: "refs/heads/main",
				treeId,
				author: "agent",
				message: "valid",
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
			expect(
				store.forkRef({ newRefName: "refs/forks/sess_fork", sourceCommitId: "", ifMissing: true })
					.commitId,
			).toBe(c1.commit.commitId)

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

	it("stores a blob again after a collection that was cut once R2 had deleted it", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		try {
			let cut = true
			const store = makeRepoStore(sql, {
				...r2.port,
				deleteMany: async (keys) => {
					await r2.port.deleteMany(keys)
					if (cut) {
						throw new Error("cut")
					}
				},
			})
			store.ensureLineage("t_acme", "lin_cut")
			const contents = [new Uint8Array(300 * 1024).fill(7), new TextEncoder().encode("small")]
			const put = async () => {
				const shas: Array<string> = []
				for (const bytes of contents) {
					shas.push((await store.putBlob(bytes)).sha256)
				}
				await store.flushR2Outbox(Date.now() + 1000)
				return shas
			}
			const shas = await put()
			expect(r2.objects.size).toBe(2)
			await expect(store.collectGarbage()).rejects.toThrow("cut")
			expect(r2.objects.size).toBe(0)
			expect(store.hasBlobs(shas)).toEqual(shas)
			await put()
			expect(r2.objects.size).toBe(2)
			expect(store.hasBlobs(shas)).toEqual([])

			await expect(store.collectGarbage()).rejects.toThrow("cut")
			cut = false
			expect((await store.collectGarbage()).deletedBlobs).toBe(2)
			expect((await store.collectGarbage()).deletedBlobs).toBe(0)
		} finally {
			close()
		}
	})

	it("lists a directory of a ref's head a page at a time, and its history from a commit back", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		let clock = 5000
		try {
			const store = makeRepoStore(sql, r2.port, { now: () => clock })
			store.ensureLineage("t_acme", "lin_list")
			const text = (value: string) => new TextEncoder().encode(value)
			const commits: Array<string> = []
			for (const writes of [
				[
					{ path: "workspace", bytes: new Uint8Array(), mode: 0o4_0755 },
					{ path: "workspace/src/app.ts", bytes: text("app\n") },
					{ path: "workspace/src/lib/util.ts", bytes: text("util\n") },
				],
				[
					{ path: "workspace/readme.md", bytes: text("read me\n") },
					{ path: "workspace/link", bytes: text("readme.md"), mode: 0o12_0777 },
					{ path: "workspace/empty", bytes: new Uint8Array(), mode: 0o4_0755 },
				],
				[{ path: "workspace/src-old.ts", bytes: text("old\n") }],
			]) {
				clock += 10
				const { commit } = await store.applyFileChanges({
					refName: "refs/heads/main",
					author: "agent",
					message: `save ${commits.length + 1}`,
					writes,
				})
				commits.push(commit.commitId)
			}
			const list = (path: string, after?: string, limit = 10) =>
				store.listDirectoryAtRef({
					refName: "refs/heads/main",
					path,
					limit,
					...(after === undefined ? {} : { after }),
				})

			expect(list("")).toEqual({
				entries: [{ name: "workspace", type: "directory", size: null }],
				nextAfter: null,
			})
			const first = list("workspace", undefined, 3)
			expect(first).toEqual({
				entries: [
					{ name: "empty", type: "directory", size: null },
					{ name: "link", type: "symlink", size: 9 },
					{ name: "readme.md", type: "file", size: 8 },
				],
				nextAfter: "readme.md",
			})
			expect(list("/workspace/", "readme.md", 3)).toEqual({
				entries: [
					{ name: "src", type: "directory", size: null },
					{ name: "src-old.ts", type: "file", size: 4 },
				],
				nextAfter: null,
			})
			expect(list("workspace/src")?.entries.map((entry) => entry.name)).toEqual(["app.ts", "lib"])
			expect(list("workspace/empty")).toEqual({ entries: [], nextAfter: null })
			expect(list("workspace/readme.md")).toBeNull()
			expect(list("workspace/sr")).toBeNull()
			expect(list("nowhere")).toBeNull()
			expect(store.listDirectoryAtRef({ refName: "refs/heads/none", path: "", limit: 5 })).toEqual({
				entries: [],
				nextAfter: null,
			})

			expect(store.entryAtRef("refs/heads/main", "/workspace/readme.md")).toMatchObject({
				path: "workspace/readme.md",
				size: 8,
			})
			expect(store.entryAtRef("refs/heads/main", "workspace/missing")).toBeNull()

			const ids = (page: ReadonlyArray<{ readonly commitId: string }>) =>
				page.map((commit) => commit.commitId)
			expect(ids(store.listCommitHistory("refs/heads/main", 2))).toEqual([commits[2], commits[1]])
			expect(ids(store.listCommitHistory("refs/heads/main", 2, commits[1]))).toEqual([commits[0]])
			expect(store.listCommitHistory("refs/heads/main", 2, commits[0])).toEqual([])
			expect(store.listCommitHistory("refs/heads/main", 2, "0".repeat(64))).toEqual([])

			// A search reads files only, and takes its query as text, not as a pattern.
			const found = await store.grepRef({
				refName: "refs/heads/main",
				query: "read",
				pathPrefix: "workspace",
			})
			expect(found.matches).toEqual([{ path: "workspace/readme.md", line: 1, text: "read me" }])
			expect((await store.grepRef({ refName: "refs/heads/main", query: ".*" })).matches).toEqual([])
		} finally {
			close()
		}
	})

	it("reads only the chunks a listed directory or a changed file is in", async () => {
		const testSql = makeTestDoSql()
		try {
			let chunkReads = 0
			const store = makeRepoStore(
				{
					...testSql.sql,
					exec: (query, ...bindings) => {
						if (query.includes("SELECT entries_json FROM tree_chunks")) {
							chunkReads += 1
						}
						return testSql.sql.exec(query, ...bindings)
					},
				},
				makeMemoryR2().port,
			)
			store.ensureLineage("t_tree", "lin_tree")
			const text = (value: string) => new TextEncoder().encode(value)
			const { sha256 } = await store.putBlob(text("x"))
			const file = (path: string): TreeEntry => ({ path, sha256, size: 1, mode: 0o644 })
			const many = (directory: string) =>
				Array.from({ length: 5000 }, (_, index) =>
					file(`${directory}/f${String(index).padStart(5, "0")}`),
				)
			const treeId = await store.createTree([
				...many("a/deep"),
				...many("b"),
				file("c/\u{1F600}"),
				file("c/\uFF5E"),
				file("c-d/one"),
				...many("c/z"),
				file("c0"),
			])
			const from = await store.commitRef({
				refName: "refs/heads/main",
				treeId,
				author: "agent",
				message: "many",
			})
			const to = await store.applyFileChanges({
				refName: "refs/heads/main",
				author: "agent",
				message: "one",
				writes: [{ path: "b/f02500", bytes: text("y") }],
			})
			const counted = <A>(read: () => A) => {
				chunkReads = 0
				return { result: read(), chunkReads }
			}
			const list = (path: string) =>
				store
					.listDirectoryAtRef({ refName: "refs/heads/main", path, limit: 10_000 })
					?.entries.map(({ name }) => name)

			const root = counted(() => list(""))
			expect(root.result).toEqual(["a", "b", "c", "c-d", "c0"])
			expect(root.chunkReads).toBeLessThan(12)
			const mixed = counted(() => list("c"))
			expect(mixed.result).toEqual(["z", "\u{1F600}", "\uFF5E"])
			expect(mixed.chunkReads).toBeLessThan(8)
			expect(list("b")).toHaveLength(5000)
			expect(list("c-d")).toEqual(["one"])
			expect(list("c/missing")).toBeUndefined()

			const diff = counted(() => store.diffCommits(from.commit.commitId, to.commit.commitId))
			expect(diff.result).toMatchObject([{ path: "b/f02500", status: "modified" }])
			expect(diff.chunkReads).toBeLessThan(5)
		} finally {
			testSql.close()
		}
	})

	it("searches a cloned repository's files and not its git data, unless the search starts inside it", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		try {
			const store = makeRepoStore(sql, r2.port)
			store.ensureLineage("t_acme", "lin_git")
			const text = (value: string) => new TextEncoder().encode(value)
			await store.applyFileChanges({
				refName: "refs/heads/main",
				author: "agent",
				message: "clone",
				writes: [
					{ path: "workspace/Hello-World/README", bytes: text("Hello World!\n") },
					{
						path: "workspace/Hello-World/.git/config",
						bytes: text('[remote "origin"]\n\turl = https://github.com/octocat/Hello-World\n'),
					},
					{
						path: "workspace/Hello-World/.git/logs/HEAD",
						bytes: text("clone: from Hello-World\n"),
					},
				],
			})
			const search = async (pathPrefix: string) =>
				(
					await store.grepRef({
						refName: "refs/heads/main",
						query: "Hello",
						pathPrefix,
						maxMatches: 1,
					})
				).matches
			expect(await search("workspace")).toEqual([
				{ path: "workspace/Hello-World/README", line: 1, text: "Hello World!" },
			])
			expect((await store.grepRef({ refName: "refs/heads/main", query: "Hello" })).matches).toEqual(
				[{ path: "workspace/Hello-World/README", line: 1, text: "Hello World!" }],
			)
			expect(await search("workspace/Hello-World/.git")).toEqual([
				{
					path: "workspace/Hello-World/.git/config",
					line: 2,
					text: "\turl = https://github.com/octocat/Hello-World",
				},
			])
		} finally {
			close()
		}
	})

	it("keeps the files of every change that is applied side by side", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeRepoStore(sql, makeMemoryR2().port)
			store.ensureLineage("t_acme", "lin_beside")
			const refName = "refs/heads/main"
			const change = (path: string, deletes: ReadonlyArray<string> = []) =>
				store.applyFileChanges({
					refName,
					author: "agent",
					message: path,
					writes: [{ path, bytes: new TextEncoder().encode(path) }],
					deletes,
				})
			await change("old.txt")
			await Promise.all([change("a.txt"), change("b.txt", ["old.txt"]), change("c.txt")])
			expect(store.entriesOfRef(refName).map(({ path }) => path)).toEqual([
				"a.txt",
				"b.txt",
				"c.txt",
			])
			expect(store.listCommitHistory(refName, 10)).toHaveLength(4)
		} finally {
			close()
		}
	})

	it("stops a search on the first unavailable object and counts the read", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = makeMemoryR2()
		const refName = "refs/heads/main"
		try {
			let reads = 0
			const store = makeRepoStore(
				sql,
				{
					...r2.port,
					get: async (key) => {
						reads++
						return r2.port.get(key)
					},
				},
				{ maxSqliteCacheBytes: 0 },
			)
			store.ensureLineage("t_acme", "lin_search")
			await store.applyFileChanges({
				refName,
				author: "agent",
				message: "save",
				writes: ["one", "two"].map((path, i) => ({
					path,
					bytes: new Uint8Array(MAX_CACHED_BLOB_BYTES + 1).fill(97 + i),
				})),
			})
			r2.objects.clear()
			reads = 0
			const result = await store.grepRef({ refName, query: "missing", maxR2Fetches: 1 })
			expect(reads).toBe(1)
			expect(result).toMatchObject({ r2Fetches: 1, truncated: true, unavailable: true })
		} finally {
			close()
		}
	})

	it("runs 0-VM file tools (read/write/delete/diff/restore) and bounded 0-VM grep with wake hint", async () => {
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
			const c2 = await store.applyFileChanges({
				refName: "refs/heads/main",
				author: "agent",
				message: "edit src/app.ts",
				writes: [
					{ path: "src/app.ts", bytes: new TextEncoder().encode("export const needle = 42\n") },
				],
			})
			expect(store.diffCommits(c1.commit.commitId, c2.commit.commitId)).toMatchObject([
				{ path: "src/app.ts", status: "modified" },
			])

			// Restore back to c1
			clock += 10
			const restoredCommit = await store.restoreCommit({
				refName: "refs/heads/main",
				targetCommitId: c1.commit.commitId,
				author: "agent",
			})
			expect(restoredCommit).toMatchObject({
				parentId: c2.commit.commitId,
				treeId: c1.commit.treeId,
			})
			expect(store.getRef("refs/heads/main")?.commitId).toBe(restoredCommit?.commitId)
			// Restoring to the head changes nothing, and a commit outside the ref's history is refused.
			expect(
				await store.restoreCommit({
					refName: "refs/heads/main",
					targetCommitId: restoredCommit?.commitId ?? "",
					author: "agent",
				}),
			).toEqual(restoredCommit)
			const elsewhere = await store.applyFileChanges({
				refName: "refs/heads/other",
				author: "agent",
				message: "another ref",
				writes: [{ path: "x.txt", bytes: new TextEncoder().encode("x\n") }],
			})
			expect(
				await store.restoreCommit({
					refName: "refs/heads/main",
					targetCommitId: elsewhere.commit.commitId,
					author: "agent",
				}),
			).toBeNull()
			expect(store.getRef("refs/heads/main")?.commitId).toBe(restoredCommit?.commitId)
			const restored = await store.readFileAtRef("refs/heads/main", "src/app.ts")
			expect(new TextDecoder().decode(restored!.bytes)).toBe("export const needle = 1\n")

			// Bounded 0-VM grep: when R2 fetch budget is 1 and cache is empty (budget 0), stops cleanly and reports the search as cut short.
			store.pruneBlobCache(0)
			const bounded = await store.grepRef({
				refName: "refs/heads/main",
				query: "needle",
				maxR2Fetches: 1,
			})
			expect(bounded.r2Fetches).toBe(1)
			expect(bounded.truncated).toBe(true)

			// Higher budget scans everything and finds both matches.
			const full = await store.grepRef({
				refName: "refs/heads/main",
				query: "needle",
				maxR2Fetches: 10,
			})
			expect(full.matches).toEqual([
				{ path: "docs/a.md", line: 1, text: "needle in docs" },
				{ path: "src/app.ts", line: 1, text: "export const needle = 1" },
			])
			expect(full.truncated).toBe(false)
		} finally {
			close()
		}
	})

	it("merges two forks that changed the same and different files, and goes on from what it merged", async () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeRepoStore(sql, makeMemoryR2().port, {
				now: () => {
					clock += 1
					return clock
				},
			})
			store.ensureLineage("t_acme", "lin_merge")
			const main = "refs/heads/main"
			const edit = async (
				refName: string,
				files: Readonly<Record<string, string>>,
				deletes: ReadonlyArray<string> = [],
			) =>
				(
					await store.applyFileChanges({
						refName,
						author: "agent",
						message: "edit",
						writes: Object.entries(files).map(([path, text]) => ({
							path: `workspace/${path}`,
							bytes: new TextEncoder().encode(text),
						})),
						deletes: deletes.map((path) => `workspace/${path}`),
					})
				).commit.commitId
			const merge = (label: string) =>
				store.mergeRef({
					refName: main,
					sourceRef: `refs/heads/${label}`,
					label,
					author: "merge",
					message: `merge ${label}`,
				})
			const filesOf = async () =>
				Object.fromEntries(
					await Promise.all(
						store.entriesOfRef(main).map(async ({ path }) => {
							const file = await store.readFileAtRef(main, path)
							return [
								path.slice("workspace/".length),
								new TextDecoder().decode(file?.bytes),
							] as const
						}),
					),
				)
			const start = await edit(main, {
				"list.txt": "one\ntwo\nthree\n",
				"title.txt": "draft\n",
				"old.txt": "old\n",
				"logo.bin": "\0base",
				"repo/.git/index": "base",
			})
			for (const label of ["a", "b"]) {
				store.forkRef({ sourceCommitId: start, newRefName: `refs/heads/${label}` })
			}
			await edit(
				"refs/heads/a",
				{
					"list.txt": "ONE\ntwo\nthree\n",
					"title.txt": "from a\n",
					"a.txt": "a\n",
					"logo.bin": "\0a",
					"repo/.git/index": "a",
				},
				["old.txt"],
			)
			await edit("refs/heads/b", {
				"list.txt": "one\ntwo\nTHREE\n",
				"title.txt": "from b\n",
				"b.txt": "b\n",
				"logo.bin": "\0b",
			})

			const first = await merge("a")
			expect(first.conflicts).toEqual([])
			expect(first.commit).toMatchObject({ parentId: start, message: "merge a" })
			const second = await merge("b")
			expect(second.changed).toEqual(["workspace/b.txt", "workspace/list.txt"])
			expect(second.conflicts).toEqual([
				{ path: "workspace/logo.bin", reason: "not_text" },
				{ path: "workspace/title.txt", reason: "changed_apart", incoming: "workspace/title.txt.b" },
			])
			expect(await filesOf()).toEqual({
				"a.txt": "a\n",
				"b.txt": "b\n",
				"list.txt": "ONE\ntwo\nTHREE\n",
				"logo.bin": "\0a",
				"repo/.git/index": "base",
				"title.txt": "from a\n",
				"title.txt.b": "from b\n",
			})

			// A second merge brings only what is new, so a settled conflict does not come back.
			await edit(main, { "title.txt": "settled\n" }, ["title.txt.b"])
			const later = await edit("refs/heads/b", { "b.txt": "b again\n" })
			expect(await merge("b")).toMatchObject({ changed: ["workspace/b.txt"], conflicts: [] })
			expect(store.mergeBounds(main, "refs/heads/b")).toEqual({ base: later, head: later })
			expect((await merge("b")).commit).toBeNull()

			// A restore undoes the merges after its commit, and they can be made again.
			await store.restoreCommit({ refName: main, targetCommitId: start, author: "restore" })
			expect(await filesOf()).toMatchObject({ "title.txt": "draft\n", "old.txt": "old\n" })
			expect(await merge("a")).toMatchObject({ conflicts: [] })
			expect(await filesOf()).toMatchObject({ "title.txt": "from a\n", "a.txt": "a\n" })
		} finally {
			close()
		}
	})

	it("keeps both versions when one side deleted what the other changed, and a file in a folder's way", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeRepoStore(sql, makeMemoryR2().port)
			store.ensureLineage("t_acme", "lin_merge_deletes")
			const change = (
				refName: string,
				writes: Readonly<Record<string, string>>,
				deletes: ReadonlyArray<string> = [],
			) =>
				store.applyFileChanges({
					refName,
					author: "agent",
					message: "edit",
					writes: Object.entries(writes).map(([path, text]) => ({
						path,
						bytes: new TextEncoder().encode(text),
					})),
					deletes,
				})
			const start = await change("refs/heads/main", {
				"workspace/x.txt": "x\n",
				"workspace/y.txt": "y\n",
				"workspace/z": "z\n",
			})
			store.forkRef({ sourceCommitId: start.commit.commitId, newRefName: "refs/heads/c" })
			await change("refs/heads/c", { "workspace/x.txt": "child\n", "workspace/new": "file\n" }, [
				"workspace/y.txt",
				"workspace/z",
			])
			await change("refs/heads/c", { "workspace/z/in.txt": "now a folder\n" })
			await change(
				"refs/heads/main",
				{
					"workspace/y.txt": "parent\n",
					"workspace/new/in.txt": "folder\n",
					"workspace/x.txt.c": "the parent's own\n",
				},
				["workspace/x.txt"],
			)
			const merged = await store.mergeRef({
				refName: "refs/heads/main",
				sourceRef: "refs/heads/c",
				label: "c",
				author: "merge",
				message: "merge c",
			})
			expect(merged.conflicts).toEqual([
				{ path: "workspace/y.txt", reason: "deleted_there" },
				{ path: "workspace/new", reason: "in_the_way" },
				{ path: "workspace/x.txt", reason: "deleted_here", incoming: "workspace/x.txt.c.2" },
			])
			expect(store.entriesOfRef("refs/heads/main").map(({ path }) => path)).toEqual([
				"workspace/new/in.txt",
				"workspace/x.txt.c",
				"workspace/x.txt.c.2",
				"workspace/y.txt",
				"workspace/z/in.txt",
			])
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
			const lateSha = await sha256Hex(lateBytes)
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

	it("commits changes as the tree a full listing makes, storing only the chunks they reach", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeRepoStore(sql, makeMemoryR2().port)
			store.ensureLineage("t_acme", "lin_changes")
			const ref = "refs/heads/main"
			const blobs = await Promise.all(
				["one", "two", "three", "four", "five"].map(async (text) => {
					const bytes = new TextEncoder().encode(text)
					return { bytes, sha256: await sha256Hex(bytes), size: bytes.byteLength }
				}),
			)
			const grantAll = () =>
				Promise.all(blobs.map((blob) => store.uploadBlob(ref, blob.sha256, blob.size, blob.bytes)))
			let seed = 7
			const random = (below: number) => {
				seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
				return (seed >>> 8) % below
			}
			const directories = ["src", "lib", "é", "😀", "z", "a-b", "A", "src/deep"]
			const randomPath = () => `${directories[random(directories.length)]}/${random(500)}`
			const expected = new Map<string, TreeEntry>()
			const changesOf = (changes: ReadonlyArray<TreeChange>): AsyncIterable<TreeChange> =>
				(async function* () {
					yield* changes
				})()
			const chunkRows = () =>
				rowNumber(sqlOne(sql, "SELECT COUNT(*) AS n FROM tree_chunks") ?? {}, "n")
			let head: string | null = null
			let lastRare: { readonly path: string; readonly sha256: string } | undefined
			for (let round = 0; round < 24; round += 1) {
				const touched = new Map<string, TreeChange>()
				const count = round === 0 ? 3000 : round % 6 === 5 ? 1 : 50 + random(400)
				for (let index = 0; index < count; index += 1) {
					const path = randomPath()
					const blob = blobs[random(blobs.length)] ?? blobs[0]
					if (blob === undefined) {
						throw new Error("no blob")
					}
					touched.set(
						path,
						random(4) === 0
							? { path, entry: null }
							: { path, entry: { path, sha256: blob.sha256, size: blob.size, mode: 0o10_0644 } },
					)
				}
				// A blob only one path holds, for a round, so that the ref stops holding it after.
				const rareBytes = new TextEncoder().encode(`round ${round}`)
				const rare = { path: `rare/${round}`, sha256: await sha256Hex(rareBytes) }
				if (count > 1) {
					await store.uploadBlob(ref, rare.sha256, rareBytes.byteLength, rareBytes)
					touched.set(rare.path, {
						path: rare.path,
						entry: { ...rare, size: rareBytes.byteLength, mode: 0o10_0644 },
					})
					if (lastRare !== undefined) {
						touched.set(lastRare.path, { path: lastRare.path, entry: null })
					}
				}
				const changes = [...touched.values()].toSorted((a, b) => comparePaths(a.path, b.path))
				for (const change of changes) {
					if (change.entry === null) {
						expected.delete(change.path)
					} else {
						expected.set(change.path, change.entry)
					}
				}
				await grantAll()
				const rowsBefore = chunkRows()
				const made = await store.commitChanges({
					refName: ref,
					author: "a",
					message: `round ${round}`,
					parentCommitId: head,
					replace: round === 0,
					changes: changesOf(changes),
				})
				head = made.commit.commitId
				expect(made.commit.treeId, `round ${round}`).toBe(
					await store.createTree([...expected.values()]),
				)
				if (count === 1) {
					expect(chunkRows() - rowsBefore).toBeLessThanOrEqual(2)
					continue
				}
				expect(await store.getRefBlob(ref, rare.sha256), `round ${round}`).not.toBeNull()
				if (lastRare !== undefined) {
					expect(await store.getRefBlob(ref, lastRare.sha256), `round ${round}`).toBeNull()
				}
				lastRare = rare
			}
			// A change just past where a chunk ends leaves the next chunk to start somewhere else.
			const pathBefore = (path: string) =>
				[...expected.keys()]
					.filter((key) => comparePaths(key, path) < 0)
					.toSorted(comparePaths)
					.at(-1) ?? ""
			for (const [chunk, change] of [
				[
					1,
					(last: string): TreeChange => ({
						path: `${last}!`,
						entry: {
							...(expected.get(last) ?? { sha256: "", size: 0, mode: 0 }),
							path: `${last}!`,
						},
					}),
				],
				[3, (last: string): TreeChange => ({ path: last, entry: null })],
			] as const) {
				const treeId = store.getCommit(head ?? "")?.treeId ?? ""
				const root = JSON.parse(
					String(
						sqlOne(sql, "SELECT chunks_json FROM trees WHERE tree_id = ?", treeId)?.chunks_json,
					),
				) as ReadonlyArray<{ readonly first: string }>
				const made = change(pathBefore(root[chunk]?.first ?? ""))
				if (made.entry === null) {
					expected.delete(made.path)
				} else {
					expected.set(made.path, made.entry)
				}
				await grantAll()
				const committed = await store.commitChanges({
					refName: ref,
					author: "a",
					message: "edge",
					parentCommitId: head,
					replace: false,
					changes: changesOf([made]),
				})
				head = committed.commit.commitId
				expect(committed.commit.treeId, made.path).toBe(
					await store.createTree([...expected.values()]),
				)
			}
			expect(expected.size).toBeGreaterThan(1000)
			expect(rowNumber(sqlOne(sql, "SELECT COUNT(*) AS n FROM blob_grants") ?? {}, "n")).toBe(0)
		} finally {
			close()
		}
	}, 60_000)

	it("lets a commit name only blobs its ref holds or was sent, at their size", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeRepoStore(sql, makeMemoryR2().port)
			store.ensureLineage("t_acme", "lin_grants")
			const bytes = new TextEncoder().encode("only for other")
			const sha = await sha256Hex(bytes)
			const put = (path: string, size = bytes.byteLength): TreeChange => ({
				path,
				entry: { path, sha256: sha, size, mode: 0o10_0644 },
			})
			const commit = (
				refName: string,
				changes: ReadonlyArray<TreeChange>,
				parentCommitId: string | null = null,
			) =>
				store.commitChanges({
					refName,
					author: "a",
					message: "m",
					parentCommitId,
					replace: false,
					changes: (async function* () {
						yield* changes
					})(),
				})

			expect(
				await store.uploadBlob("refs/heads/other", sha, bytes.byteLength, bytes),
			).toMatchObject({
				alreadyGranted: false,
			})
			expect(store.unsentBlobs("refs/heads/other", [sha])).toEqual([])
			expect(store.unsentBlobs("refs/heads/main", [sha])).toEqual([sha])
			await expect(commit("refs/heads/main", [put("x.txt")])).rejects.toBeInstanceOf(
				RepoBlobOutOfScope,
			)
			expect(await commitOutcome(commit("refs/heads/main", [put("x.txt")]))).toMatchObject({
				committed: false,
				refused: "blob_out_of_scope",
			})

			expect(
				(await store.uploadBlob("refs/heads/main", sha, bytes.byteLength, bytes)).alreadyGranted,
			).toBe(false)
			expect(
				(await store.uploadBlob("refs/heads/main", sha, bytes.byteLength, bytes)).alreadyGranted,
			).toBe(true)
			await expect(commit("refs/heads/main", [put("x.txt", 1)])).rejects.toThrow(/bytes/u)
			const first = await commit("refs/heads/main", [put("x.txt")])
			expect(sqlOne(sql, "SELECT ref_name FROM blob_grants")).toEqual({
				ref_name: "refs/heads/other",
			})
			expect(store.unsentBlobs("refs/heads/main", [sha])).toEqual([])

			// The head holds the blob now, so a later commit may name it again without sending it.
			const second = await commit("refs/heads/main", [put("y.txt")], first.commit.commitId)
			expect(store.getTree(second.commit.treeId)?.map((entry) => entry.path)).toEqual([
				"x.txt",
				"y.txt",
			])
			await expect(
				commit("refs/heads/main", [put("z.txt")], first.commit.commitId),
			).rejects.toBeInstanceOf(RepoParentConflict)

			// A blob granted to a ref is kept until the ref commits or goes.
			const lone = new TextEncoder().encode("sent, never committed")
			const loneSha = await sha256Hex(lone)
			await store.uploadBlob("refs/heads/lone", loneSha, lone.byteLength, lone)
			await store.collectGarbage()
			expect(store.hasBlobs([loneSha])).toEqual([])
			await store.deleteRefsAndGc(["refs/heads/lone"])
			expect(store.hasBlobs([loneSha])).toEqual([loneSha])
			expect(
				sqlOne(sql, "SELECT COUNT(*) AS n FROM blob_grants WHERE ref_name = ?", "refs/heads/lone"),
			).toEqual({ n: 0 })
		} finally {
			close()
		}
	})

	it("keeps the trees a lineage stored before trees were chunked", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			applyMigrations(sql, REPO_MIGRATIONS.slice(0, 1), 1)
			const bytes = new TextEncoder().encode("legacy")
			const sha = await sha256Hex(bytes)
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
			expect(store.migrationReport.applied).toEqual([2, 3, 4])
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
			const sha = await sha256Hex(large)
			const key = lineageBlobKey("t_acme", "lin_stream", sha)

			await expect(
				store.uploadBlob("refs/heads/main", sha, large.byteLength, streamOf(large.slice().fill(4))),
			).rejects.toThrow(/mismatch/u)
			await expect(
				store.uploadBlob("refs/heads/main", sha, large.byteLength, streamOf(large.subarray(1))),
			).rejects.toThrow(/declared/u)
			expect(r2.objects.has(key)).toBe(false)
			expect(store.hasBlobs([sha])).toEqual([sha])

			expect(
				await store.uploadBlob("refs/heads/main", sha, large.byteLength, streamOf(large)),
			).toMatchObject({
				size: large.byteLength,
				deduplicated: false,
			})
			expect(r2.objects.get(key)?.byteLength).toBe(large.byteLength)
			expect(store.sqliteCacheBytes()).toBe(0)
			// A blob already stored is still checked against the bytes sent under its name.
			await expect(
				store.uploadBlob("refs/heads/main", sha, large.byteLength, streamOf(large.slice().fill(4))),
			).rejects.toThrow(/mismatch/u)
			expect(r2.objects.get(key)).toEqual(large)
			expect(
				await store.uploadBlob("refs/heads/main", sha, large.byteLength, streamOf(large)),
			).toMatchObject({
				deduplicated: true,
			})

			// A small blob given as a stream is cached and queued like one given whole.
			const small = new TextEncoder().encode("small")
			const smallSha = await sha256Hex(small)
			expect(
				await store.uploadBlob("refs/heads/main", smallSha, small.byteLength, streamOf(small)),
			).toMatchObject({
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

	it("enforces commitRef CAS expectedParentId atomically across concurrent commits", async () => {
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
					getAlarm: () => armed.at(-1) ?? null,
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
			expect(armed).toEqual([clock + 2000])
			await Effect.runPromise(wake().resume())
			expect(armed).toEqual([clock + 2000])
			armed.push(clock + 500)
			await Effect.runPromise(wake().resume())
			expect(armed).toEqual([clock + 2000, clock + 500])
			armed.length = 0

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

it("keeps a replacement upload when the old claim completes for the same blob and deadline", async () => {
	const { sql, db, close } = makeTestDoSql()
	try {
		const r2 = makeMemoryR2()
		let release!: () => void
		let started!: () => void
		const uploading = new Promise<void>((resolve) => {
			started = resolve
		})
		const first = makeRepoStore(
			sql,
			{
				...r2.port,
				put: async () => {
					started()
					await new Promise<void>((resolve) => {
						release = resolve
					})
				},
			},
			{ now: () => 1000 },
		)
		first.ensureLineage("t_acme", "lin_root")
		const { sha256 } = await first.putBlob(new TextEncoder().encode("same bytes"))
		const old = first.flushR2Outbox(1000)
		await uploading
		sql.exec("DELETE FROM r2_outbox WHERE sha256=?", sha256)
		sql.exec("INSERT INTO r2_outbox(sha256,queued_at,next_attempt_at) VALUES (?,1000,1000)", sha256)
		let finish!: () => void
		let replaced!: () => void
		const replacing = new Promise<void>((resolve) => {
			replaced = resolve
		})
		const fresh = makeRepoStore(
			sql,
			{
				...r2.port,
				put: async () => {
					replaced()
					await new Promise<void>((resolve) => {
						finish = resolve
					})
				},
			},
			{ now: () => 1000 },
		)
		const pending = fresh.flushR2Outbox(1000)
		await replacing
		release()
		const stale = await old
		const during = db.prepare("SELECT r2_synced FROM blobs_index WHERE sha256=?").get(sha256)
		finish()
		expect(await pending).toMatchObject({ flushed: 1, remaining: 0 })
		expect(stale).toMatchObject({ flushed: 0, remaining: 1 })
		expect(during).toMatchObject({ r2_synced: 0 })
		expect(
			db.prepare("SELECT r2_synced FROM blobs_index WHERE sha256=?").get(sha256),
		).toMatchObject({ r2_synced: 1 })
	} finally {
		close()
	}
})
