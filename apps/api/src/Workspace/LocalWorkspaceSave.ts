import type { CommitOutcome } from "../Repo/RepoStore.ts"
import { comparePaths } from "../Repo/TreeChunks.ts"
import type { StoredFiles } from "./WorkspaceMachine.ts"

/**
 * What the session object's own files hold that its lineage does not. Before a machine starts, the
 * file tools write there; the turn's end saves them as a commit of the session's ref.
 * `Unsaved.base` is the commit of the previous such save, or null before the first.
 */
export type LocalSave =
	| { readonly _tag: "Unsaved"; readonly base: string | null }
	| { readonly _tag: "Saved"; readonly commit: string }

export const afterLocalWrite = (save: LocalSave | undefined): LocalSave =>
	save === undefined
		? { _tag: "Unsaved", base: null }
		: save._tag === "Saved"
			? { _tag: "Unsaved", base: save.commit }
			: save

/**
 * Whether the local files are the whole workspace and newer than the ref: true only while the ref
 * holds nothing but earlier local saves. A fork's commit, a restore or a machine's save make the
 * ref the truth instead.
 */
export const localAhead = (save: LocalSave | undefined, agentCommit: string | undefined) =>
	save?._tag === "Unsaved" && (save.base ?? undefined) === agentCommit

/**
 * Whether the session object's own files are the whole workspace: the session has no commit yet,
 * or its commit is the last local save or the one the local writes started from. After a fork's
 * commit, a restore or a machine's save they are stale, and the file tools work in the machine.
 */
export const localIsWorkspace = (save: LocalSave | undefined, agentCommit: string | undefined) =>
	agentCommit === undefined ||
	(save !== undefined && (save._tag === "Saved" ? save.commit : save.base) === agentCommit)

export interface LocalSaveRepo {
	readonly unsentBlobs: (
		refName: string,
		shas: ReadonlyArray<string>,
	) => Promise<ReadonlyArray<string>>
	readonly uploadBlob: (
		refName: string,
		sha256: string,
		size: number,
		body: Uint8Array,
	) => Promise<void>
	readonly commitChanges: (
		input: {
			readonly refName: string
			readonly author: string
			readonly message: string
			readonly parentCommitId: string | null
			readonly replace: boolean
			readonly maxBytes: number
		},
		changes: ReadableStream<Uint8Array>,
	) => Promise<CommitOutcome>
}

interface LocalEntry {
	readonly path: string
	readonly sha256: string
	readonly mode: number
	readonly bytes: Uint8Array
}

const FILE_MODE = 0o10_0000
const SYMLINK_MODE = 0o12_0000
const DIRECTORY_MODE = 0o4_0000
const ROOT_MARKER_PERMISSIONS = 0o755

const bytesOf = async (body: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> =>
	new Uint8Array(await new Response(body).arrayBuffer())

const sha256Of = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
	Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("")

const isMissing = (error: unknown) =>
	typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"

const entriesOf = async (
	files: StoredFiles,
	roots: ReadonlyArray<string>,
): Promise<ReadonlyArray<LocalEntry>> => {
	const entries: Array<LocalEntry> = []
	const empty = new Uint8Array()
	const emptySha256 = await sha256Of(empty)
	const directory = (path: string, mode: number): LocalEntry => ({
		path: path.slice(1),
		sha256: emptySha256,
		mode: DIRECTORY_MODE | mode,
		bytes: empty,
	})
	const statOf = (path: string) =>
		files.lstat(path).catch((error: unknown) => {
			if (isMissing(error)) {
				return undefined
			}
			throw error
		})
	const visitChildren = async (path: string): Promise<number> => {
		const items = await files.readdir(path)
		for (const item of items) {
			await visit(`${path}/${item.name}`)
		}
		return items.length
	}
	const visit = async (path: string): Promise<void> => {
		const stat = await statOf(path)
		if (stat === undefined) {
			return
		}
		if (stat.isDirectory) {
			if ((await visitChildren(path)) === 0) {
				entries.push(directory(path, stat.mode & 0o777))
			}
			return
		}
		const bytes = stat.isSymbolicLink
			? new TextEncoder().encode(await files.readlink(path))
			: await bytesOf(await files.readFile(path))
		entries.push({
			path: path.slice(1),
			sha256: await sha256Of(bytes),
			mode: stat.isSymbolicLink ? SYMLINK_MODE : FILE_MODE | (stat.mode & 0o777),
			bytes,
		})
	}
	// Each root is marked by a directory entry at its path, as the workspace agent saves it.
	for (const root of roots) {
		entries.push(directory(root, ROOT_MARKER_PERMISSIONS))
		if ((await statOf(root))?.isDirectory === true) {
			await visitChildren(root)
		}
	}
	return entries.sort((a, b) => comparePaths(a.path, b.path))
}

/**
 * Commits the files under `roots` as the whole tree of `refName` on top of `parentCommitId`,
 * sending only the blobs the ref does not hold yet.
 */
export const saveLocalWorkspace = async (input: {
	readonly files: StoredFiles
	readonly roots: ReadonlyArray<string>
	readonly repo: LocalSaveRepo
	readonly refName: string
	readonly parentCommitId: string | null
	readonly turn: number
	readonly maxBytes: number
}): Promise<CommitOutcome> => {
	const entries = await entriesOf(input.files, input.roots)
	const unsent = new Set(
		await input.repo.unsentBlobs(input.refName, [...new Set(entries.map((entry) => entry.sha256))]),
	)
	for (const entry of entries) {
		if (unsent.delete(entry.sha256)) {
			await input.repo.uploadBlob(input.refName, entry.sha256, entry.bytes.byteLength, entry.bytes)
		}
	}
	const lines = entries
		.map(({ path, sha256, bytes, mode }) =>
			JSON.stringify({ path, sha256, size: bytes.byteLength, mode }),
		)
		.join("\n")
	return input.repo.commitChanges(
		{
			refName: input.refName,
			author: "workspace",
			message: `Files written in turn ${input.turn}`,
			parentCommitId: input.parentCommitId,
			replace: true,
			maxBytes: input.maxBytes,
		},
		new Blob([lines]).stream(),
	)
}
