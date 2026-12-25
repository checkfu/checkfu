import { UNCOMMITTED } from "./WorkspaceShapes.ts"
import type { MergeConflict } from "../Repo/RefMerge.ts"
import type { MergeBounds, RefMerge } from "../Repo/RepoStore.ts"
import { diffResult } from "./WorkspaceHistoryTools.ts"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"

/** A subagent whose saved files its parent reads. */
export interface SubagentWorkspace {
	readonly id: string
	readonly refName: string
	/** What the model is told beside the answer, or empty. */
	readonly note: string
}

/** What the subagent changed that its parent does not hold: from `base` to `head`. */
type Bounds = () => Promise<MergeBounds>

const said = (lines: ReadonlyArray<string>): WorkspaceToolResult => ({
	content: [{ type: "text", text: lines.filter((line) => line !== "").join("\n") }],
	isError: false,
})

const nothingNew = (subagent: SubagentWorkspace): WorkspaceToolResult =>
	said([subagent.note, `Subagent ${subagent.id} has saved no changes that you do not have.`])

/** Shows what a subagent changed since it started, or since it was last merged. */
export const diffSubagent = async (
	subagent: SubagentWorkspace,
	steps: { readonly bounds: Bounds } & Parameters<typeof diffResult>[2],
): Promise<WorkspaceToolResult> => {
	const { base, head } = await steps.bounds()
	if (head === null || head === base) {
		return nothingNew(subagent)
	}
	const diff = await diffResult(base, head, steps)
	return subagent.note === ""
		? diff
		: { ...diff, content: [{ type: "text", text: subagent.note }, ...diff.content] }
}

const conflictLine = ({ path, reason, incoming }: MergeConflict): string => {
	const beside = incoming === undefined ? "" : ` The subagent's version is in /${incoming}.`
	switch (reason) {
		case "changed_apart":
			return `/${path}: you both changed the same lines. Your version stays.${beside}`
		case "deleted_here":
			return `/${path}: you deleted it and the subagent changed it.${beside}`
		case "deleted_there":
			return `/${path}: the subagent deleted it and you changed it. Your version stays.`
		case "not_text":
			return `/${path}: you both changed it, and it is not text or is too large to merge. Your version stays.`
		case "in_the_way":
			return `/${path}: a file or folder of yours is in the way of the subagent's version, which was not written.`
	}
}

const count = (total: number, noun: string): string => `${total} ${noun}${total === 1 ? "" : "s"}`

/** Merges what a subagent changed into its parent's workspace and says what came of each file. */
export const mergeSubagent = async (
	subagent: SubagentWorkspace,
	steps: {
		readonly bounds: Bounds
		readonly merge: () => Promise<RefMerge | "busy" | keyof typeof UNCOMMITTED | undefined>
	},
): Promise<WorkspaceToolResult> => {
	const { base, head } = await steps.bounds()
	if (head === null || head === base) {
		return nothingNew(subagent)
	}
	const merged = await steps.merge()
	if (merged === undefined || typeof merged === "string") {
		return {
			content: [
				{
					type: "text",
					text:
						merged === "busy"
							? "A command is still running in the session's machine. Wait for it to finish, then merge again."
							: merged === undefined
								? "This workspace has no commit to merge into, so nothing was merged."
								: `Your workspace could not be saved as a commit, so nothing was merged. ${UNCOMMITTED[merged]}`,
				},
			],
			isError: true,
		}
	}
	const { commit, changed, conflicts } = merged
	return said([
		subagent.note,
		commit === null
			? conflicts.length === 0
				? `Your workspace already holds every change of subagent ${subagent.id}.`
				: `Nothing from subagent ${subagent.id} was merged.`
			: `Merged subagent ${subagent.id} into your workspace as commit ${commit.commitId}: ${count(changed.length, "file")} changed.`,
		...changed.map((path) => `/${path}`),
		...(conflicts.length === 0
			? []
			: [`${count(conflicts.length, "conflict")} to settle:`, ...conflicts.map(conflictLine)]),
		commit !== null &&
		conflicts.some(({ reason }) => reason === "not_text" || reason === "in_the_way")
			? "A later merge does not offer a version that was not written again. Ask the subagent to save it under another name, then merge."
			: "",
		commit === null || commit.parentId === null
			? ""
			: `To undo the merge, call workspace_restore with commit_id ${commit.parentId}.`,
		"The machine was put to sleep, so running processes stopped; the next command starts it again.",
	])
}
