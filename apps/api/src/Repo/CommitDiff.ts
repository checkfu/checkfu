import { MAX_SESSION_RUN_DIFF_FILES, MAX_SESSION_RUN_PATCH_BYTES } from "@checkfu/sdk/Limits"
import type { SessionRunDiffResource } from "@checkfu/sdk/Api"
import { FILE_HEADERS_ONLY, createTwoFilesPatch } from "diff"
import * as Effect from "effect/Effect"
import type { RepoStub } from "./RepoClient.ts"
import { isSymlinkMode } from "./RepoStore.ts"
import type { DiffEntry } from "./RepoStore.ts"

const MAX_COMPARED_FILE_BYTES = 256 * 1024
// A comparison's cost grows with the square of its edits, so a file changed more than this is listed without a patch.
const MAX_EDIT_LENGTH = 500
// Each compared file costs up to two calls to the lineage.
const MAX_COMPARED_FILES = 100

const decoder = new TextDecoder("utf-8", { fatal: true })
const encoder = new TextEncoder()

const textOf = (bytes: Uint8Array | null): string | null => {
	if (bytes === null || bytes.includes(0)) {
		return null
	}
	try {
		return decoder.decode(bytes)
	} catch {
		return null
	}
}

const comparable = (entry: DiffEntry): boolean =>
	!isSymlinkMode(entry.mode) &&
	(entry.beforeSize ?? 0) <= MAX_COMPARED_FILE_BYTES &&
	(entry.afterSize ?? 0) <= MAX_COMPARED_FILE_BYTES

// A file that was added or deleted needs no comparison: every line is on one side.
const wholeFilePatch = (path: string, text: string, added: boolean): string => {
	if (text === "") {
		return ""
	}
	const lines = text.split("\n")
	const ended = lines.at(-1) === ""
	const body = ended ? lines.slice(0, -1) : lines
	const sign = added ? "+" : "-"
	return [
		added ? "--- /dev/null" : `--- a${path}`,
		added ? `+++ b${path}` : "+++ /dev/null",
		added ? `@@ -0,0 +1,${body.length} @@` : `@@ -1,${body.length} +0,0 @@`,
		...body.map((line) => `${sign}${line}`),
		...(ended ? [] : [String.raw`\ No newline at end of file`]),
		"",
	].join("\n")
}

/** The path a tree entry has in the session's machine. */
const machinePath = (treePath: string): string => `/${treePath}`

/**
 * The session's own files in its workspace: background processes' output and exit codes, and saved
 * tool results. They are saved with the workspace but are no one's edit, so a diff leaves them out.
 */
export const SESSION_STATE_DIRECTORY = "/workspace/.checkfu"

const isSessionState = (entry: DiffEntry): boolean =>
	machinePath(entry.path).startsWith(`${SESSION_STATE_DIRECTORY}/`)

/** The files changed between two commits of a lineage, and a unified diff of the text ones. */
export const diffOfCommits = (
	repo: Pick<RepoStub, "diffCommits" | "getBlob">,
	fromCommitId: string | null,
	toCommitId: string | null,
	maxPatchBytes: number = MAX_SESSION_RUN_PATCH_BYTES,
): Effect.Effect<
	Pick<SessionRunDiffResource, "files" | "file_count" | "patch" | "patch_truncated">
> =>
	Effect.gen(function* () {
		const entries =
			toCommitId === null || toCommitId === fromCommitId
				? []
				: (yield* repo.diffCommits(fromCommitId, toCommitId)).filter(
						(entry) => !isSessionState(entry),
					)
		const side = (sha256: string | null) =>
			sha256 === null
				? Effect.succeed("")
				: Effect.map(repo.getBlob(sha256), (bytes) => textOf(bytes))
		let patch = ""
		let patchBytes = 0
		let truncated = false
		let compared = 0
		for (const entry of entries) {
			if (!comparable(entry)) {
				continue
			}
			if (patchBytes >= maxPatchBytes || compared >= MAX_COMPARED_FILES) {
				truncated = true
				break
			}
			compared += 1
			const before = yield* side(entry.beforeSha256)
			const after = yield* side(entry.afterSha256)
			if (before === null || after === null) {
				continue
			}
			const path = machinePath(entry.path)
			const filePatch =
				entry.status === "modified"
					? createTwoFilesPatch(`a${path}`, `b${path}`, before, after, undefined, undefined, {
							headerOptions: FILE_HEADERS_ONLY,
							maxEditLength: MAX_EDIT_LENGTH,
						})
					: wholeFilePatch(
							path,
							entry.status === "added" ? after : before,
							entry.status === "added",
						)
			const bytes = filePatch === undefined ? 0 : encoder.encode(filePatch).byteLength
			if (filePatch === undefined || patchBytes + bytes > maxPatchBytes) {
				truncated = true
				continue
			}
			patch += filePatch
			patchBytes += bytes
		}
		return {
			files: entries.slice(0, MAX_SESSION_RUN_DIFF_FILES).map((entry) => ({
				path: machinePath(entry.path),
				status: entry.status,
				size: entry.afterSize,
				previous_size: entry.beforeSize,
			})),
			file_count: entries.length,
			patch,
			patch_truncated: truncated,
		}
	})
