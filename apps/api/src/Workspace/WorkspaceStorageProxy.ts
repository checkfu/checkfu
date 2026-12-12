import * as Schema from "effect/Schema"
import type { CommitRecord, RefRecord, RepoStore, TreeEntry } from "../Repo/RepoStore.ts"

const SHA256_RE = /^[0-9a-f]{64}$/u
const SHA256_PATH_RE = /^\/repo\/blobs\/([0-9a-f]{64})$/u

const CheckBlobsBodySchema = Schema.Struct({
	sha256s: Schema.Array(Schema.String),
})

const TreeEntryWireSchema = Schema.Struct({
	path: Schema.String,
	sha256: Schema.String,
	size: Schema.Finite,
	mode: Schema.optionalKey(Schema.Int),
})

const CreateCommitBodySchema = Schema.Struct({
	ref: Schema.optionalKey(Schema.String),
	parent_commit_id: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Schema.String),
	entries: Schema.Array(TreeEntryWireSchema),
})

const decodeCheckBlobs = Schema.decodeUnknownSync(Schema.fromJsonString(CheckBlobsBodySchema))
const decodeCreateCommit = Schema.decodeUnknownSync(Schema.fromJsonString(CreateCommitBodySchema))

/** Platform-resolved storage ownership scope bound to a single `SessionWorkspace` instance. */
export interface WorkspaceStorageScope {
	readonly tenantId: string
	readonly sessionId: string
	readonly lineageId: string
	readonly refName: string
	readonly seedKey?: string
}

/** Configuration stored inside `SessionWorkspace` KV to bind storage ownership without container input. */
export interface WorkspaceStorageConfig {
	readonly tenantId: string
	readonly lineageId: string
	readonly refName: string
	readonly seedKey?: string
}

/** Async repository port backed by the session's bound `RepoLineageDO` or local `RepoStore`. */
export interface WorkspaceStorageRepoPort {
	readonly getRef: (refName: string) => Promise<RefRecord | null>
	readonly getCommit: (commitId: string) => Promise<CommitRecord | null>
	readonly getTree: (treeId: string) => Promise<ReadonlyArray<TreeEntry> | null>
	readonly entriesOfRef: (refName: string) => Promise<ReadonlyArray<TreeEntry>>
	readonly hasBlobs: (shas: ReadonlyArray<string>) => Promise<ReadonlyArray<string>>
	readonly getBlob: (sha256: string) => Promise<Uint8Array | null>
	readonly putBlob: (
		bytes: Uint8Array,
		expectedSha256?: string,
	) => Promise<{
		readonly sha256: string
		readonly size: number
		readonly deduplicated: boolean
	}>
	readonly createTree: (entries: ReadonlyArray<TreeEntry>) => Promise<string>
	readonly commitRef: (input: {
		readonly refName: string
		readonly treeId: string
		readonly author: string
		readonly message: string
		readonly expectedParentId?: string | null
	}) => Promise<{ readonly commit: CommitRecord; readonly durationMs: number }>
}

/** R2 object port for dependency-cache reads and strictly session-scoped archive writes. */
export interface WorkspaceStorageDepCachePort {
	readonly get: (key: string) => Promise<Uint8Array | null>
	readonly putSession: (key: string, bytes: Uint8Array) => Promise<void>
}

/** Compute the canonical R2 key for a session's private dependency-cache archive. */
export const sessionDepCacheKey = (tenantId: string, sessionId: string): string =>
	`dep-cache/${tenantId}/sessions/${sessionId}.tar.gz`

/** Adapt an in-process `RepoStore` to `WorkspaceStorageRepoPort`. */
export const makeRepoStoragePortFromStore = (repo: RepoStore): WorkspaceStorageRepoPort => ({
	getRef: (refName) => Promise.resolve(repo.getRef(refName)),
	getCommit: (commitId) => Promise.resolve(repo.getCommit(commitId)),
	getTree: (treeId) => Promise.resolve(repo.getTree(treeId)),
	entriesOfRef: (refName) => Promise.resolve(repo.entriesOfRef(refName)),
	hasBlobs: (shas) => Promise.resolve(repo.hasBlobs(shas)),
	getBlob: async (sha256) => (await repo.getBlob(sha256))?.bytes ?? null,
	putBlob: (bytes, expectedSha256) => repo.putBlob(bytes, expectedSha256),
	createTree: (entries) => repo.createTree(entries),
	commitRef: (input) => repo.commitRef(input),
})

