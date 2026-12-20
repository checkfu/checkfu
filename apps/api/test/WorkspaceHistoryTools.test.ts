import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { diffOfCommits } from "../src/Repo/CommitDiff.ts"
import { SESSION_STATE_DIRECTORY } from "../src/Workspace/WorkspacePolicy.ts"
import { PROCESS_DIRECTORY } from "../src/Workspace/ProcessTools.ts"
import { toolResultFilePath } from "@checkfu/pi/workspace"
import type { DiffEntry } from "../src/Repo/RepoStore.ts"
import {
	DIFF_HISTORY_WINDOW,
	workspaceDiff,
	workspaceHistory,
	workspaceRestore,
} from "../src/Workspace/WorkspaceHistoryTools.ts"
import type { WorkspaceCommit } from "../src/Workspace/WorkspaceHistoryTools.ts"
import type { WorkspaceRestore } from "../src/Workspace/WorkspaceShapes.ts"
import {
	boundWorkspaceResult,
	workspaceExtension,
	workspaceOutputLimits,
	workspaceToolDeclarations,
} from "../src/Workspace/WorkspaceTools.ts"
import type { WorkspaceToolResult } from "../src/Workspace/WorkspaceTools.ts"

const NO_COMMITS = "This workspace has no saved commits yet."

const commit = (index: number): WorkspaceCommit => ({
	commitId: `c${index}`,
	parentId: index === 1 ? null : `c${index - 1}`,
	message: `save ${index}\nsecond line`,
	createdAt: Date.UTC(2026, 0, index),
})
// Newest first, as the repository lists them.
const commitsTo = (newest: number): ReadonlyArray<WorkspaceCommit> =>
	Array.from({ length: newest }, (_, index) => commit(newest - index))

const textOf = (result: WorkspaceToolResult): string =>
	result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")

const encoder = new TextEncoder()
const blobs = new Map<string, Uint8Array>()
const blob = (text: string): string => {
	const sha = `sha${blobs.size}`
	blobs.set(sha, encoder.encode(text))
	return sha
}
const modified = (path: string, before: string, after: string): DiffEntry => ({
	path,
	status: "modified",
	beforeSha256: blob(before),
	afterSha256: blob(after),
	beforeSize: before.length,
	afterSize: after.length,
	mode: 0o10_0644,
})
const diffing = (entries: ReadonlyArray<DiffEntry>, asked: Array<string> = []) => ({
	commits: async (limit: number) => commitsTo(3).slice(0, limit),
	diff: (from: string | null, to: string, maxPatchBytes: number) => {
		asked.push(`${from} ${to}`)
		return Effect.runPromise(
			diffOfCommits(
				{
					diffCommits: () => Effect.succeed(entries),
					getBlob: (sha256) => Effect.succeed(blobs.get(sha256) ?? null),
				},
				from,
				to,
				maxPatchBytes,
			),
		)
	},
	limits: workspaceOutputLimits("workspace_diff"),
})

