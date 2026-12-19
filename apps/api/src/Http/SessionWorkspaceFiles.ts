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

export const readWorkspaceFile = (saved: SavedWorkspace, path: string) =>
	Effect.gen(function* () {
		const treePath = yield* treePathOf(path)
		const missing = reject(404, `No saved file at ${path}.`, {
			code: ERROR_CODES.workspacePathNotSaved,
		})
		if (treePath === "") {
			return yield* missing
		}
		const entry = yield* saved.repo.entryAtRef(saved.refName, treePath)
		if (entry === null || isDirectoryMode(entry.mode)) {
			return yield* missing
		}
		if (entry.size > MAX_WORKSPACE_FILE_CONTENT_BYTES) {
			return yield* reject(
				400,
				`${path} is ${entry.size} bytes; a file is read up to ${MAX_WORKSPACE_FILE_CONTENT_BYTES} bytes.`,
			)
		}
		const file = yield* saved.repo.readFileAtRef(saved.refName, treePath)
		if (file === null) {
			return yield* missing
		}
		return {
			type: "session_workspace_file",
			path: machinePath(treePath),
			size: file.bytes.byteLength,
			...encodeContent(file.bytes),
		} satisfies SessionWorkspaceFile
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
