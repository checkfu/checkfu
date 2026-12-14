import * as Config from "effect/Config"
import * as Mac from "effect/crypto/Mac"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import {
	MAX_BLOB_BYTES,
	MAX_CACHED_BLOB_BYTES,
	commitOutcome,
	readTreeOf,
} from "../Repo/RepoStore.ts"
import type {
	CommitOutcome,
	CommitRecord,
	RefRecord,
	RepoR2Port,
	RepoStore,
} from "../Repo/RepoStore.ts"
import { readTreeChanges } from "../Repo/TreeChunks.ts"
import { parseContentLength, readRequestBodyBounded } from "./BoundedBody.ts"

const SHA256_RE = /^[0-9a-f]{64}$/u
const SHA256_PATH_RE = /^\/repo\/blobs\/([0-9a-f]{64})$/u

/** Maximum bytes accepted on `PUT /dep-cache/session`. The archive is stored in parts as it arrives. */
export const MAX_DEP_CACHE_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
/** Maximum bytes accepted on `PUT /repo/blobs/:sha256`. */
export const MAX_REPO_BLOB_UPLOAD_BYTES = MAX_BLOB_BYTES
/** Maximum bytes of a blob upload that declares no length, which is held in memory to be stored. */
export const MAX_UNDECLARED_BLOB_UPLOAD_BYTES = 16 * 1024 * 1024
/** Maximum bytes accepted on `POST /repo/blobs/check`. */
export const MAX_BLOBS_CHECK_BODY_BYTES = 1 * 1024 * 1024
/** Maximum SHA-256 digests accepted in a single `POST /repo/blobs/check` payload. */
export const MAX_BLOBS_CHECK_COUNT = 10_000
/** Maximum bytes accepted on `POST /repo/commits`, the changes a commit makes (about 500,000 entries). */
export const MAX_COMMIT_BODY_BYTES = 64 * 1024 * 1024

const CheckBlobsBodySchema = Schema.Struct({
	sha256s: Schema.Array(Schema.String),
})

const decodeCheckBlobs = Schema.decodeUnknownSync(Schema.fromJsonString(CheckBlobsBodySchema))
const utf8Decoder = new TextDecoder()
const utf8Encoder = new TextEncoder()

/** Deploy setting that turns off saving workspaces through the machine's workspace agent. */
export const WORKSPACE_AGENT_SAVES_ENV = "CHECKFU_WORKSPACE_AGENT_SAVES"

/** Whether workspaces save through the workspace agent into their session's repository (default on). */
export const workspaceAgentSaves = Config.withDefault(
	Config.Boolean(WORKSPACE_AGENT_SAVES_ENV),
	true,
)

/** Where a session's workspace commits: its tenant, repository lineage and ref. */
export const WorkspaceStorageTarget = Schema.Struct({
	tenantId: Schema.String,
	lineageId: Schema.String,
	refName: Schema.String,
	/** The commit a forked session's workspace starts from, or null. */
	headCommitId: Schema.NullOr(Schema.String),
})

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

interface WorkspaceStorageProxyLimits {
	readonly maxDepCacheUploadBytes: number
	readonly maxBlobUploadBytes: number
	readonly maxBlobsCheckBodyBytes: number
	readonly maxBlobsCheckCount: number
	readonly maxCommitBodyBytes: number
}

