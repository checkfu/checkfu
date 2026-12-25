import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import type { RepoStub } from "../Repo/RepoClient.ts"
import type { CommitRecord, TreeEntry } from "../Repo/RepoStore.ts"

const MEMORY_MAIN_REF = "refs/heads/main"
const REDACTIONS_PATH = ".checkfu/memory-redactions.json"
/** Exists once the record of redactions was rebuilt from the history. Memories are written to main only. */
const REBUILT_REF = "refs/meta/redactions-rebuilt"
const REDACT_ATTEMPTS = 16

export interface MemoryVersionSummary {
	readonly commitId: string
	readonly parentId: string | null
	readonly author: string
	readonly message: string
	readonly createdAt: number
	readonly redacted: boolean
	readonly redactionReason: string | null
}

export class MemoryVersionNotFound extends Data.TaggedError("MemoryVersionNotFound")<{
	readonly commitId: string
	readonly message: string
}> {}

/** Other changes to the store came first each time this one was tried. */
export class MemoryStoreBusy extends Data.TaggedError("MemoryStoreBusy") {}

/** One page of a memory's saved versions, newest first, and where the next page starts. */
export interface MemoryVersionPage {
	readonly versions: ReadonlyArray<MemoryVersionSummary>
	readonly next: string | null
}

