import type { WorkspaceRestore } from "./WorkspaceShapes.ts"

interface RestoredCommit {
	readonly commitId: string
	readonly message: string
	readonly createdAt: number
}

/**
 * Puts a session's saved workspace back to an earlier commit. The machine is put to sleep first,
 * which saves its files, so the restore is a commit on top of them and the next machine starts
 * from it. It waits for the work that ends a turn, such as saving its outputs, and refuses only
 * while the machine still runs a command after that. A workspace that could only be saved as an
 * archive, such as one with a file too large for a commit, is refused too, since a commit made on
 * top of the last one would leave out what only the archive holds.
 */
export const restoreWorkspace = async (steps: {
	readonly saves: () => Promise<boolean>
	readonly turnWorkEnded: () => Promise<void>
	readonly busy: () => boolean
	readonly sleep: () => Promise<boolean>
	/** Whether the files as last saved are a commit. */
	readonly committed: () => boolean
	readonly restore: () => Promise<RestoredCommit | null>
	readonly adopt: (commitId: string) => void
	readonly record: (commitId: string) => Promise<void>
}): Promise<WorkspaceRestore> => {
	if (!(await steps.saves())) {
		return { status: "unknown_commit" }
	}
	await steps.turnWorkEnded()
	if (steps.busy()) {
		return { status: "busy" }
	}
	await steps.sleep()
	if (!steps.committed()) {
		return { status: "not_committed" }
	}
	const commit = await steps.restore()
	if (commit === null) {
		return { status: "unknown_commit" }
	}
	steps.adopt(commit.commitId)
	await steps.record(commit.commitId)
	return {
		status: "restored",
		commit: { id: commit.commitId, message: commit.message, created_at: commit.createdAt },
	}
}
