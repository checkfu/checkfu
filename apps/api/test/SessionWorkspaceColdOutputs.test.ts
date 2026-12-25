import { setTimeout } from "node:timers/promises"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { vi } from "vitest"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import type { SessionWorkspaceShape } from "../src/Workspace/SessionWorkspace.do.ts"
import { AGENT_COMMIT } from "../src/Workspace/WorkspaceMachine.ts"
import { SqliteMockWorkspace, makeWorkspaceHarness } from "./SessionWorkspaceHarness.ts"

vi.mock("@cloudflare/computer", async () => ({
	Workspace: (await import("./SessionWorkspaceHarness.ts")).SqliteMockWorkspace,
	PASSTHROUGH_WALK_LIMIT: 1000,
}))

const lsWorkspace = (ws: SessionWorkspaceShape, turn = 1) =>
	Effect.runPromise(
		ws.runTool({ id: "call-ls", name: "ls", arguments: { path: "/workspace" } }, { turn }, 1),
	)

describe("SessionWorkspace cold listOutputs fast-path", () => {
	it("returns empty outputs on an unused cold workspace without creating vfs_nodes or writing local-writes KV", async () => {
		using h = makeWorkspaceHarness("sess_cold_unused")
		const ws = await h.boot()
		const opensBefore = SqliteMockWorkspace.opens
		h.clearLogs()
		expect(await Effect.runPromise(ws.listOutputs(1))).toEqual({ ok: true, files: [], skipped: [] })
		expect(SqliteMockWorkspace.opens).toBe(opensBefore)
		expect(h.hasVfsTable()).toBe(false)
		expect(h.kv.has("local-writes")).toBe(false)
		expect(h.kvPuts).not.toContain("local-writes")
	})

	it("keeps listOutputs fast-pathed after read-only tools and script outputs both before and after DO restart", async () => {
		using h = makeWorkspaceHarness("sess_readonly_tool")
		const ws1 = await h.boot()
		expect((await lsWorkspace(ws1)).isError).toBe(false)
		expect(
			await Effect.runPromise(
				ws1.writeScriptOutput("/workspace/.scripts/run.sh", "echo hi", { turn: 1 }, "script:1"),
			),
		).toBeUndefined()
		expect(h.hasVfsTable()).toBe(true)
		expect(h.kv.get("local-writes")).toBe(false)
		for (const [ws, turn] of [
			[ws1, 1],
			[await h.boot(), 2],
		] as const) {
			const opensBefore = SqliteMockWorkspace.opens
			h.clearLogs()
			expect(await Effect.runPromise(ws.listOutputs(turn))).toEqual({
				ok: true,
				files: [],
				skipped: [],
			})
			expect(SqliteMockWorkspace.opens).toBe(opensBefore)
			expect(h.sqlQueries).toEqual([])
		}
	})

	it("scans outputs after a mutating write tool immediately and after DO restart, and resets on discard", async () => {
		using h = makeWorkspaceHarness("sess_mutating_write")
		const ws1 = await h.boot()
		const writeRes = await Effect.runPromise(
			ws1.runTool(
				{
					id: "call-write",
					name: "write",
					arguments: { path: "/mnt/session/outputs/out.txt", content: "hello output" },
				},
				{ turn: 1 },
				1,
			),
		)
		expect(writeRes.isError).toBe(false)
		expect(h.kv.get("local-writes")).toBe(true)
		for (const [ws, turn] of [
			[ws1, 1],
			[await h.boot(), 2],
		] as const) {
			expect(await Effect.runPromise(ws.listOutputs(turn))).toMatchObject({
				ok: true,
				files: [{ path: "out.txt", size: 12 }],
				skipped: [],
			})
		}
		await Effect.runPromise(ws1.discard("sess_mutating_write"))
		expect(h.kv.has("local-writes")).toBe(false)
		const opensBefore = SqliteMockWorkspace.opens
		h.clearLogs()
		expect(await Effect.runPromise(ws1.listOutputs(3))).toEqual({
			ok: true,
			files: [],
			skipped: [],
		})
		expect(SqliteMockWorkspace.opens).toBe(opensBefore)
		expect(h.sqlQueries).toEqual([])
	})

	it("falls back to scanning outputs on a legacy pre-deploy DO with vfs_nodes and no local-writes KV key", async () => {
		for (const readFirst of [false, true]) {
			using h = makeWorkspaceHarness(`sess_legacy_${readFirst}`)
			const legacy = new SqliteMockWorkspace({ storage: h.storage })
			await legacy.fs.mkdir("/mnt/session/outputs", { recursive: true })
			await legacy.fs.writeFile("/mnt/session/outputs/legacy.txt", "from-legacy")
			expect(h.hasVfsTable()).toBe(true)
			expect(h.kv.has("local-writes")).toBe(false)
			const ws = await h.boot()
			if (readFirst) {
				expect((await lsWorkspace(ws)).isError).toBe(false)
				expect(h.kv.get("local-writes")).toBe(true)
			}
			expect(await Effect.runPromise(ws.listOutputs(1))).toMatchObject({
				ok: true,
				files: [{ path: "legacy.txt", size: 11 }],
				skipped: [],
			})
		}
	})

	it("returns null for superseded or interrupted turns even on a cold workspace", async () => {
		for (const [id, interrupt, checkTurn] of [
			["sess_superseded", false, 1],
			["sess_interrupted", true, 2],
		] as const) {
			using h = makeWorkspaceHarness(id)
			const ws = await h.boot()
			expect(await Effect.runPromise(ws.enter({ turn: 2 }))).toBe(true)
			if (interrupt) {
				await Effect.runPromise(ws.interrupt({ turn: 2 }))
			}
			const opensBefore = SqliteMockWorkspace.opens
			expect(await Effect.runPromise(ws.listOutputs(checkTurn))).toBeNull()
			expect(SqliteMockWorkspace.opens).toBe(opensBefore)
			expect(h.hasVfsTable()).toBe(false)
		}
	})
})