export interface MemoryStoreIdentity {
	readonly tenantId: string
	readonly lineageId: string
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

const withoutSlashes = (path: string) => path.replace(/^\/+/, "").replace(/\/+$/, "")

/** How many commits one page of a memory's versions looks at, and how many pages of those at most. */
const VERSION_SCAN_PAGE = 200
const VERSION_SCAN_PAGES = 10

const MemoryPathMetadata = Schema.fromJsonString(
	Schema.Struct({ memory_path: Schema.optionalKey(Schema.String) }),
)
const decodeMemoryPathMetadata = Schema.decodeUnknownOption(MemoryPathMetadata)

const RedactionMetadata = Schema.fromJsonString(
	Schema.Struct({ redacted_commit_id: Schema.optionalKey(Schema.String) }),
)
const decodeRedactionMetadata = Schema.decodeUnknownOption(RedactionMetadata)

const summaryOf = (commit: CommitRecord, redactions: RedactionMap): MemoryVersionSummary => {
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
}

/**
 * Whether a commit saved or deleted the memory at `path`. A commit says so in its metadata; a delete
 * made before that was recorded says so in its message.
 */
const commitTouches = (commit: CommitRecord, path: string): boolean => {
	const wanted = withoutSlashes(path)
	const recorded = Option.getOrUndefined(decodeMemoryPathMetadata(commit.metadataJson))?.memory_path
	return recorded === undefined
		? commit.message === `delete ${path}` || commit.message === `delete /${wanted}`
		: withoutSlashes(recorded) === wanted
}

/**
 * Effect-native Versioned Memory Store backed directly by a `RepoLineageDO` stub (`RepoClient`).
 * Supports immutable commits per memory write/delete, full version history, historical reads,
 * and per-version redaction without requiring any extra storage engine.
 */
export const makeVersionedMemoryStoreFromStub = (
	stub: RepoStub,
	identity?: MemoryStoreIdentity,
) => {
	let initialized = false

	const ensureInitialized = (): Effect.Effect<void> =>
		Effect.suspend(() => {
			if (initialized || identity === undefined) {
				return Effect.void
			}
			return stub.init(identity.tenantId, identity.lineageId).pipe(
				Effect.tap(() =>
					Effect.sync(() => {
						initialized = true
					}),
				),
				Effect.asVoid,
			)
		})

	const recordText = (at?: string): Effect.Effect<string> =>
		Effect.map(stub.readFileAtRef(MEMORY_MAIN_REF, REDACTIONS_PATH, at), (file) =>
			file === null ? "{}" : textDecoder.decode(file.bytes),
		)

	const readRecord = (at?: string): Effect.Effect<RedactionMap> =>
		Effect.map(recordText(at), decodeRedactionMap)

	const headOfMain = (): Effect.Effect<CommitRecord | null> =>
		Effect.flatMap(stub.getRef(MEMORY_MAIN_REF), (ref) => stub.getCommit(ref?.commitId ?? ""))

	const isRebuilt = (): Effect.Effect<boolean> =>
		Effect.map(stub.getRef(REBUILT_REF), (ref) => ref !== null)

	/** Every redaction made up to `head`: its commit names the version, and the record it wrote the reason. */
	const redactionsInHistory = (head: CommitRecord): Effect.Effect<RedactionMap> =>
		Effect.gen(function* () {
			const made: Array<{ readonly commit: CommitRecord; readonly redacted: string }> = []
			let page: ReadonlyArray<CommitRecord> = [head]
			for (let last: CommitRecord | undefined = head; last !== undefined; last = page.at(-1)) {
				for (const commit of page) {
					const redacted = Option.getOrUndefined(
						decodeRedactionMetadata(commit.metadataJson),
					)?.redacted_commit_id
					if (redacted !== undefined) {
						made.push({ commit, redacted })
					}
				}
				page = yield* stub.listCommitHistory(MEMORY_MAIN_REF, VERSION_SCAN_PAGE, last.commitId)
			}
			const entries = yield* Effect.forEach(
				made.toReversed(),
				({ commit, redacted }) =>
					Effect.map(
						readRecord(commit.commitId),
						(record) =>
							[redacted, record[redacted] ?? { reason: "", redactedAt: commit.createdAt }] as const,
					),
				{ concurrency: 8 },
			)
			return Object.fromEntries(entries)
		})

	/** Commits `record` on top of `head`; false when another commit came first. */
	const commitRecord = (
		head: CommitRecord,
		record: RedactionMap,
		by: { readonly author: string; readonly message: string; readonly metadata?: unknown },
	): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			const files = yield* stub.getTree(head.treeId)
			if (files === null) {
				return yield* Effect.die(new Error(`The files of commit ${head.commitId} are missing.`))
			}
			const { sha256, size } = yield* stub.putBlob(textEncoder.encode(JSON.stringify(record)))
			const { committed } = yield* stub.commitRef({
				...by,
				refName: MEMORY_MAIN_REF,
				treeId: yield* stub.createTree([
					...files.filter(({ path }) => path !== REDACTIONS_PATH),
					{ path: REDACTIONS_PATH, sha256, size, mode: 0o644 },
				]),
				expectedParentId: head.commitId,
			})
			return committed
		})

	/**
	 * Which versions are redacted. The first read of a store takes them from its history and writes
	 * its record again where that differs; a read that another commit overtakes leaves that to the next.
	 */
	const readRedactions = (): Effect.Effect<RedactionMap> =>
		Effect.gen(function* () {
			if (yield* isRebuilt()) {
				return yield* readRecord()
			}
			const head = yield* headOfMain()
			if (head === null) {
				return {}
			}
			const redactions = yield* redactionsInHistory(head)
			yield* ensureInitialized()
			const by = { author: "checkfu", message: "rebuild the record of redactions" }
			if (
				(yield* recordText(head.commitId)) === JSON.stringify(redactions) ||
				(yield* commitRecord(head, redactions, by))
			) {
				yield* stub.commitRef({
					...by,
					refName: REBUILT_REF,
					treeId: yield* stub.createTree([]),
					expectedParentId: null,
				})
			}
			return redactions
		})

	const writeMemory = (input: {
		readonly path: string
		readonly content: string
		readonly author: string
		readonly message?: string
	}): Effect.Effect<CommitRecord> =>
		Effect.gen(function* () {
			yield* ensureInitialized()
			const result = yield* stub.applyFileChanges({
				refName: MEMORY_MAIN_REF,
				author: input.author,
				message: input.message ?? `update ${input.path}`,
				writes: [{ path: input.path, bytes: textEncoder.encode(input.content) }],
				metadata: { memory_path: input.path },
			})
			return result.commit
		})

	const deleteMemory = (input: {
		readonly path: string
		readonly author: string
	}): Effect.Effect<CommitRecord> =>
		Effect.gen(function* () {
			yield* ensureInitialized()
			const result = yield* stub.applyFileChanges({
				refName: MEMORY_MAIN_REF,
				author: input.author,
				message: `delete ${input.path}`,
				deletes: [input.path],
				metadata: { memory_path: input.path },
			})
			return result.commit
		})

	const redactVersion = (input: {
		readonly commitId: string
		readonly reason: string
		readonly author: string
	}): Effect.Effect<void, MemoryVersionNotFound | MemoryStoreBusy> =>
		Effect.gen(function* () {
			const unknown = new MemoryVersionNotFound({
				commitId: input.commitId,
				message: `Unknown memory version ${input.commitId}`,
			})
			if ((yield* stub.getCommit(input.commitId)) === null) {
				return yield* unknown
			}
			yield* ensureInitialized()
			const redactedAt = yield* Clock.currentTimeMillis
			// The record is one file, so it is written only on top of the commit it was read from.
			yield* Effect.gen(function* () {
				const rebuilt = yield* isRebuilt()
				const head = yield* headOfMain()
				if (head === null) {
					return yield* unknown
				}
				const redactions = rebuilt
					? yield* readRecord(head.commitId)
					: yield* redactionsInHistory(head)
				const committed = yield* commitRecord(
					head,
					{ ...redactions, [input.commitId]: { reason: input.reason, redactedAt } },
					{
						author: input.author,
						message: `redact ${input.commitId.slice(0, 12)}`,
						metadata: { redacted_commit_id: input.commitId },
					},
				)
				if (!committed) {
					return yield* new MemoryStoreBusy()
				}
			}).pipe(
				Effect.retry({
					while: Predicate.isTagged("MemoryStoreBusy"),
					times: REDACT_ATTEMPTS - 1,
					schedule: Schedule.spaced("50 millis").pipe(Schedule.jittered),
				}),
			)
		})

	const listVersions = (limit = 50): Effect.Effect<ReadonlyArray<MemoryVersionSummary>> =>
		Effect.gen(function* () {
			const redactions = yield* readRedactions()
			const commits = yield* stub.listCommitHistory(MEMORY_MAIN_REF, limit)
			return commits.map((commit) => {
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
		})

	/** The versions saved for the memory at `path`, newest first, after `before` when given. */
	const listVersionsOf = (
		path: string,
		limit: number,
		before?: string,
	): Effect.Effect<MemoryVersionPage> =>
		Effect.gen(function* () {
			const redactions = yield* readRedactions()
			const found: Array<CommitRecord> = []
			let from = before
			for (let scanned = 0; scanned < VERSION_SCAN_PAGES; scanned += 1) {
				const commits = yield* stub.listCommitHistory(MEMORY_MAIN_REF, VERSION_SCAN_PAGE, from)
				for (const commit of commits) {
					if (!commitTouches(commit, path)) {
						continue
					}
					if (found.length === limit) {
						return {
							versions: found.map((saved) => summaryOf(saved, redactions)),
							next: found.at(-1)?.commitId ?? null,
						}
					}
					found.push(commit)
				}
				const last = commits.at(-1)
				if (last === undefined || commits.length < VERSION_SCAN_PAGE) {
					return { versions: found.map((saved) => summaryOf(saved, redactions)), next: null }
				}
				from = last.commitId
			}
			return { versions: found.map((saved) => summaryOf(saved, redactions)), next: from ?? null }
		})

	const contentAt = (commit: CommitRecord, path: string): Effect.Effect<string | null> =>
		Effect.gen(function* () {
			const tree = (yield* stub.getTree(commit.treeId)) ?? []
			const wanted = withoutSlashes(path)
			const entry = tree.find((candidate) => candidate.path === wanted)
			const bytes = entry === undefined ? null : yield* stub.getBlob(entry.sha256)
			return bytes === null ? null : textDecoder.decode(bytes)
		})

	/** One saved version of the memory at `path` with its content; null when that commit did not touch it. */
	const readVersionOf = (
		commitId: string,
		path: string,
	): Effect.Effect<{
		readonly summary: MemoryVersionSummary
		readonly content: string | null
	} | null> =>
		Effect.gen(function* () {
			const commit = yield* stub.getCommit(commitId)
			if (commit === null || !commitTouches(commit, path)) {
				return null
			}
			const redactions = yield* readRedactions()
			const summary = summaryOf(commit, redactions)
			if (summary.redacted) {
				return { summary, content: null }
			}
			return { summary, content: yield* contentAt(commit, path) }
		})

	const readAtVersion = (
		commitId: string,
		path: string,
	): Effect.Effect<{ readonly content: string; readonly redacted: boolean } | null> =>
		Effect.gen(function* () {
			const redactions = yield* readRedactions()
			if (redactions[commitId] !== undefined) {
				return { content: "[REDACTED]", redacted: true }
			}
			const commit = yield* stub.getCommit(commitId)
			const content = commit === null ? null : yield* contentAt(commit, path)
			return content === null ? null : { content, redacted: false }
		})

	const listFiles = (): Effect.Effect<ReadonlyArray<TreeEntry>> =>
		Effect.map(stub.entriesOfRef(MEMORY_MAIN_REF), (entries) =>
			entries.filter((entry) => entry.path !== REDACTIONS_PATH),
		)

	return {
		writeMemory,
		deleteMemory,
		redactVersion,
		listVersions,
		listVersionsOf,
		readVersionOf,
		readAtVersion,
		listFiles,
	}
}