describe("Workspace history tools", () => {
	it("lists the saved commits newest first, up to the limit, and says when there are none", async () => {
		const asked: Array<number> = []
		const history = (args: unknown, newest: number) =>
			workspaceHistory(args, async (limit) => {
				asked.push(limit)
				return commitsTo(newest).slice(0, limit)
			})
		expect(await history({}, 3)).toEqual({
			isError: false,
			content: [
				{
					type: "text",
					text: [
						"c3  2026-01-03T00:00:00.000Z  save 3",
						"c2  2026-01-02T00:00:00.000Z  save 2",
						"c1  2026-01-01T00:00:00.000Z  save 1",
					].join("\n"),
				},
			],
		})
		const limited = textOf(await history({ limit: 2 }, 3)).split("\n")
		expect(limited.slice(0, 2).map((line) => line.slice(0, 2))).toEqual(["c3", "c2"])
		expect(limited[2]).toContain("Older commits exist")
		expect(textOf(await history({}, 30)).split("\n")).toHaveLength(21)
		expect(asked).toEqual([21, 3, 21])

		const full = await history({ limit: 100 }, 150)
		expect(boundWorkspaceResult("workspace_history", full)).toBe(full)

		for (const none of [async () => [], async () => null]) {
			const empty = await workspaceHistory({}, none)
			expect(empty.isError).toBe(false)
			expect(textOf(empty)).toContain(NO_COMMITS)
		}
		for (const args of [{ limit: 0 }, { limit: 101 }, { limit: "2" }, { limit: 1.5 }]) {
			expect(await history(args, 3)).toMatchObject({ isError: true })
		}
	})

	it("compares the newest commit with the one before it unless told which commits to compare", async () => {
		const asked: Array<string> = []
		const steps = diffing([modified("workspace/a.txt", "one\n", "two\n")], asked)
		const result = await workspaceDiff({}, steps)
		expect(result.isError).toBe(false)
		expect(textOf(result)).toBe(
			[
				"Changes from c2 to c3: 1 file.",
				"modified /workspace/a.txt (4 bytes)",
				"",
				"--- a/workspace/a.txt",
				"+++ b/workspace/a.txt",
				"@@ -1,1 +1,1 @@",
				"-one",
				"+two",
			].join("\n"),
		)
		await workspaceDiff({ to: "c1" }, steps)
		await workspaceDiff({ from: "c1" }, steps)
		await workspaceDiff({ from: "c3", to: "c1" }, steps)
		expect(asked).toEqual(["c2 c3", "null c1", "c1 c3", "c3 c1"])
		expect(textOf(await workspaceDiff({ to: "c1" }, steps))).toContain(
			"Changes from an empty workspace to c1:",
		)

		asked.length = 0
		expect(textOf(await workspaceDiff({ from: "c3" }, steps))).toBe("Changes from c3 to c3: none.")
		expect(textOf(await workspaceDiff({}, diffing([])))).toBe("Changes from c2 to c3: none.")
		expect(asked).toEqual([])
	})

	it("leaves the session's own files, such as a background process's log, out of a diff", async () => {
		const steps = diffing([
			modified("workspace/.checkfu/processes/p1.log", "", "done-out\n"),
			modified("workspace/.checkfu/tool-results/1/2/output.txt", "", "x\n"),
			modified("workspace/.checkfuel", "a\n", "b\n"),
		])
		const result = await workspaceDiff({}, steps)
		expect(textOf(result).split("\n").slice(0, 2)).toEqual([
			"Changes from c2 to c3: 1 file.",
			"modified /workspace/.checkfuel (2 bytes)",
		])
		const onlyProcess = diffing([modified("workspace/.checkfu/processes/p1.pid", "", "7\n")])
		expect(textOf(await workspaceDiff({}, onlyProcess))).toBe("Changes from c2 to c3: none.")
		expect(PROCESS_DIRECTORY.startsWith(`${SESSION_STATE_DIRECTORY}/`)).toBe(true)
		expect(toolResultFilePath(1, 2, "output.txt").startsWith(`${SESSION_STATE_DIRECTORY}/`)).toBe(
			true,
		)
	})

	it("refuses a commit the workspace's history does not hold, and says when nothing is saved", async () => {
		const asked: Array<string> = []
		const steps = diffing([], asked)
		for (const args of [{ to: "other" }, { from: "other" }, { from: "c1", to: "other" }]) {
			const result = await workspaceDiff(args, steps)
			expect(result.isError).toBe(true)
			expect(textOf(result)).toContain(
				`other is not among the last ${DIFF_HISTORY_WINDOW} commits of this workspace`,
			)
		}
		expect(await workspaceDiff({ from: "" }, steps)).toMatchObject({ isError: true })
		expect(await workspaceDiff({ to: 3 }, steps)).toMatchObject({ isError: true })
		for (const none of [async () => [], async () => null]) {
			const empty = await workspaceDiff({}, { ...steps, commits: none })
			expect(empty.isError).toBe(false)
			expect(textOf(empty)).toContain(NO_COMMITS)
		}
		expect(asked).toEqual([])
	})

	it("keeps a large diff within what one call can return", async () => {
		const limits = workspaceOutputLimits("workspace_diff")
		const within = (result: WorkspaceToolResult) => {
			expect(result.isError).toBe(false)
			expect(boundWorkspaceResult("workspace_diff", result)).toBe(result)
			expect(encoder.encode(textOf(result)).byteLength).toBeLessThanOrEqual(limits.maxBytes)
			expect(textOf(result).split("\n").length).toBeLessThanOrEqual(limits.maxLines)
		}
		const lines = (count: number, word: string) =>
			Array.from({ length: count }, (_, index) => `${word} ${index}`).join("\n")

		const manyFiles = await workspaceDiff(
			{},
			diffing(
				Array.from({ length: 400 }, (_, index) =>
					modified(`workspace/dir/file-${index}.txt`, lines(40, "old"), lines(40, "new")),
				),
			),
		)
		within(manyFiles)
		expect(textOf(manyFiles)).toContain("Changes from c2 to c3: 400 files.")
		expect(textOf(manyFiles)).toContain("200 more files are not listed.")
		expect(textOf(manyFiles)).toContain("+++ b/workspace/dir/file-0.txt")
		expect(textOf(manyFiles)).toContain("The patch is cut short.")

		const manyLines = await workspaceDiff(
			{},
			diffing([modified("workspace/long.txt", "", lines(3000, "added"))]),
		)
		within(manyLines)
		expect(textOf(manyLines)).toContain("modified /workspace/long.txt")
		expect(textOf(manyLines)).toContain("The patch is cut short.")

		const oneBigFile = await workspaceDiff(
			{},
			diffing([
				modified("workspace/big.txt", "x".repeat(100_000), "y".repeat(100_000)),
				modified("workspace/small.txt", "one\n", "two\n"),
			]),
		)
		within(oneBigFile)
		expect(textOf(oneBigFile)).toContain("+++ b/workspace/small.txt")
		expect(textOf(oneBigFile)).not.toContain("+++ b/workspace/big.txt")
		expect(textOf(oneBigFile)).toContain("The patch is cut short.")
	})

	it("restores a commit and tells the model how the restore went", async () => {
		const asked: Array<string> = []
		const restore = (args: unknown, outcome: WorkspaceRestore) =>
			workspaceRestore(args, async (commitId) => {
				asked.push(commitId)
				return outcome
			})
		const restored = await restore(
			{ commit_id: "c1" },
			{ status: "restored", commit: { id: "c4", message: "restore c1", created_at: 5 } },
		)
		expect(restored.isError).toBe(false)
		expect(textOf(restored)).toContain("back to c1")
		expect(textOf(restored)).toContain("the newest commit is now c4")

		const busy = await restore({ commit_id: "c1" }, { status: "busy" })
		expect(busy.isError).toBe(true)
		expect(textOf(busy)).toContain("still running")

		const unknown = await restore({ commit_id: "nope" }, { status: "unknown_commit" })
		expect(unknown.isError).toBe(true)
		expect(textOf(unknown)).toContain("nope is not a saved commit of this workspace")
		expect(asked).toEqual(["c1", "c1", "nope"])

		for (const args of [{}, { commit_id: "" }, { commit_id: 1 }]) {
			expect(await restore(args, { status: "busy" })).toMatchObject({ isError: true })
		}
		expect(asked).toHaveLength(3)
	})

	it("declares the history tools, and lets only the two that read run again or side by side", async () => {
		const declared = await workspaceToolDeclarations()
		const named = (name: string) => declared.find((tool) => tool.name === name)
		expect(named("workspace_history")?.parameters).toMatchObject({
			properties: { limit: { type: "integer" } },
		})
		expect(named("workspace_history")?.parameters.required ?? []).toEqual([])
		expect(Object.keys(named("workspace_diff")?.parameters.properties ?? {})).toEqual([
			"from",
			"to",
		])
		expect(named("workspace_diff")?.parameters.required ?? []).toEqual([])
		expect(named("workspace_restore")?.parameters).toMatchObject({ required: ["commit_id"] })
		expect(
			["workspace_history", "workspace_diff", "workspace_restore"].map(
				(name) => named(name)?.parallel === true,
			),
		).toEqual([true, true, false])
		const { tools } = workspaceExtension(declared, () => Promise.reject(new Error("not called")))
		expect(
			(tools ?? [])
				.filter(({ name }) => name.startsWith("workspace_"))
				.map(({ name, replay }) => [name, replay]),
		).toEqual([
			["workspace_history", "safe"],
			["workspace_diff", "safe"],
			["workspace_restore", "unsafe"],
		])
	})
})