const answering =
	<Args extends ReadonlyArray<unknown>, A>(method: (...args: Args) => Effect.Effect<A>) =>
	(...args: Args) =>
		Effect.runPromise(method(...args))

describe("a file written while a restore is made", () => {
	it("waits for the restore and then goes to the machine, in a session that never started one", async () => {
		const events: Array<string> = []
		const asked = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const machineOpened = Promise.withResolvers<void>()
		const lineage = makeRepoClientMemory().service.forLineage("lin_1")
		const refName = "refs/heads/main"
		using h = makeWorkspaceHarness("sess_write_in_restore", {
			sandboxes: {
				open: () =>
					Effect.suspend(() => {
						events.push("machine opened")
						machineOpened.resolve()
						return Effect.never
					}),
				remove: () => Effect.void,
			},
			api: {
				artifactMounts: async () => [],
				memoryMounts: async () => [],
				newWorkPaused: async () => false,
				recordWorkspaceCommit: async () => undefined,
				workspaceStorage: async () => ({
					tenantId: "ten_1",
					lineageId: "lin_1",
					refName,
					headCommitId: null,
				}),
			},
			repo: {
				init: answering(lineage.init),
				unsentBlobs: answering(lineage.unsentBlobs),
				uploadBlob: answering(lineage.uploadBlob),
				commitChanges: answering(lineage.commitChanges),
				restoreCommit: async (input: Parameters<typeof lineage.restoreCommit>[0]) => {
					if (input.targetCommitId !== "missing") {
						asked.resolve()
						await release.promise
						events.push("restored")
					}
					return Effect.runPromise(lineage.restoreCommit(input))
				},
			},
		})
		h.kv.set("environment-config", {
			turn: 1,
			config: { type: "cloud", networking: { type: "unrestricted" } },
			environment_id: "env_1",
		})
		const ws = await h.boot()
		const write = (path: string, taskId: number, signal?: AbortSignal) =>
			Effect.runPromise(
				ws.runTool(
					{ id: `call_${taskId}`, name: "write", arguments: { path, content: path } },
					{ turn: 1 },
					taskId,
				),
				{ signal },
			)
		const restore = (commitId: string) => Effect.runPromise(ws.restore(commitId, 1))

		// Every restore saves the files first, so one to an unknown commit leaves the first commit.
		expect(await write("/workspace/first.txt", 1)).toMatchObject({ isError: false })
		expect(await restore("missing")).toEqual({ status: "unknown_commit" })
		const [first] = await Effect.runPromise(lineage.listCommitHistory(refName, 1))
		expect(await write("/workspace/second.txt", 2)).toMatchObject({ isError: false })

		const restoring = restore(first?.commitId ?? "")
		await asked.promise
		const interrupted = new AbortController()
		const late = write("/workspace/late.txt", 3, interrupted.signal).catch(() => undefined)
		await Promise.race([late, setTimeout(50)])
		expect(events).toEqual([])
		release.resolve()
		expect(await restoring).toMatchObject({ status: "restored" })
		await machineOpened.promise
		expect(events).toEqual(["restored", "machine opened"])
		interrupted.abort()

		const history = await Effect.runPromise(lineage.listCommitHistory(refName, 10))
		expect(history).toHaveLength(3)
		expect(h.kv.get(AGENT_COMMIT)).toBe(history[0]?.commitId)
		expect(
			h.storage.sql
				.exec("SELECT path FROM vfs_nodes WHERE path LIKE '/workspace/%.txt' ORDER BY path")
				.toArray()
				.map(({ path }) => path),
		).toEqual(["/workspace/first.txt", "/workspace/second.txt"])
	})
})
