import * as Schema from "effect/Schema"
import type { CommitRecord, RepoStore } from "../Repo/RepoStore.ts"

const MEMORY_MAIN_REF = "refs/heads/main"
const REDACTIONS_PATH = ".checkfu/memory-redactions.json"

export interface MemoryVersionSummary {
	readonly commitId: string
	readonly parentId: string | null
	readonly author: string
	readonly message: string
	readonly createdAt: number
	readonly redacted: boolean
	readonly redactionReason: string | null
}

export interface ZeroCopyOutputReference {
	readonly lineageId: string
	readonly refName: string
	readonly commitId: string
	readonly path: string
	readonly sha256: string
	readonly size: number
}

const RedactionEntrySchema = Schema.Struct({
	reason: Schema.String,
	redactedAt: Schema.Finite,
})

const decodeRedactionMap = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, RedactionEntrySchema)),
)

type RedactionMap = Readonly<
	Record<string, { readonly reason: string; readonly redactedAt: number }>
>

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/**
 * Versioned Memory Store backed directly by RepoLineageDO (PR 3.4):
 * - Every write produces an immutable commit with author/timestamp metadata.
 * - Supports full version history listing and per-version redaction.
 * - Zero extra storage engine needed (reuses RepoLineageDO SQLite + R2).
 */
export const makeVersionedMemoryStore = (repo: RepoStore) => {
	const readRedactions = async (): Promise<RedactionMap> => {
		const file = await repo.readFileAtRef(MEMORY_MAIN_REF, REDACTIONS_PATH)
		if (file === null) {
			return {}
		}
		return decodeRedactionMap(textDecoder.decode(file.bytes))
	}

	const writeMemory = async (input: {
		readonly path: string
		readonly content: string
		readonly author: string
		readonly message?: string
	}): Promise<CommitRecord> => {
		const result = await repo.applyFileChanges({
			refName: MEMORY_MAIN_REF,
			author: input.author,
			message: input.message ?? `update ${input.path}`,
			writes: [{ path: input.path, bytes: textEncoder.encode(input.content) }],
			metadata: { memory_path: input.path },
		})
		return result.commit
	}

	const deleteMemory = async (input: {
		readonly path: string
		readonly author: string
	}): Promise<CommitRecord> => {
		const result = await repo.applyFileChanges({
			refName: MEMORY_MAIN_REF,
			author: input.author,
			message: `delete ${input.path}`,
			deletes: [input.path],
		})
		return result.commit
	}

	const redactVersion = async (input: {
		readonly commitId: string
		readonly reason: string
		readonly author: string
	}): Promise<void> => {
		if (repo.getCommit(input.commitId) === null) {
			throw new Error(`Unknown memory version ${input.commitId}`)
		}
		const current = await readRedactions()
		const next = {
			...current,
			[input.commitId]: { reason: input.reason, redactedAt: Date.now() },
		}
		await repo.applyFileChanges({
			refName: MEMORY_MAIN_REF,
			author: input.author,
			message: `redact ${input.commitId.slice(0, 12)}`,
			writes: [{ path: REDACTIONS_PATH, bytes: textEncoder.encode(JSON.stringify(next)) }],
			metadata: { redacted_commit_id: input.commitId },
		})
	}

	const listVersions = async (limit = 50): Promise<ReadonlyArray<MemoryVersionSummary>> => {
		const redactions = await readRedactions()
		return repo.listCommitHistory(MEMORY_MAIN_REF, limit).map((commit) => {
			const redacted = redactions[commit.commitId]
			return {
				commitId: commit.commitId,
				parentId: commit.parentId,
				author: commit.author,
				message: redacted !== undefined ? "[REDACTED]" : commit.message,
				createdAt: commit.createdAt,
				redacted: redacted !== undefined,
				redactionReason: redacted?.reason ?? null,
			}
		})
	}

	const readAtVersion = async (
		commitId: string,
		path: string,
	): Promise<{ readonly content: string; readonly redacted: boolean } | null> => {
		const redactions = await readRedactions()
		if (redactions[commitId] !== undefined) {
			return { content: "[REDACTED]", redacted: true }
		}
		const commit = repo.getCommit(commitId)
		if (commit === null) {
			return null
		}
		const tree = repo.getTree(commit.treeId) ?? []
		const entry = tree.find((e) => e.path === path.replace(/^\/+/, ""))
		if (entry === undefined) {
			return null
		}
		const blob = await repo.getBlob(entry.sha256)
		return blob === null ? null : { content: textDecoder.decode(blob.bytes), redacted: false }
	}

	const listFiles = () =>
		repo.entriesOfRef(MEMORY_MAIN_REF).filter((entry) => entry.path !== REDACTIONS_PATH)

	return {
		writeMemory,
		deleteMemory,
		redactVersion,
		listVersions,
		readAtVersion,
		listFiles,
	}
}

/**
 * Zero-copy reference outputs (PR 3.4): resolves outputs under a prefix directly to committed
 * RepoLineageDO blob pointers without copying a single extra byte.
 */
export const resolveZeroCopyOutputs = (
	repo: RepoStore,
	lineageId: string,
	refName: string,
	outputsPrefix = "mnt/session/outputs",
): ReadonlyArray<ZeroCopyOutputReference> => {
	const ref = repo.getRef(refName)
	if (ref === null || ref.commitId === "") {
		return []
	}
	const prefix = `${outputsPrefix.replace(/^\/+/, "").replace(/\/+$/, "")}/`
	return repo
		.entriesOfRef(refName)
		.filter((entry) => entry.path.startsWith(prefix))
		.map((entry) => ({
			lineageId,
			refName,
			commitId: ref.commitId,
			path: entry.path.slice(prefix.length),
			sha256: entry.sha256,
			size: entry.size,
		}))
}
