import * as Schema from "effect/Schema"
import { MAX_CACHED_BLOB_BYTES, makeRepoStore } from "../Repo/RepoStore.ts"
import type { RepoR2Port, RepoStore, TreeEntry } from "../Repo/RepoStore.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"

export interface Archive {
	readonly chunks: AsyncIterable<Uint8Array>
	readonly compressed: boolean
}

export interface WorkspaceCheckpointStore {
	readonly read: () => Archive | undefined
	readonly replace: (archive: Archive) => Promise<void>
}

export async function* inPieces(
	chunks: AsyncIterable<Uint8Array>,
	size: number,
): AsyncGenerator<Uint8Array> {
	let piece = new Uint8Array(size)
	let filled = 0
	for await (const chunk of chunks) {
		let taken = 0
		while (taken < chunk.byteLength) {
			const fits = Math.min(size - filled, chunk.byteLength - taken)
			piece.set(chunk.subarray(taken, taken + fits), filled)
			filled += fits
			taken += fits
			if (filled === size) {
				yield piece
				piece = new Uint8Array(size)
				filled = 0
			}
		}
	}
	if (filled > 0) {
		yield piece.subarray(0, filled)
	}
}

const DEFAULT_CHECKPOINT_REF = "refs/heads/checkpoint"

const CheckpointMetadataSchema = Schema.fromJsonString(
	Schema.Struct({
		compressed: Schema.optionalKey(Schema.Boolean),
	}),
)

const decodeCheckpointCompressed = (metadataJson: string): boolean => {
	try {
		return Schema.decodeSync(CheckpointMetadataSchema)(metadataJson).compressed === true
	} catch {
		return false
	}
}

// Without a durable store every upload fails, so the outbox never marks a blob synced and the
// blob cache never evicts what is the only copy.
const makeLocalOnlyR2 = (): RepoR2Port => ({
	put: () => Promise.reject(new Error("No durable blob store is configured")),
	get: async () => null,
	deleteMany: async () => undefined,
})

export interface RepoWorkspaceDisk extends WorkspaceCheckpointStore {
	readonly repo: RepoStore
	readonly headCommitId: () => string | null
}

/**
 * Content-addressed workspace checkpoint store backed by `RepoStore` (SHA-256 deduplicated blobs,
 * atomic ref commits, and reachability GC), replacing legacy monolithic `SavedDisk` SQLite chunks.
 */
export const makeRepoWorkspaceDisk = (
	sql: DoSql,
	options: {
		readonly tenantId?: string
		readonly lineageId?: string
		readonly refName?: string
		readonly r2?: RepoR2Port
		readonly retainHistory?: boolean
	} = {},
): RepoWorkspaceDisk => {
	const refName = options.refName ?? DEFAULT_CHECKPOINT_REF
	const repo = makeRepoStore(sql, options.r2 ?? makeLocalOnlyR2())
	repo.ensureLineage(options.tenantId ?? "local", options.lineageId ?? "workspace")

	const headCommitId = (): string | null => {
		const ref = repo.getRef(refName)
		return ref === null || ref.commitId === "" ? null : ref.commitId
	}

	const read = (): Archive | undefined => {
		const commitId = headCommitId()
		if (commitId === null) {
			return undefined
		}
		const commit = repo.getCommit(commitId)
		if (commit === null) {
			return undefined
		}
		const entries = repo.getTree(commit.treeId)
		if (entries === null) {
			return undefined
		}
		const partEntries = entries.filter((entry) => entry.path.startsWith("part/"))
		const compressed = decodeCheckpointCompressed(commit.metadataJson)
		async function* streamParts(): AsyncGenerator<Uint8Array> {
			for (const entry of partEntries) {
				const blob = await repo.getBlob(entry.sha256)
				if (blob === null) {
					throw new Error(`Missing workspace checkpoint blob ${entry.sha256} for ${entry.path}`)
				}
				yield blob.bytes
			}
		}
		return {
			chunks: streamParts(),
			compressed,
		}
	}

	const replace = async (archive: Archive): Promise<void> => {
		const entries: Array<TreeEntry> = []
		let part = 0
		for await (const piece of inPieces(archive.chunks, MAX_CACHED_BLOB_BYTES)) {
			const stored = await repo.putBlob(piece)
			entries.push({
				path: `part/${String(part).padStart(8, "0")}`,
				sha256: stored.sha256,
				size: stored.size,
				mode: 0o10_0644,
			})
			part += 1
		}
		const treeId = await repo.createTree(entries)
		await repo.commitRef({
			refName,
			treeId,
			author: "workspace-machine",
			message: "workspace checkpoint",
			metadata: { compressed: archive.compressed, parts: part },
			orphan: options.retainHistory !== true,
		})
		if (options.retainHistory !== true) {
			await repo.collectGarbage()
		}
	}

	return {
		repo,
		headCommitId,
		read,
		replace,
	}
}
