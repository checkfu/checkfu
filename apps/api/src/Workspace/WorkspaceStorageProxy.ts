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
	TreeEntry,
} from "../Repo/RepoStore.ts"
import { parseContentLength, readRequestBodyBounded } from "./BoundedBody.ts"

const SHA256_RE = /^[0-9a-f]{64}$/u
const SHA256_PATH_RE = /^\/repo\/blobs\/([0-9a-f]{64})$/u
const UPLOADED_BLOB_PREFIX = "storage-uploaded-blob:"
const MAX_TRACKED_UPLOADED_BLOBS = 16_384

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
/** Maximum bytes accepted on `POST /repo/commits`. */
export const MAX_COMMIT_BODY_BYTES = 4 * 1024 * 1024

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const CheckBlobsBodySchema = Schema.Struct({
	sha256s: Schema.Array(Schema.String),
})

const TreeEntryWireSchema = Schema.Struct({
	path: Schema.String,
	sha256: Schema.String,
	size: NonNegativeInt,
	mode: Schema.optionalKey(NonNegativeInt),
})

const CreateCommitBodySchema = Schema.Struct({
	ref: Schema.optionalKey(Schema.String),
	parent_commit_id: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Schema.String),
	entries: Schema.Array(TreeEntryWireSchema),
})

const decodeCheckBlobs = Schema.decodeUnknownSync(Schema.fromJsonString(CheckBlobsBodySchema))
const decodeCreateCommit = Schema.decodeUnknownSync(Schema.fromJsonString(CreateCommitBodySchema))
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
	readonly entriesOfRef: (refName: string) => Promise<ReadonlyArray<TreeEntry>>
	readonly hasBlobs: (shas: ReadonlyArray<string>) => Promise<ReadonlyArray<string>>
	/** A blob of the tree at the ref's head, or null when that tree does not hold it. */
	readonly openBlob: (
		refName: string,
		sha256: string,
	) => Promise<{
		readonly size: number
		readonly body: Uint8Array | ReadableStream<Uint8Array>
	} | null>
	readonly putBlobStream: (
		sha256: string,
		size: number,
		body: ReadableStream<Uint8Array>,
	) => Promise<{ readonly sha256: string; readonly size: number }>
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
	}) => Promise<CommitOutcome>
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

interface WorkspaceUploadedBlobStore {
	readonly get: (scopeKey: string, sha256: string) => number | undefined
	readonly put: (scopeKey: string, sha256: string, size: number) => void
	readonly deleteMany: (scopeKey: string, sha256s: ReadonlyArray<string>) => void
}

interface WorkspaceUploadedBlobKv {
	readonly put: (key: string, value: unknown) => void
	readonly delete: (key: string) => boolean | void
	readonly list: <A = unknown>(options?: {
		readonly prefix?: string
	}) => Iterable<readonly [string, A]>
}

const makeInMemoryUploadedBlobStore = (): WorkspaceUploadedBlobStore => {
	const uploaded = new Map<string, number>()
	return {
		get: (scopeKey, sha256) => uploaded.get(`${scopeKey}:${sha256}`),
		put: (scopeKey, sha256, size) => {
			const key = `${scopeKey}:${sha256}`
			if (!uploaded.has(key) && uploaded.size >= MAX_TRACKED_UPLOADED_BLOBS) {
				const oldest = uploaded.keys().next().value
				if (oldest !== undefined) {
					uploaded.delete(oldest)
				}
			}
			uploaded.set(key, size)
		},
		deleteMany: (scopeKey, sha256s) => {
			for (const sha256 of sha256s) {
				uploaded.delete(`${scopeKey}:${sha256}`)
			}
		},
	}
}

/** Persists bounded session-uploaded blob authorizations (`sha256 -> size`) in DO KV so commits survive eviction. */
export const makeKvUploadedBlobStore = (
	kv: WorkspaceUploadedBlobKv,
): WorkspaceUploadedBlobStore => {
	let cache: Map<string, number> | undefined
	const ensureLoaded = (): Map<string, number> => {
		if (cache !== undefined) {
			return cache
		}
		const loaded = new Map<string, number>()
		for (const [key, value] of kv.list<unknown>({ prefix: UPLOADED_BLOB_PREFIX })) {
			if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
				loaded.set(key.slice(UPLOADED_BLOB_PREFIX.length), value)
			}
		}
		cache = loaded
		return loaded
	}
	return {
		get: (scopeKey, sha256) => ensureLoaded().get(`${scopeKey}:${sha256}`),
		put: (scopeKey, sha256, size) => {
			const loaded = ensureLoaded()
			const key = `${scopeKey}:${sha256}`
			if (!loaded.has(key) && loaded.size >= MAX_TRACKED_UPLOADED_BLOBS) {
				const oldest = loaded.keys().next().value
				if (oldest !== undefined) {
					loaded.delete(oldest)
					kv.delete(`${UPLOADED_BLOB_PREFIX}${oldest}`)
				}
			}
			loaded.set(key, size)
			kv.put(`${UPLOADED_BLOB_PREFIX}${key}`, size)
		},
		deleteMany: (scopeKey, sha256s) => {
			const loaded = ensureLoaded()
			for (const sha256 of sha256s) {
				const key = `${scopeKey}:${sha256}`
				if (loaded.delete(key)) {
					kv.delete(`${UPLOADED_BLOB_PREFIX}${key}`)
				}
			}
		},
	}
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
	entriesOfRef: (refName) => Promise.resolve(repo.entriesOfRef(refName)),
	hasBlobs: (shas) => Promise.resolve(repo.hasBlobs(shas)),
	openBlob: async (refName, sha256) => {
		const blob = await repo.getRefBlob(refName, sha256)
		const body = blob === null ? null : (blob.bytes ?? (await readObject(blob.key)))
		return blob === null || body === null ? null : { size: blob.size, body }
	},
	putBlobStream: (sha256, size, body) => repo.putBlobStream(sha256, size, body),
	putBlob: (bytes, expectedSha256) => repo.putBlob(bytes, expectedSha256),
	createTree: (entries) => repo.createTree(entries),
	commitRef: (input) => commitOutcome(repo.commitRef(input)),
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

