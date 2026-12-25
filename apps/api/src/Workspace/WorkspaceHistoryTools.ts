import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { WorkspaceRestore } from "./WorkspaceShapes.ts"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"

export const HISTORY_TOOL_NAME = "workspace_history"
export const DIFF_TOOL_NAME = "workspace_diff"
export const RESTORE_TOOL_NAME = "workspace_restore"

export const DEFAULT_HISTORY_LIMIT = 20
export const MAX_HISTORY_LIMIT = 100
/** How far back in the workspace's history a diff looks for the commits it is given. */
export const DIFF_HISTORY_WINDOW = 500

const MAX_MESSAGE_LENGTH = 200
const MAX_LISTED_FILES = 200

const CommitId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))

export const HistoryArguments = Schema.Struct({
	limit: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(1),
			Schema.isLessThanOrEqualTo(MAX_HISTORY_LIMIT),
		),
	),
})
export const DiffArguments = Schema.Struct({
	from: Schema.optionalKey(CommitId),
	to: Schema.optionalKey(CommitId),
})
export const RestoreArguments = Schema.Struct({ commit_id: CommitId })

const decodeHistory = Schema.decodeUnknownOption(HistoryArguments)
const decodeDiff = Schema.decodeUnknownOption(DiffArguments)
const decodeRestore = Schema.decodeUnknownOption(RestoreArguments)

export interface WorkspaceCommit {
	readonly commitId: string
	readonly parentId: string | null
	readonly message: string
	readonly createdAt: number
}

export interface WorkspaceCommitDiff {
	readonly files: ReadonlyArray<{
		readonly path: string
		readonly status: "added" | "modified" | "deleted"
		readonly size: number | null
		readonly previous_size: number | null
	}>
	readonly file_count: number
	readonly patch: string
	readonly patch_truncated: boolean
}

interface OutputLimits {
	readonly maxBytes: number
	readonly maxLines: number
}

const NO_COMMITS =
	"This workspace has no saved commits yet. Its files are saved as a commit when the session's machine has started and a turn ends or the machine sleeps."

const said = (text: string): WorkspaceToolResult => ({
	content: [{ type: "text", text }],
	isError: false,
})
const failed = (text: string): WorkspaceToolResult => ({
	content: [{ type: "text", text }],
	isError: true,
})

const encoder = new TextEncoder()
const byteLength = (text: string): number => encoder.encode(text).byteLength

const firstLine = (message: string): string => {
	const line = message.split("\n", 1)[0] ?? ""
	return line.length > MAX_MESSAGE_LENGTH ? `${line.slice(0, MAX_MESSAGE_LENGTH)}...` : line
}

const commitLine = (commit: WorkspaceCommit): string =>
	`${commit.commitId}  ${new Date(commit.createdAt).toISOString()}  ${firstLine(commit.message)}`

/** The saved commits of a workspace, newest first. `commits` is asked for one more than it lists. */
export const workspaceHistory = async (
	args: unknown,
	commits: (limit: number) => Promise<ReadonlyArray<WorkspaceCommit> | null>,
): Promise<WorkspaceToolResult> => {
	const decoded = Option.getOrUndefined(decodeHistory(args))
	if (decoded === undefined) {
		return failed(
			`${HISTORY_TOOL_NAME} takes an optional limit from 1 to ${MAX_HISTORY_LIMIT}, ${DEFAULT_HISTORY_LIMIT} when left out.`,
		)
	}
	const limit = decoded.limit ?? DEFAULT_HISTORY_LIMIT
	const found = (await commits(limit + 1)) ?? []
	if (found.length === 0) {
		return said(NO_COMMITS)
	}
	const listed = found.slice(0, limit)
	return said(
		[
			...listed.map(commitLine),
			...(found.length > limit
				? [`Older commits exist. A higher limit, at most ${MAX_HISTORY_LIMIT}, lists more of them.`]
				: []),
		].join("\n"),
	)
}

const sizeOf = (file: WorkspaceCommitDiff["files"][number]): string => {
	const bytes = file.status === "deleted" ? file.previous_size : file.size
	return bytes === null ? "" : ` (${bytes} bytes)`
}

// Keeps whole lines from the start until one more would pass either limit.
const fitLines = (lines: ReadonlyArray<string>, { maxBytes, maxLines }: OutputLimits) => {
	const kept: Array<string> = []
	let bytes = 0
	for (const line of lines) {
		const next = bytes + byteLength(line) + 1
		if (kept.length >= maxLines || next > maxBytes) {
			return { kept, cut: true }
		}
		kept.push(line)
		bytes = next
	}
	return { kept, cut: false }
}

const PATCH_CUT =
	"The patch is cut short. Compare commits that are closer together, or read the files, to see the rest."
// Room kept for the heading, the notes and the blank lines around the patch.
const RESERVED_BYTES = 1024
const RESERVED_LINES = 8