const jsonResponse = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	})

const copyBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
	const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
	copy.set(bytes)
	return copy
}

const isParentConflictError = (error: unknown): boolean =>
	error instanceof Error && /parent|conflict|mismatch|expected/iu.test(error.message)

/**
 * Bounded internal HTTP proxy serving container workspace storage from host-owned DO/R2 bindings.
 *
 * Security invariants:
 * - Identity comes exclusively from `resolveScope()` (bound via platform `ctx.props.sandbox`);
 *   no container-supplied credential or header can widen access.
 * - Repo reads only serve the session's own ref and blobs currently present in that ref's tree.
 * - Repo commits are restricted to the session's own ref.
 * - Shared environment dependency-cache seeds are strictly read-only (`GET /dep-cache/seed`);
 *   any write to `/dep-cache/seed` or any path other than `/dep-cache/session` is refused (`403`).
 */
export const makeWorkspaceStorageProxy = (options: {
	readonly resolveScope: () => WorkspaceStorageScope
	readonly resolveRepo: (lineageId: string) => WorkspaceStorageRepoPort
	readonly depCache: WorkspaceStorageDepCachePort
	readonly author?: string
}): ((request: Request) => Promise<Response>) => {
	const defaultAuthor = options.author ?? "workspace-agent"

	return async (request: Request): Promise<Response> => {
		const scope = options.resolveScope()
		const url = new URL(request.url)
		const pathname = url.pathname.replace(/\/+$/u, "") || "/"

		if (pathname === "/dep-cache/session") {
			const sessionKey = sessionDepCacheKey(scope.tenantId, scope.sessionId)
			if (request.method === "GET") {
				const bytes = await options.depCache.get(sessionKey)
				if (bytes === null) {
					return jsonResponse({ error: "session dependency archive not found" }, 404)
				}
				return new Response(copyBytes(bytes), {
					status: 200,
					headers: { "content-type": "application/gzip", "cache-control": "no-store" },
				})
			}
			if (request.method === "PUT") {
				const bytes = new Uint8Array(await request.arrayBuffer())
				await options.depCache.putSession(sessionKey, bytes)
				return jsonResponse({ ok: true, bytes: bytes.byteLength }, 200)
			}
			return jsonResponse({ error: "method not allowed" }, 405)
		}

		if (pathname === "/dep-cache/seed") {
			if (request.method === "GET") {
				if (scope.seedKey === undefined || scope.seedKey === "") {
					return jsonResponse({ error: "environment dependency seed not found" }, 404)
				}
				const bytes = await options.depCache.get(scope.seedKey)
				if (bytes === null) {
					return jsonResponse({ error: "environment dependency seed not found" }, 404)
				}
				return new Response(copyBytes(bytes), {
					status: 200,
					headers: { "content-type": "application/gzip", "cache-control": "no-store" },
				})
			}
			return jsonResponse({ error: "writing shared dependency cache seeds is forbidden" }, 403)
		}

		if (pathname === "/dep-cache" || pathname.startsWith("/dep-cache/")) {
			if (request.method !== "GET" && request.method !== "HEAD") {
				return jsonResponse({ error: "writing shared dependency cache paths is forbidden" }, 403)
			}
			return jsonResponse({ error: "not found" }, 404)
		}

		const repo = options.resolveRepo(scope.lineageId)

		if (request.method === "GET" && pathname === "/repo/tree") {
			const requestedRef = url.searchParams.get("ref")
			if (requestedRef !== null && requestedRef !== "" && requestedRef !== scope.refName) {
				return jsonResponse({ error: "ref is outside session scope" }, 403)
			}
			const commitParam = url.searchParams.get("commit")
			const currentRef = await repo.getRef(scope.refName)
			if (currentRef === null) {
				if (commitParam !== null && commitParam !== "") {
					return jsonResponse({ error: "commit is outside session scope" }, 403)
				}
				return jsonResponse({ error: `ref ${scope.refName} not found` }, 404)
			}
			if (commitParam !== null && commitParam !== "" && commitParam !== currentRef.commitId) {
				return jsonResponse({ error: "commit is outside session ref head" }, 403)
			}
			if (currentRef.commitId === "") {
				return jsonResponse({ ref: scope.refName, commit_id: "", tree_id: "", entries: [] })
			}
			const commit = await repo.getCommit(currentRef.commitId)
			if (commit === null) {
				return jsonResponse({ error: `commit ${currentRef.commitId} not found` }, 404)
			}
			const entries = (await repo.getTree(commit.treeId)) ?? []
			return jsonResponse({
				ref: scope.refName,
				commit_id: commit.commitId,
				tree_id: commit.treeId,
				entries,
			})
		}

		if (request.method === "POST" && pathname === "/repo/blobs/check") {
			const text = await request.text()
			let parsed: { readonly sha256s: ReadonlyArray<string> }
			try {
				parsed = decodeCheckBlobs(text)
			} catch {
				return jsonResponse({ error: "invalid blobs/check payload" }, 400)
			}
			if (parsed.sha256s.some((sha) => !SHA256_RE.test(sha))) {
				return jsonResponse({ error: "invalid sha256 digest" }, 400)
			}
			const missing = await repo.hasBlobs(parsed.sha256s)
			return jsonResponse({ missing })
		}

		const blobMatch = SHA256_PATH_RE.exec(pathname)
		if (blobMatch !== null) {
			const sha256 = blobMatch[1] ?? ""
			if (request.method === "GET") {
				// Bound blob reads strictly to files reachable on this session's own ref.
				const refEntries = await repo.entriesOfRef(scope.refName)
				if (!refEntries.some((entry) => entry.sha256 === sha256)) {
					return jsonResponse({ error: "blob not found" }, 404)
				}
				const bytes = await repo.getBlob(sha256)
				if (bytes === null) {
					return jsonResponse({ error: "blob not found" }, 404)
				}
				return new Response(copyBytes(bytes), {
					status: 200,
					headers: {
						"content-type": "application/octet-stream",
						"x-checkfu-blob-sha256": sha256,
						"cache-control": "immutable, max-age=31536000",
					},
				})
			}
			if (request.method === "PUT") {
				const bytes = new Uint8Array(await request.arrayBuffer())
				try {
					const stored = await repo.putBlob(bytes, sha256)
					return jsonResponse(
						{ sha256: stored.sha256, size: stored.size },
						stored.deduplicated ? 409 : 201,
					)
				} catch (error) {
					return jsonResponse(
						{ error: error instanceof Error ? error.message : String(error) },
						400,
					)
				}
			}
		}

		if (request.method === "POST" && pathname === "/repo/commits") {
			const text = await request.text()
			let parsed: ReturnType<typeof decodeCreateCommit>
			try {
				parsed = decodeCreateCommit(text)
			} catch {
				return jsonResponse({ error: "invalid commit payload" }, 400)
			}
			if (parsed.ref !== undefined && parsed.ref !== "" && parsed.ref !== scope.refName) {
				return jsonResponse({ error: "commits are limited to the session ref" }, 403)
			}
			const entries: ReadonlyArray<TreeEntry> = parsed.entries.map((entry) => ({
				path: entry.path,
				sha256: entry.sha256,
				size: entry.size,
				mode: entry.mode ?? 0o644,
			}))
			try {
				const treeId = await repo.createTree(entries)
				const committed = await repo.commitRef({
					refName: scope.refName,
					treeId,
					author: defaultAuthor,
					message: parsed.message ?? "workspace-agent commit",
					...(parsed.parent_commit_id !== undefined && parsed.parent_commit_id.length > 0
						? { expectedParentId: parsed.parent_commit_id }
						: {}),
				})
				return jsonResponse(
					{
						commit_id: committed.commit.commitId,
						tree_id: committed.commit.treeId,
						ref: scope.refName,
					},
					201,
				)
			} catch (error) {
				return jsonResponse(
					{ error: error instanceof Error ? error.message : String(error) },
					isParentConflictError(error) ? 409 : 400,
				)
			}
		}

		return jsonResponse({ error: "not found" }, 404)
	}
}