/** Async repository port backed by the session's bound `RepoLineageDO` or local `RepoStore`. */
export interface WorkspaceStorageRepoPort {
	readonly getRef: (refName: string) => Promise<RefRecord | null>
	readonly getCommit: (commitId: string) => Promise<CommitRecord | null>
	/** The entries of a tree as one JSON array. */
	readonly readTree: (treeId: string) => Stream.Stream<Uint8Array>
	/** A blob of the tree at the ref's head, or null when that tree does not hold it. */
	readonly openBlob: (
		refName: string,
		sha256: string,
	) => Promise<{
		readonly size: number
		readonly body: Uint8Array | ReadableStream<Uint8Array>
	} | null>
	/** Stores a blob sent for a ref and grants it to the ref until the ref's next commit. */
	readonly uploadBlob: (
		refName: string,
		sha256: string,
		size: number,
		body: Uint8Array | ReadableStream<Uint8Array>,
	) => Promise<{ readonly size: number; readonly alreadyGranted: boolean }>
	/** Of `shas`, those a commit of the ref may not name until they are sent for it. */
	readonly unsentBlobs: (
		refName: string,
		shas: ReadonlyArray<string>,
	) => Promise<ReadonlyArray<string>>
	/** Commits changes, one JSON object per line in path order, to the tree of the ref's head. */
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

type WorkspaceStorageDepCacheBody = ReadableStream<Uint8Array> | Uint8Array

/** R2 object port for dependency-cache reads and strictly session-scoped archive writes. */
export interface WorkspaceStorageDepCachePort {
	readonly get: (key: string) => Promise<WorkspaceStorageDepCacheBody | null>
	/** Stores a session's archive as it arrives. Answers its size, or null for one over `maxBytes`. */
	readonly putSession: (
		key: string,
		body: ReadableStream<Uint8Array>,
		maxBytes: number,
	) => Promise<number | null>
}

/**
 * Admits a machine request to a host-served internal origin only when it carries the machine's
 * per-boot bearer token, which only root and the workspace agent's UID can read inside the machine.
 * Returns the request without its `authorization` header, or a `401` response to send instead. A
 * machine with no token (`undefined` or empty) is always refused.
 */
export const requireMachineToken = (
	request: Request,
	token: string | undefined,
): { readonly admitted: Request } | { readonly refused: Response } => {
	const offered = /^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1]
	if (
		token === undefined ||
		token === "" ||
		offered === undefined ||
		!Mac.timingSafeEqual(utf8Encoder.encode(offered), utf8Encoder.encode(token))
	) {
		return { refused: jsonResponse({ error: "machine token required" }, 401) }
	}
	const headers = new Headers(request.headers)
	headers.delete("authorization")
	return { admitted: new Request(request, { headers }) }
}

/** Compute the canonical R2 key for a session's private dependency-cache archive. */
export const sessionDepCacheKey = (tenantId: string, sessionId: string): string =>
	`dep-cache/${tenantId}/sessions/${sessionId}.tar.gz`

