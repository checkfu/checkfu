import { MAX_SESSION_RUN_DIFF_FILES, MAX_SESSION_RUN_PATCH_BYTES } from "@checkfu/sdk/Limits"
import type { SessionRunDiffResource } from "@checkfu/sdk/Api"
import { FILE_HEADERS_ONLY, createTwoFilesPatch } from "diff"
import * as Effect from "effect/Effect"
import type { RepoStub } from "../Repo/RepoClient.ts"
import { isSymlinkMode } from "../Repo/RepoStore.ts"
import type { DiffEntry } from "../Repo/RepoStore.ts"

const MAX_COMPARED_FILE_BYTES = 256 * 1024
const MAX_EDIT_LENGTH = 20_000
// Each compared file costs up to two calls to the lineage.
const MAX_COMPARED_FILES = 200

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

/** The path a tree entry has in the session's machine. */
const machinePath = (treePath: string): string => `/${treePath}`

/** The files changed between two commits of a lineage, and a unified diff of the text ones. */
export const diffOfCommits = (
	repo: RepoStub,
	fromCommitId: string | null,
	toCommitId: string | null,
): Effect.Effect<
	Pick<SessionRunDiffResource, "files" | "file_count" | "patch" | "patch_truncated">
> =>
	Effect.gen(function* () {
		const entries =
			toCommitId === null || toCommitId === fromCommitId
				? []
				: yield* repo.diffCommits(fromCommitId, toCommitId)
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
			if (patchBytes >= MAX_SESSION_RUN_PATCH_BYTES || compared >= MAX_COMPARED_FILES) {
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
			const filePatch = createTwoFilesPatch(
				entry.status === "added" ? "/dev/null" : `a${path}`,
				entry.status === "deleted" ? "/dev/null" : `b${path}`,
				before,
				after,
				undefined,
				undefined,
				{ headerOptions: FILE_HEADERS_ONLY, maxEditLength: MAX_EDIT_LENGTH },
			)
			const bytes = filePatch === undefined ? 0 : encoder.encode(filePatch).byteLength
			if (filePatch === undefined || patchBytes + bytes > MAX_SESSION_RUN_PATCH_BYTES) {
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