/** The files changed between two saved commits of a workspace, and a patch of the text ones. */
export const workspaceDiff = async (
	args: unknown,
	steps: {
		/** The newest commits of the workspace, newest first, or null when it saves nothing. */
		readonly commits: (limit: number) => Promise<ReadonlyArray<WorkspaceCommit> | null>
		readonly diff: (
			from: string | null,
			to: string,
			maxPatchBytes: number,
		) => Promise<WorkspaceCommitDiff>
		readonly limits: OutputLimits
	},
): Promise<WorkspaceToolResult> => {
	const decoded = Option.getOrUndefined(decodeDiff(args))
	if (decoded === undefined) {
		return failed(`${DIFF_TOOL_NAME} takes optional from and to commit IDs.`)
	}
	const history = (await steps.commits(DIFF_HISTORY_WINDOW)) ?? []
	const head = history[0]
	if (head === undefined) {
		return said(NO_COMMITS)
	}
	const known = (commitId: string): WorkspaceCommit | undefined =>
		history.find((commit) => commit.commitId === commitId)
	const unknown = (commitId: string): WorkspaceToolResult =>
		failed(
			`${commitId} is not among the last ${DIFF_HISTORY_WINDOW} commits of this workspace. List them with ${HISTORY_TOOL_NAME}.`,
		)
	const to = decoded.to === undefined ? head : known(decoded.to)
	if (to === undefined) {
		return unknown(decoded.to ?? "")
	}
	if (decoded.from !== undefined && known(decoded.from) === undefined) {
		return unknown(decoded.from)
	}
	const from = decoded.from ?? to.parentId
	return diffResult(from, to.commitId, steps)
}

/** The files changed from one commit to another and a patch of the text ones, within `limits`. */
export const diffResult = async (
	from: string | null,
	to: string,
	steps: {
		readonly diff: (
			from: string | null,
			to: string,
			maxPatchBytes: number,
		) => Promise<WorkspaceCommitDiff>
		readonly limits: OutputLimits
	},
): Promise<WorkspaceToolResult> => {
	const heading = `Changes from ${from ?? "an empty workspace"} to ${to}:`
	if (from === to) {
		return said(`${heading} none.`)
	}
	const { maxBytes, maxLines } = steps.limits
	const diff = await steps.diff(from, to, Math.floor(maxBytes / 2))
	if (diff.file_count === 0) {
		return said(`${heading} none.`)
	}
	const files = diff.files
		.slice(0, MAX_LISTED_FILES)
		.map((file) => `${file.status} ${file.path}${sizeOf(file)}`)
	const listed = fitLines(
		[
			`${heading} ${diff.file_count} ${diff.file_count === 1 ? "file" : "files"}.`,
			...files,
			...(diff.file_count > files.length
				? [`${diff.file_count - files.length} more files are not listed.`]
				: []),
		],
		{ maxBytes: Math.floor(maxBytes / 2) - RESERVED_BYTES, maxLines: Math.floor(maxLines / 2) },
	)
	const used = byteLength(listed.kept.join("\n"))
	const patch = fitLines(diff.patch === "" ? [] : diff.patch.trimEnd().split("\n"), {
		maxBytes: maxBytes - used - RESERVED_BYTES,
		maxLines: maxLines - listed.kept.length - RESERVED_LINES,
	})
	return said(
		[
			...listed.kept,
			...(listed.cut ? ["The list of files is cut short."] : []),
			...(patch.kept.length === 0 ? [] : ["", ...patch.kept]),
			...(patch.cut || diff.patch_truncated ? ["", PATCH_CUT] : []),
		].join("\n"),
	)
}

/** Puts a workspace's files back to an earlier saved commit. */
export const workspaceRestore = async (
	args: unknown,
	restore: (commitId: string) => Promise<WorkspaceRestore>,
): Promise<WorkspaceToolResult> => {
	const decoded = Option.getOrUndefined(decodeRestore(args))
	if (decoded === undefined) {
		return failed(
			`${RESTORE_TOOL_NAME} needs commit_id: a commit ID listed by ${HISTORY_TOOL_NAME}.`,
		)
	}
	const outcome = await restore(decoded.commit_id)
	if (outcome.status === "restored") {
		return said(
			`The workspace's files are back to ${decoded.commit_id}. The files as they were just before are saved too, and the newest commit is now ${outcome.commit.id}: list the commits with ${HISTORY_TOOL_NAME} to undo this. The machine was put to sleep, so running processes stopped; the next command starts it from the restored files.`,
		)
	}
	return failed(
		outcome.status === "busy"
			? "A command is still running in the session's machine. Wait for it to finish, then restore again."
			: outcome.status === "not_committed"
				? "The workspace could not be saved as a commit, so nothing was restored. A file over 512 MiB is the usual cause: move it out of the workspace, then restore again."
				: `${decoded.commit_id} is not a saved commit of this workspace. List them with ${HISTORY_TOOL_NAME}; a workspace whose machine has not started has none.`,
	)
}
