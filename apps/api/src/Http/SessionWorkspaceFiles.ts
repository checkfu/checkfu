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
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { attachmentNamed, contentRange, matchesETag, requestedRange } from "../Files/ByteRange.ts"
import type { RepoStub } from "../Repo/RepoClient.ts"
import { isDirectoryMode } from "../Repo/RepoStore.ts"
import { ERROR_CODES } from "./Api.ts"
import { reject } from "./HttpHelpers.ts"
import { listPage } from "./Listing.ts"

/** Where a session saves its workspace: its ref in its lineage. */
export interface SavedWorkspace {
	readonly repo: RepoStub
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
		? reject(400, `Path ${JSON.stringify(path)} must be absolute, without . or .. segments.`)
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

/** The file's tree path and entry, or 404 when the save, or the named commit, holds no file there. */
const savedFileEntry = (saved: SavedWorkspace, query: WorkspaceFileQuery) =>
	Effect.gen(function* () {
		const treePath = yield* treePathOf(query.path)
		const entry =
			treePath === ""
				? null
				: yield* saved.repo.entryAtRef(saved.refName, treePath, query.at_commit)
		return entry === null || isDirectoryMode(entry.mode)
			? yield* missingFile(query)
			: { treePath, entry }
	})

const savedFileBytes = (saved: SavedWorkspace, query: WorkspaceFileQuery, treePath: string) =>
	Effect.flatMap(saved.repo.readFileAtRef(saved.refName, treePath, query.at_commit), (file) =>
		file === null ? missingFile(query) : Effect.succeed(file.bytes),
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
		const bytes = yield* savedFileBytes(saved, query, treePath)
		return {
			type: "session_workspace_file",
			path: machinePath(treePath),
			size: bytes.byteLength,
			...encodeContent(bytes),
		} satisfies SessionWorkspaceFile
	})

/** Answers a saved file's bytes, whole or by one HTTP byte range, with its sha256 as the ETag. */
export const downloadWorkspaceFile = (
	saved: SavedWorkspace,
	query: WorkspaceFileQuery,
	request: { readonly headers: Readonly<Record<string, string | undefined>> },
) =>
	Effect.gen(function* () {
		const { treePath, entry } = yield* savedFileEntry(saved, query)
		const etag = `"${entry.sha256}"`
		const headers = {
			"content-disposition": attachmentNamed(treePath.slice(treePath.lastIndexOf("/") + 1)),
			"content-security-policy": "sandbox",
			"x-content-type-options": "nosniff",
			"accept-ranges": "bytes",
			etag,
		}
		if (matchesETag(request.headers["if-none-match"], etag)) {
			return HttpServerResponse.empty({ status: 304, headers })
		}
		const range = requestedRange(
			request.headers.range,
			request.headers["if-range"],
			etag,
			entry.size,
		)
		if (range === "unsatisfiable") {
			return HttpServerResponse.empty({
				status: 416,
				headers: { ...headers, "content-range": `bytes */${entry.size}` },
			})
		}
		const bytes = yield* savedFileBytes(saved, query, treePath)
		return HttpServerResponse.uint8Array(
			range === undefined ? bytes : bytes.subarray(range.offset, range.offset + range.length),
			{
				status: range === undefined ? 200 : 206,
				contentType: "application/octet-stream",
				headers:
					range === undefined
						? headers
						: { ...headers, "content-range": contentRange(range, entry.size) },
			},
		)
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
