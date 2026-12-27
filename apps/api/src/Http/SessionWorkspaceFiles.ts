import { MAX_WORKSPACE_FILE_CONTENT_BYTES } from "@checkfu/sdk/Limits"
import type {
	SessionWorkspaceCommit,
	SessionWorkspaceEntry,
	SessionWorkspaceFile,
	SessionWorkspaceSearch,
} from "@checkfu/sdk/Api"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Stream from "effect/Stream"
import type { ByteRange } from "../Files/ByteRange.ts"
import type { LineageBlobs, RepoStub } from "../Repo/RepoClient.ts"
import { isDirectoryMode, MAX_CACHED_BLOB_BYTES } from "../Repo/RepoStore.ts"
import { ERROR_CODES } from "./Api.ts"
import { reject } from "./HttpHelpers.ts"
import { listPage } from "./Listing.ts"
import { serveBytes } from "./ServedBytes.ts"

/** Where a session saves its workspace: its ref in its lineage. */
export interface SavedWorkspace {
	readonly repo: RepoStub
	readonly tenantId: string
	readonly lineageId: string
	readonly refName: string
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const encodeContent = (bytes: Uint8Array) => {
	try {
		return { encoding: "utf8" as const, content: decoder.decode(bytes) }
	} catch {
		return { encoding: "base64" as const, content: Base64.encode(bytes) }
	}
}

/** The path a tree entry has in the session's machine. */
const machinePath = (treePath: string): string => `/${treePath}`

/** The tree path of an absolute machine path, the empty path for the root. */
const treePathOf = (path: string) => {
	const parts = path.split("/").filter((part) => part !== "")
	return !path.startsWith("/") ||
		path.includes("\0") ||
		parts.some((part) => part === "." || part === "..")
		? reject(
				400,
				`Path ${JSON.stringify(path)} must be absolute, such as /workspace/notes.txt, without . or .. segments.`,
			)
		: Effect.succeed(parts.join("/"))
}

export const listWorkspaceFiles = (
	saved: SavedWorkspace,
	query: { readonly path?: string; readonly page?: string; readonly limit?: number },
) =>
	Effect.gen(function* () {
		const directory = yield* treePathOf(query.path ?? "/")
		const page = yield* saved.repo.listDirectoryAtRef({
			refName: saved.refName,
			path: directory,
			limit: query.limit ?? 50,
			...(query.page === undefined ? {} : { after: query.page }),
		})
		if (page === null) {
			return yield* reject(404, `No saved directory at ${machinePath(directory)}.`, {
				code: ERROR_CODES.workspacePathNotSaved,
			})
		}
		return listPage(
			page.entries.map((entry): SessionWorkspaceEntry => ({
				type: entry.type,
				name: entry.name,
				path: machinePath(directory === "" ? entry.name : `${directory}/${entry.name}`),
				size: entry.size,
			})),
			page.nextAfter,
		)
	})

/** Which saved file to read: its path, and the commit to read it at, the latest save by default. */
export interface WorkspaceFileQuery {
	readonly path: string
	readonly at_commit?: string
}

const missingFile = ({ path, at_commit }: WorkspaceFileQuery) =>
	reject(
		404,
		at_commit === undefined
			? `No saved file at ${path}.`
			: `No saved file at ${path} in commit ${at_commit} of this session's workspace.`,
		{ code: ERROR_CODES.workspacePathNotSaved },
	)

/** The tree path and entry the save, or the named commit, holds at a path, or 404 when it holds none. */
const savedEntry = (saved: SavedWorkspace, query: WorkspaceFileQuery) =>
	Effect.gen(function* () {
		const treePath = yield* treePathOf(query.path)
		const entry =
			treePath === ""
				? null
				: yield* saved.repo.entryAtRef(saved.refName, treePath, query.at_commit)
		return entry === null ? yield* missingFile(query) : { treePath, entry }
	})

/** The saved file at a path, or 404 when there is none or a directory. */
const savedFileEntry = (saved: SavedWorkspace, query: WorkspaceFileQuery) =>
	Effect.filterOrElse(
		savedEntry(saved, query),
		({ entry }) => !isDirectoryMode(entry.mode),
		() => missingFile(query),
	)

/**
 * Refuses to change a path the save does not hold with 404, and a directory with 409. A save may
 * hold a directory only as the start of its files' paths, without an entry of its own.
 */
export const requireSavedFile = (saved: SavedWorkspace, path: string) =>
	Effect.gen(function* () {
		const treePath = yield* treePathOf(path)
		const entry = yield* saved.repo.entryAtRef(saved.refName, treePath)
		if (entry !== null && !isDirectoryMode(entry.mode)) {
			return
		}
		const directory =
			entry ??
			(yield* saved.repo.listDirectoryAtRef({ refName: saved.refName, path: treePath, limit: 1 }))
		return yield* directory === null
			? missingFile({ path })
			: reject(409, `${path} is a directory. Delete or move its files one by one.`)
	})

const savedFileBytes = (saved: SavedWorkspace, query: WorkspaceFileQuery, sha256: string) =>
	Effect.filterOrElse(
		saved.repo.getBlob(sha256),
		(bytes) => bytes !== null,
		() => missingFile(query),
	)

export const readWorkspaceFile = (saved: SavedWorkspace, query: WorkspaceFileQuery) =>
	Effect.gen(function* () {
		const { treePath, entry } = yield* savedFileEntry(saved, query)
		if (entry.size > MAX_WORKSPACE_FILE_CONTENT_BYTES) {
			return yield* reject(
				400,
				`${query.path} is ${entry.size} bytes; a file is read up to ${MAX_WORKSPACE_FILE_CONTENT_BYTES} bytes here. Download it from /v1/sessions/{session_id}/workspace/files/raw, whole or by range.`,
			)
		}
		const bytes = yield* savedFileBytes(saved, query, entry.sha256)
		return {
			type: "session_workspace_file",
			path: machinePath(treePath),
			size: bytes.byteLength,
			sha256: entry.sha256,
			...encodeContent(bytes),
		} satisfies SessionWorkspaceFile
	})

const largeFileBytes = (
	{ tenantId, lineageId }: SavedWorkspace,
	query: WorkspaceFileQuery,
	sha256: string,
	range: ByteRange | undefined,
	blobs: LineageBlobs["Service"],
) =>
	blobs.read({ tenantId, lineageId, sha256 }, range).pipe(
		Effect.catchTag("LineageBlobError", (error) =>
			Effect.andThen(
				Effect.logError("Workspace storage failed", error),
				reject(503, "Workspace storage is unavailable. Retry the request."),
			),
		),
		Effect.filterOrElse(
			(bytes) => bytes !== null,
			() => missingFile(query),
		),
	)

/** Answers a saved file's bytes, whole or by one HTTP byte range, with its sha256 as the ETag. */
export const downloadWorkspaceFile = (
	saved: SavedWorkspace,
	query: WorkspaceFileQuery,
	request: { readonly headers: Readonly<Record<string, string | undefined>> },
	blobs: LineageBlobs["Service"],
) =>
	Effect.gen(function* () {
		const { treePath, entry } = yield* savedFileEntry(saved, query)
		return yield* serveBytes(request, {
			etag: `"${entry.sha256}"`,
			size: entry.size,
			contentType: "application/octet-stream",
			filename: treePath.slice(treePath.lastIndexOf("/") + 1),
			read: (range) =>
				entry.size > MAX_CACHED_BLOB_BYTES
					? largeFileBytes(saved, query, entry.sha256, range, blobs)
					: Effect.map(savedFileBytes(saved, query, entry.sha256), (bytes) =>
							Stream.succeed(
								range === undefined
									? bytes
									: bytes.subarray(range.offset, range.offset + range.length),
							),
						),
		})
	})

export const searchWorkspace = (
	saved: SavedWorkspace,
	query: { readonly query: string; readonly path?: string; readonly limit?: number },
) =>
	Effect.gen(function* () {
		const prefix = yield* treePathOf(query.path ?? "/")
		const found = yield* saved.repo.grepRef({
			refName: saved.refName,
			query: query.query,
			maxMatches: query.limit ?? 50,
			...(prefix === "" ? {} : { pathPrefix: prefix }),
		})
		if (found.unavailable) {
			return yield* reject(503, "Workspace storage is unavailable. Retry the request.")
		}
		return {
			type: "session_workspace_search",
			matches: found.matches.map((match) => ({ ...match, path: machinePath(match.path) })),
			truncated: found.truncated,
		} satisfies SessionWorkspaceSearch
	})

export const listWorkspaceCommits = (
	saved: SavedWorkspace,
	query: { readonly page?: string; readonly limit?: number },
) =>
	Effect.gen(function* () {
		const limit = query.limit ?? 50
		const commits = yield* saved.repo.listCommitHistory(saved.refName, limit + 1, query.page)
		const page = commits.slice(0, limit)
		return listPage(
			page.map((commit): SessionWorkspaceCommit => ({
				type: "session_workspace_commit",
				id: commit.commitId,
				message: commit.message,
				created_at: DateTime.makeUnsafe(commit.createdAt),
			})),
			commits.length > limit ? (page.at(-1)?.commitId ?? null) : null,
		)
	})
