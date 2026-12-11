import * as Schema from "effect/Schema"
import type { RepoStore, TreeEntry } from "./RepoStore.ts"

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
	ref: Schema.String,
	parent_commit_id: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Schema.String),
	entries: Schema.Array(TreeEntryWireSchema),
})

const decodeCheckBlobs = Schema.decodeUnknownSync(Schema.fromJsonString(CheckBlobsBodySchema))
const decodeCreateCommit = Schema.decodeUnknownSync(Schema.fromJsonString(CreateCommitBodySchema))

const jsonResponse = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	})

const SHA256_PATH_RE = /^\/blobs\/([0-9a-f]{64})$/u

/**
 * HTTP protocol adapter exposing a RepoStore to the UID-1002 Go workspace-agent:
 * - `GET /tree?ref=...&commit=...`
 * - `POST /blobs/check`
 * - `GET /blobs/:sha256`
 * - `PUT /blobs/:sha256`
 * - `POST /commits`
 */
export const makeRepoHttpHandler = (
	repo: RepoStore,
	options?: {
		readonly authToken?: string
		readonly author?: string
	},
): ((request: Request) => Promise<Response>) => {
	const expectedAuth =
		options?.authToken !== undefined && options.authToken.length > 0
			? `Bearer ${options.authToken}`
			: null
	const defaultAuthor = options?.author ?? "workspace-agent"

	return async (request: Request): Promise<Response> => {
		if (expectedAuth !== null && request.headers.get("authorization") !== expectedAuth) {
			return jsonResponse({ error: "unauthorized" }, 401)
		}
		const url = new URL(request.url)
		const pathname = url.pathname.replace(/\/+$/u, "") || "/"

		if (request.method === "GET" && pathname === "/tree") {
			const commitParam = url.searchParams.get("commit")
			const refParam = url.searchParams.get("ref") ?? "refs/heads/main"
			let commitId = commitParam ?? ""
			if (commitId === "") {
				const ref = repo.getRef(refParam)
				if (ref === null) {
					return jsonResponse({ error: `ref ${refParam} not found` }, 404)
				}
				commitId = ref.commitId
			}
			if (commitId === "") {
				return jsonResponse({ ref: refParam, commit_id: "", tree_id: "", entries: [] })
			}
			const commit = repo.getCommit(commitId)
			if (commit === null) {
				return jsonResponse({ error: `commit ${commitId} not found` }, 404)
			}
			const entries = repo.getTree(commit.treeId) ?? []
			return jsonResponse({
				ref: refParam,
				commit_id: commit.commitId,
				tree_id: commit.treeId,
				entries,
			})
		}

		if (request.method === "POST" && pathname === "/blobs/check") {
			const text = await request.text()
			let parsed: { readonly sha256s: ReadonlyArray<string> }
			try {
				parsed = decodeCheckBlobs(text)
			} catch {
				return jsonResponse({ error: "invalid blobs/check payload" }, 400)
			}
			const missing = repo.hasBlobs(parsed.sha256s)
			return jsonResponse({ missing })
		}

		const blobMatch = SHA256_PATH_RE.exec(pathname)
		if (blobMatch !== null) {
			const sha256 = blobMatch[1] ?? ""
			if (request.method === "GET") {
				const blob = await repo.getBlob(sha256)
				if (blob === null) {
					return jsonResponse({ error: "blob not found" }, 404)
				}
				const copy = new Uint8Array(blob.bytes.byteLength)
				copy.set(blob.bytes)
				return new Response(copy, {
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

		if (request.method === "POST" && pathname === "/commits") {
			const text = await request.text()
			let parsed: ReturnType<typeof decodeCreateCommit>
			try {
				parsed = decodeCreateCommit(text)
			} catch {
				return jsonResponse({ error: "invalid commit payload" }, 400)
			}
			const entries: ReadonlyArray<TreeEntry> = parsed.entries.map((entry) => ({
				path: entry.path,
				sha256: entry.sha256,
				size: entry.size,
				mode: entry.mode ?? 0o644,
			}))
			const treeId = await repo.createTree(entries)
			const committed = await repo.commitRef({
				refName: parsed.ref,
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
					ref: parsed.ref,
				},
				201,
			)
		}

		return jsonResponse({ error: "not found" }, 404)
	}
}
