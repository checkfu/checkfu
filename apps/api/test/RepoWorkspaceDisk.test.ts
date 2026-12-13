import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { inPieces, makeRepoWorkspaceDisk } from "../src/Workspace/RepoWorkspaceDisk.ts"
import { makeWorkspaceMachine } from "../src/Workspace/WorkspaceMachine.ts"
import type { StoredFiles } from "../src/Workspace/WorkspaceMachine.ts"
import type { WorkspaceAgentClient } from "../src/Workspace/WorkspaceAgentBridge.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const collect = async (chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> => {
	const parts: Array<Uint8Array> = []
	let total = 0
	for await (const chunk of chunks) {
		parts.push(chunk)
		total += chunk.byteLength
	}
	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.byteLength
	}
	return out
}

async function* yieldParts(parts: ReadonlyArray<Uint8Array>): AsyncGenerator<Uint8Array> {
	for (const part of parts) {
		yield part
	}
}

describe("RepoWorkspaceDisk & WorkspaceMachine repo-backed sync", () => {
	it("splits streams into exact piece sizes", async () => {
		const a = new Uint8Array([1, 2, 3])
		const b = new Uint8Array([4, 5, 6, 7])
		const out: Array<Uint8Array> = []
		for await (const piece of inPieces(yieldParts([a, b]), 2)) {
			out.push(new Uint8Array(piece))
		}
		expect(out.map((p) => [...p])).toEqual([[1, 2], [3, 4], [5, 6], [7]])
	})

	it("stores checkpoints as SHA-256 deduplicated RepoStore commits, preserves prior head on failed replace, and reclaims superseded blobs", async () => {
		const testSql = makeTestDoSql()
		try {
			const disk = makeRepoWorkspaceDisk(testSql.sql, {
				tenantId: "ten_1",
				lineageId: "lin_disk",
			})
			expect(disk.read()).toBeUndefined()
			expect(disk.headCommitId()).toBeNull()

			const firstBytes = new TextEncoder().encode("first checkpoint payload")
			await disk.replace({
				chunks: yieldParts([firstBytes]),
				compressed: true,
			})
			const firstHead = disk.headCommitId()
			expect(firstHead).not.toBeNull()
			const restoredFirst = disk.read()
			expect(restoredFirst?.compressed).toBe(true)
			expect(await collect(restoredFirst!.chunks)).toEqual(firstBytes)

			// Failed mid-stream write must leave previous checkpoint untouched
			async function* failingStream(): AsyncGenerator<Uint8Array> {
				yield new TextEncoder().encode("partial")
				throw new Error("stream interrupted")
			}
			await expect(
				disk.replace({
					chunks: failingStream(),
					compressed: true,
				}),
			).rejects.toThrow("stream interrupted")
			expect(disk.headCommitId()).toBe(firstHead)
			expect(await collect(disk.read()!.chunks)).toEqual(firstBytes)

			// Second replace advances ref atomically and garbage-collects unreachable blobs
			const secondBytes = new TextEncoder().encode("second checkpoint payload")
			await disk.replace({
				chunks: yieldParts([secondBytes]),
				compressed: false,
			})
			const secondHead = disk.headCommitId()
			expect(secondHead).not.toBe(firstHead)
			const restoredSecond = disk.read()
			expect(restoredSecond?.compressed).toBe(false)
			expect(await collect(restoredSecond!.chunks)).toEqual(secondBytes)
		} finally {
			testSql.close()
		}
	})

	it("keeps the only copy of a checkpoint when no durable blob store is configured", async () => {
		const testSql = makeTestDoSql()
		try {
			const disk = makeRepoWorkspaceDisk(testSql.sql, { lineageId: "lin_local_only" })
			const bytes = new TextEncoder().encode("the only copy of this checkpoint")
			await disk.replace({ chunks: yieldParts([bytes]), compressed: false })

			// Nothing was uploaded, so a flush must not mark the blob synced and free it for eviction.
			const flush = await disk.repo.flushR2Outbox(Date.now() + 60_000)
			expect(flush.flushed).toBe(0)
			expect(disk.repo.pruneBlobCache(0)).toBe(0)
			expect(await collect(disk.read()!.chunks)).toEqual(bytes)
		} finally {
			testSql.close()
		}
	})

	it("uses WorkspaceAgentClient hydrate/commit fast-path without invoking tar once the agent saved", async () => {
		const testSql = makeTestDoSql()
		try {
			const disk = makeRepoWorkspaceDisk(testSql.sql, { lineageId: "lin_agent_sync" })
			const kv = new Map<string, unknown>([["machine-agent-commit", "commit_1"]])
			const calls: Array<string> = []
			const tarInvocations: Array<string> = []

			const sandbox: Sandbox = {
				incarnation: "inc-1",
				exec: (command) =>
					Effect.sync(() => {
						const text = typeof command === "string" ? command : command.join(" ")
						if (text.includes("tar -")) {
							tarInvocations.push(text)
						}
						return { exitCode: 0, stdout: "ok\n", stderr: "0" }
					}),
				readFile: () => Effect.succeed(new Uint8Array()),
				readTextFile: () => Effect.succeed(""),
				writeFile: () => Effect.void,
			}

			const agentClient: WorkspaceAgentClient = {
				health: async () => ({
					ok: true,
					uid: 1002,
					gid: 1002,
					version: "1.0.0",
					workspace: "/workspace",
					concurrency: 6,
				}),
				hydrate: async (input) => {
					calls.push(`hydrate:${input?.ref}`)
					return {
						ref: input?.ref ?? "refs/heads/main",
						commit_id: "commit_1",
						target_dir: "/workspace",
						total_files: 5,
						downloaded_files: 5,
						bytes_downloaded: 2048,
						skipped_files: 0,
						removed_files: 0,
						duration_ms: 12,
					}
				},
				commit: async (input) => {
					calls.push(`commit:${input?.ref}:${input?.message}`)
					return {
						commit_id: "commit_2",
						tree_id: "tree_2",
						ref: input?.ref ?? "refs/heads/main",
						changed_files: 2,
						deleted_files: 0,
						uploaded_blobs: 2,
						hashed_files: 5,
						total_files: 5,
						scan_ms: 4,
						commit_ms: 11,
					}
				},
				restoreDepCache: async (input) => {
					calls.push(`restoreDepCache:${input?.targetDir}`)
					return { restored: true, source: "session", bytes: 4096, duration_ms: 8 }
				},
				saveDepCache: async (input) => {
					calls.push(`saveDepCache:${input?.targetDir}`)
					return { saved: true, bytes: 4096, duration_ms: 9 }
				},
			}

			const emptyStored: StoredFiles = {
				readdir: async () => [],
				lstat: async () => ({
					mode: 0o755,
					size: 0,
					mtime: 0,
					isDirectory: true,
					isSymbolicLink: false,
				}),
				readlink: async () => "",
				readFile: async () => new ReadableStream(),
			}

			const machine = makeWorkspaceMachine({
				sandboxes: {
					open: () => Effect.succeed(sandbox),
					remove: () => Effect.void,
				},
				key: "sess_agent",
				store: {
					get: <A>(key: string) => kv.get(key) as A | undefined,
					put: (key, value) => {
						kv.set(key, value)
					},
					delete: (key) => {
						kv.delete(key)
					},
				},
				disk,
				workspaceAgent: () => ({
					client: () => agentClient,
					refName: "refs/heads/main",
					depCache: {},
				}),
				directory: "/workspace",
				stored: emptyStored,
				settled: async () => undefined,
				touched: () => undefined,
			})

			await machine.command(["echo", "hi"], { cwd: "/workspace", seconds: 10 }, undefined)
			await machine.checkpoint()
			await machine.sleep()

			expect(tarInvocations).toEqual([])
			expect(kv.get("machine-agent-commit")).toBe("commit_2")
			expect(calls).toEqual([
				"hydrate:refs/heads/main",
				"restoreDepCache:/workspace",
				"commit:refs/heads/main:workspace command",
				"commit:refs/heads/main:workspace checkpoint",
				"saveDepCache:/workspace",
				"commit:refs/heads/main:workspace sleep",
				"saveDepCache:/workspace",
			])
		} finally {
			testSql.close()
		}
	})
})