/** Adapt an in-process `RepoStore`, and a reader of the objects it stores, to `WorkspaceStorageRepoPort`. */
export const makeRepoStoragePortFromStore = (
	repo: RepoStore,
	readObject: RepoR2Port["get"],
): WorkspaceStorageRepoPort => ({
	getRef: (refName) => Promise.resolve(repo.getRef(refName)),
	getCommit: (commitId) => Promise.resolve(repo.getCommit(commitId)),
	readTree: (treeId) => readTreeOf(repo, treeId),
	openBlob: async (refName, sha256) => {
		const blob = await repo.getRefBlob(refName, sha256)
		const body = blob === null ? null : (blob.bytes ?? (await readObject(blob.key)))
		return blob === null || body === null ? null : { size: blob.size, body }
	},
	uploadBlob: (refName, sha256, size, body) => repo.uploadBlob(refName, sha256, size, body),
	unsentBlobs: (refName, shas) => Promise.resolve(repo.unsentBlobs(refName, shas)),
	commitChanges: (input, changes) =>
		commitOutcome(
			repo.commitChanges({ ...input, changes: readTreeChanges(changes, input.maxBytes) }),
		),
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

const depCacheResponse = (body: WorkspaceStorageDepCacheBody): Response =>
	new Response(ArrayBuffer.isView(body) ? copyBytes(body) : body, {
		status: 200,
		headers: { "content-type": "application/gzip", "cache-control": "no-store" },
	})

/**
 * Bounded internal HTTP proxy serving container workspace storage from host-owned DO/R2 bindings.
 *
 * Security invariants:
 * - Identity comes exclusively from `resolveScope()` (bound via platform `ctx.props.sandbox`);
 *   no container-supplied credential or header can widen access, and unconfigured scopes fail closed (`503`).
 * - Repo reads and existence checks only reveal blobs on this session's own ref or sent for it.
 * - Repo commits are restricted to the session's own ref, only name blobs its head holds or that
 *   were sent for it, and at the size they are stored at.
 * - Shared environment dependency-cache seeds are strictly read-only (`GET /dep-cache/seed`);
 *   any write to `/dep-cache/seed` or any path other than `/dep-cache/session` is refused (`403`).
 */
export const makeWorkspaceStorageProxy = (options: {
	readonly resolveScope: () => WorkspaceStorageScope | null
	readonly resolveRepo: (lineageId: string) => WorkspaceStorageRepoPort
	readonly depCache: WorkspaceStorageDepCachePort
	readonly limits?: Partial<WorkspaceStorageProxyLimits>
	readonly author?: string
}): ((request: Request) => Promise<Response>) => {
	const defaultAuthor = options.author ?? "workspace-agent"
	const limits: WorkspaceStorageProxyLimits = {
		maxDepCacheUploadBytes: options.limits?.maxDepCacheUploadBytes ?? MAX_DEP_CACHE_UPLOAD_BYTES,
		maxBlobUploadBytes: options.limits?.maxBlobUploadBytes ?? MAX_REPO_BLOB_UPLOAD_BYTES,
		maxBlobsCheckBodyBytes: options.limits?.maxBlobsCheckBodyBytes ?? MAX_BLOBS_CHECK_BODY_BYTES,
		maxBlobsCheckCount: options.limits?.maxBlobsCheckCount ?? MAX_BLOBS_CHECK_COUNT,
		maxCommitBodyBytes: options.limits?.maxCommitBodyBytes ?? MAX_COMMIT_BODY_BYTES,
	}

	return async (request: Request): Promise<Response> => {
		const scope = options.resolveScope()
		if (
			scope === null ||
			scope.tenantId === "" ||
			scope.sessionId === "" ||
			scope.lineageId === "" ||
			scope.refName === ""
		) {
			return jsonResponse({ error: "workspace storage scope is not configured" }, 503)
		}
		const url = new URL(request.url)
		const pathname = url.pathname.replace(/\/+$/u, "") || "/"

		if (pathname === "/dep-cache/session") {
			const sessionKey = sessionDepCacheKey(scope.tenantId, scope.sessionId)
			if (request.method === "GET") {
				const body = await options.depCache.get(sessionKey)
				if (body === null) {
					return jsonResponse({ error: "session dependency archive not found" }, 404)
				}
				return depCacheResponse(body)
			}
			if (request.method === "PUT") {
				const tooLarge = (): Response =>
					jsonResponse(
						{
							error: `session dependency archive exceeds ${limits.maxDepCacheUploadBytes}-byte limit`,
						},
						413,
					)
				const declared = parseContentLength(request.headers)
				if (declared !== null && declared > limits.maxDepCacheUploadBytes) {
					await request.body?.cancel().catch(() => undefined)
					return tooLarge()
				}
				const stored = await options.depCache.putSession(
					sessionKey,
					request.body ?? new Blob([]).stream(),
					limits.maxDepCacheUploadBytes,
				)
				return stored === null ? tooLarge() : jsonResponse({ ok: true, bytes: stored }, 200)
			}
			return jsonResponse({ error: "method not allowed" }, 405)
		}

		if (pathname === "/dep-cache/seed") {
			if (request.method === "GET") {
				if (scope.seedKey === undefined || scope.seedKey === "") {
					return jsonResponse({ error: "environment dependency seed not found" }, 404)
				}
				const body = await options.depCache.get(scope.seedKey)
				if (body === null) {
					return jsonResponse({ error: "environment dependency seed not found" }, 404)
				}
				return depCacheResponse(body)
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
			const head = JSON.stringify({
				ref: scope.refName,
				commit_id: commit.commitId,
				tree_id: commit.treeId,
			})
			const manifest = Stream.make(utf8Encoder.encode(`${head.slice(0, -1)},"entries":`)).pipe(
				Stream.concat(repo.readTree(commit.treeId)),
				Stream.concat(Stream.make(utf8Encoder.encode("}"))),
			)
			return new Response(Stream.toReadableStream()(manifest), {
				status: 200,
				headers: { "content-type": "application/json", "cache-control": "no-store" },
			})
		}

		if (request.method === "POST" && pathname === "/repo/blobs/check") {
			const body = await readRequestBodyBounded(request, limits.maxBlobsCheckBodyBytes)
			if (!body.ok) {
				return jsonResponse(
					{ error: `blobs/check payload exceeds ${body.limitBytes}-byte limit` },
					413,
				)
			}
			let parsed: { readonly sha256s: ReadonlyArray<string> }
			try {
				parsed = decodeCheckBlobs(utf8Decoder.decode(body.bytes))
			} catch {
				return jsonResponse({ error: "invalid blobs/check payload" }, 400)
			}
			if (parsed.sha256s.length > limits.maxBlobsCheckCount) {
				return jsonResponse(
					{ error: `blobs/check exceeds ${limits.maxBlobsCheckCount} digest limit` },
					400,
				)
			}
			if (parsed.sha256s.some((sha) => !SHA256_RE.test(sha))) {
				return jsonResponse({ error: "invalid sha256 digest" }, 400)
			}
			return jsonResponse({ missing: await repo.unsentBlobs(scope.refName, parsed.sha256s) })
		}

		const blobMatch = SHA256_PATH_RE.exec(pathname)
		if (blobMatch !== null) {
			const sha256 = blobMatch[1] ?? ""
			if (request.method === "GET") {
				const blob = await repo.openBlob(scope.refName, sha256)
				if (blob === null) {
					return jsonResponse({ error: "blob not found" }, 404)
				}
				return new Response(ArrayBuffer.isView(blob.body) ? copyBytes(blob.body) : blob.body, {
					status: 200,
					headers: {
						"content-type": "application/octet-stream",
						"x-checkfu-blob-sha256": sha256,
						"cache-control": "immutable, max-age=31536000",
					},
				})
			}
			if (request.method === "PUT") {
				const declared = parseContentLength(request.headers)
				if (declared !== null && declared > limits.maxBlobUploadBytes) {
					await request.body?.cancel().catch(() => undefined)
					return jsonResponse(
						{ error: `blob upload exceeds ${limits.maxBlobUploadBytes}-byte limit` },
						413,
					)
				}
				try {
					let uploaded: { readonly size: number; readonly alreadyGranted: boolean }
					// A blob too large to cache beside the tree goes to storage as it arrives.
					if (declared !== null && declared > MAX_CACHED_BLOB_BYTES && request.body !== null) {
						uploaded = await repo.uploadBlob(scope.refName, sha256, declared, request.body)
					} else {
						const body = await readRequestBodyBounded(
							request,
							Math.min(limits.maxBlobUploadBytes, MAX_UNDECLARED_BLOB_UPLOAD_BYTES),
						)
						if (!body.ok) {
							return jsonResponse(
								{ error: `blob upload exceeds ${body.limitBytes}-byte limit` },
								413,
							)
						}
						uploaded = await repo.uploadBlob(
							scope.refName,
							sha256,
							body.bytes.byteLength,
							body.bytes,
						)
					}
					return jsonResponse({ sha256, size: uploaded.size }, uploaded.alreadyGranted ? 409 : 201)
				} catch (error) {
					return jsonResponse(
						{ error: error instanceof Error ? error.message : String(error) },
						400,
					)
				}
			}
		}

		// The changes a commit makes, one JSON object per line in path order, to the tree of
		// `parent_commit_id`; with `replace=true` they list the whole tree.
		if (request.method === "POST" && pathname === "/repo/commits") {
			const requestedRef = url.searchParams.get("ref")
			if (requestedRef !== null && requestedRef !== "" && requestedRef !== scope.refName) {
				await request.body?.cancel().catch(() => undefined)
				return jsonResponse({ error: "commits are limited to the session ref" }, 403)
			}
			const declared = parseContentLength(request.headers)
			if (declared !== null && declared > limits.maxCommitBodyBytes) {
				await request.body?.cancel().catch(() => undefined)
				return jsonResponse(
					{ error: `commit payload exceeds ${limits.maxCommitBodyBytes}-byte limit` },
					413,
				)
			}
			const parentCommitId = url.searchParams.get("parent_commit_id") ?? ""
			const replace = url.searchParams.get("replace")
			if (replace !== null && replace !== "true" && replace !== "false") {
				await request.body?.cancel().catch(() => undefined)
				return jsonResponse({ error: "replace must be true or false" }, 400)
			}
			try {
				const committed = await repo.commitChanges(
					{
						refName: scope.refName,
						author: defaultAuthor,
						message: url.searchParams.get("message") || "workspace-agent commit",
						parentCommitId: parentCommitId === "" ? null : parentCommitId,
						replace: replace === "true",
						maxBytes: limits.maxCommitBodyBytes,
					},
					request.body ?? new Blob([]).stream(),
				)
				if (!committed.committed) {
					switch (committed.refused) {
						case "parent_conflict":
							return jsonResponse(
								{
									error: "the ref's head is not the expected parent commit",
									head_commit_id: committed.headCommitId ?? "",
								},
								409,
							)
						case "blob_out_of_scope":
							return jsonResponse({ error: committed.message }, 403)
						case "too_large":
							return jsonResponse({ error: committed.message }, 413)
					}
				}
				return jsonResponse(
					{
						commit_id: committed.commit.commitId,
						tree_id: committed.commit.treeId,
						ref: scope.refName,
					},
					201,
				)
			} catch (error) {
				return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400)
			}
		}

		return jsonResponse({ error: "not found" }, 404)
	}
}