const storageScopeKey = (scope: WorkspaceStorageScope): string =>
	`${encodeURIComponent(scope.tenantId)}:${encodeURIComponent(scope.lineageId)}:${encodeURIComponent(scope.refName)}`

/**
 * Bounded internal HTTP proxy serving container workspace storage from host-owned DO/R2 bindings.
 *
 * Security invariants:
 * - Identity comes exclusively from `resolveScope()` (bound via platform `ctx.props.sandbox`);
 *   no container-supplied credential or header can widen access, and unconfigured scopes fail closed (`503`).
 * - Repo reads and existence checks only reveal blobs on this session's own ref or uploaded by this session.
 * - Repo commits are restricted to the session's own ref, only accept blobs authorized for this session,
 *   and enforce exact verified non-negative integer blob sizes.
 * - Shared environment dependency-cache seeds are strictly read-only (`GET /dep-cache/seed`);
 *   any write to `/dep-cache/seed` or any path other than `/dep-cache/session` is refused (`403`).
 */
export const makeWorkspaceStorageProxy = (options: {
	readonly resolveScope: () => WorkspaceStorageScope | null
	readonly resolveRepo: (lineageId: string) => WorkspaceStorageRepoPort
	readonly depCache: WorkspaceStorageDepCachePort
	readonly uploadedBlobs?: WorkspaceUploadedBlobStore
	readonly limits?: Partial<WorkspaceStorageProxyLimits>
	readonly author?: string
}): ((request: Request) => Promise<Response>) => {
	const defaultAuthor = options.author ?? "workspace-agent"
	const uploadedBlobs = options.uploadedBlobs ?? makeInMemoryUploadedBlobStore()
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
		const scopeKey = storageScopeKey(scope)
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
			const refEntries = await repo.entriesOfRef(scope.refName)
			const authorized = new Set<string>(refEntries.map((entry) => entry.sha256))
			for (const sha of parsed.sha256s) {
				if (uploadedBlobs.get(scopeKey, sha) !== undefined) {
					authorized.add(sha)
				}
			}
			const authorizedCandidates = [...new Set(parsed.sha256s.filter((sha) => authorized.has(sha)))]
			const missingAuthorized =
				authorizedCandidates.length === 0
					? new Set<string>()
					: new Set(await repo.hasBlobs(authorizedCandidates))
			const missing = parsed.sha256s.filter(
				(sha) => !authorized.has(sha) || missingAuthorized.has(sha),
			)
			return jsonResponse({ missing })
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
					const alreadyUploaded = uploadedBlobs.get(scopeKey, sha256) !== undefined
					let size: number
					// A blob too large to cache beside the tree goes to storage as it arrives.
					if (declared !== null && declared > MAX_CACHED_BLOB_BYTES && request.body !== null) {
						size = (await repo.putBlobStream(sha256, declared, request.body)).size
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
						await repo.putBlob(body.bytes, sha256)
						size = body.bytes.byteLength
					}
					uploadedBlobs.put(scopeKey, sha256, size)
					return jsonResponse({ sha256, size }, alreadyUploaded ? 409 : 201)
				} catch (error) {
					return jsonResponse(
						{ error: error instanceof Error ? error.message : String(error) },
						400,
					)
				}
			}
		}

		if (request.method === "POST" && pathname === "/repo/commits") {
			const body = await readRequestBodyBounded(request, limits.maxCommitBodyBytes)
			if (!body.ok) {
				return jsonResponse({ error: `commit payload exceeds ${body.limitBytes}-byte limit` }, 413)
			}
			let parsed: ReturnType<typeof decodeCreateCommit>
			try {
				parsed = decodeCreateCommit(utf8Decoder.decode(body.bytes))
			} catch {
				return jsonResponse({ error: "invalid commit payload" }, 400)
			}
			if (parsed.ref !== undefined && parsed.ref !== "" && parsed.ref !== scope.refName) {
				return jsonResponse({ error: "commits are limited to the session ref" }, 403)
			}
			const refEntries = await repo.entriesOfRef(scope.refName)
			const refSizes = new Map<string, number>()
			for (const entry of refEntries) {
				refSizes.set(entry.sha256, entry.size)
			}
			const entries: Array<TreeEntry> = []
			for (const entry of parsed.entries) {
				if (!SHA256_RE.test(entry.sha256)) {
					return jsonResponse({ error: "invalid sha256 digest" }, 400)
				}
				if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
					return jsonResponse({ error: "invalid tree entry size" }, 400)
				}
				const expectedSize = uploadedBlobs.get(scopeKey, entry.sha256) ?? refSizes.get(entry.sha256)
				if (expectedSize === undefined) {
					return jsonResponse({ error: "tree entry references blob outside session scope" }, 403)
				}
				if (entry.size !== expectedSize) {
					return jsonResponse({ error: "tree entry size does not match stored blob size" }, 400)
				}
				entries.push({
					path: entry.path,
					sha256: entry.sha256,
					size: entry.size,
					mode: entry.mode ?? 0o644,
				})
			}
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
				if (!committed.committed) {
					return jsonResponse(
						{
							error: "the ref's head is not the expected parent commit",
							head_commit_id: committed.headCommitId ?? "",
						},
						409,
					)
				}
				uploadedBlobs.deleteMany(
					scopeKey,
					entries.map((entry) => entry.sha256),
				)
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
