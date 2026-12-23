import { MAX_MEMORIES_PER_STORE, MemoryId, MemoryStoreId } from "@checkfu/sdk/Schemas"
import type {
	MemoryIndexEntry,
	MemorySnapshot,
	WorkspaceId,
	WritePrecondition,
} from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	MemoryVersionNotFound,
	makeVersionedMemoryStoreFromStub,
} from "./Memory/VersionedMemoryStore.ts"
import type { MemoryVersionPage, MemoryVersionSummary } from "./Memory/VersionedMemoryStore.ts"
import { RepoClient } from "./Repo/RepoClient.ts"
import { TenantClient } from "./Tenant/TenantClient.ts"
import type { TenantStub } from "./Tenant/TenantClient.ts"
import type {
	TenantMemoryRecord,
	TenantMemoryStoreRecord,
	TenantMemoryWritePrecondition,
} from "./Tenant/TenantStore.ts"

export class MemoryPathConflict extends Schema.TaggedError<
	MemoryPathConflict,
	{ readonly brand: unique symbol }
>()("MemoryPathConflict", { path: Schema.String, conflicts_with: Schema.String }) {}

class MemoryStoreNotFoundError extends Schema.TaggedError<
	MemoryStoreNotFoundError,
	{ readonly brand: unique symbol }
>()("MemoryStoreNotFound", { memory_store_id: Schema.String }) {}

class MemoryStoreArchivedError extends Schema.TaggedError<
	MemoryStoreArchivedError,
	{ readonly brand: unique symbol }
>()("MemoryStoreArchived", { memory_store_id: Schema.String }) {}

class MemoryStoreFullError extends Schema.TaggedError<
	MemoryStoreFullError,
	{ readonly brand: unique symbol }
>()("MemoryStoreFull", { memory_store_id: Schema.String, memory_count: Schema.Finite }) {}

class MemoryAlreadyExistsError extends Schema.TaggedError<
	MemoryAlreadyExistsError,
	{ readonly brand: unique symbol }
>()("MemoryAlreadyExists", { memory_id: Schema.String }) {}

class MemoryNotFoundError extends Schema.TaggedError<
	MemoryNotFoundError,
	{ readonly brand: unique symbol }
>()("MemoryNotFound", { memory_id: Schema.String }) {}

class MemoryPreconditionFailedError extends Schema.TaggedError<
	MemoryPreconditionFailedError,
	{ readonly brand: unique symbol }
>()("MemoryPreconditionFailed", {
	memory_id: Schema.String,
	content_sha256: Schema.String,
}) {}

export const holdsOrIsHeldBy = (a: string, b: string): boolean =>
	a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

export type MemoryWritePrecondition =
	| WritePrecondition
	| { readonly type: "exclusive" }
	/** Like `content_sha256`, but fails when another writer already saved the same text. */
	| { readonly type: "replaces"; readonly content_sha256: string }

export interface MemoryWrite {
	readonly storeId: MemoryStoreId
	readonly memoryId: MemoryId
	readonly path: string
	readonly content: string
	readonly content_sha256: string
	readonly content_size_bytes: number
	readonly precondition: MemoryWritePrecondition
	readonly sessionId: string | null
	/** Who saved it, when that is neither a session nor a call to the API. */
	readonly author?: string
	readonly workspaceId?: WorkspaceId
}

export interface MemoryDelete {
	readonly storeId: MemoryStoreId
	readonly memoryId: MemoryId
	readonly path?: string
	readonly expected_content_sha256: string | null
	readonly author: string
	readonly workspaceId?: WorkspaceId
}

export interface MemoryWriteOutcome {
	readonly memory: MemorySnapshot
	readonly version: number
	readonly commitId: string | null
	readonly commit: { readonly stream: string; readonly version: number } | undefined
	readonly listed: boolean
}

const toMemorySnapshot = (record: TenantMemoryRecord): MemorySnapshot => ({
	id: MemoryId.make(record.id),
	type: "memory",
	memory_store_id: MemoryStoreId.make(record.memory_store_id),
	path: record.path,
	content: record.content,
	content_sha256: record.content_sha256,
	content_size_bytes: record.content_size_bytes,
	version: record.version,
	created_at: DateTime.makeUnsafe(record.created_at),
	updated_at: DateTime.makeUnsafe(record.updated_at),
})

const toMemoryIndexEntry = (record: TenantMemoryRecord): MemoryIndexEntry => ({
	id: MemoryId.make(record.id),
	path: record.path,
	content_sha256: record.content_sha256,
	content_size_bytes: record.content_size_bytes,
	created_at: DateTime.makeUnsafe(record.created_at),
	updated_at: DateTime.makeUnsafe(record.updated_at),
})

const writeOutcomeOf = (record: TenantMemoryRecord): MemoryWriteOutcome => ({
	memory: toMemorySnapshot(record),
	version: record.version,
	commitId: record.commit_id,
	commit: { stream: `Memory/${record.id}`, version: record.version },
	listed: true,
})

const listAllLiveRecords = (
	tenant: TenantStub,
	storeId: MemoryStoreId,
): Effect.Effect<ReadonlyArray<TenantMemoryRecord>> =>
	Effect.gen(function* () {
		const collected: Array<TenantMemoryRecord> = []
		let afterPath: string | undefined
		for (let pageIndex = 0; pageIndex < 16; pageIndex += 1) {
			const page = yield* tenant.listMemoriesV2({
				memory_store_id: storeId,
				...(afterPath === undefined ? {} : { after_path: afterPath }),
				limit: MAX_MEMORIES_PER_STORE,
			})
			collected.push(...page.data)
			if (page.next_after_path === null) {
				break
			}
			afterPath = page.next_after_path
		}
		return collected
	})

/** Finds the version history of a memory store. Everything that writes a memory saves a version there. */
export const MemoryVersions = Effect.gen(function* () {
	const repoClient = yield* RepoClient
	return (store: TenantMemoryStoreRecord) =>
		store.lineage_id === ""
			? null
			: makeVersionedMemoryStoreFromStub(repoClient.forLineage(store.lineage_id), {
					tenantId: store.workspace_id,
					lineageId: store.lineage_id,
				})
})

export const sessionAuthor = (sessionId: string) => `session:${sessionId}`
export const automationRunAuthor = (runId: string) => `automation_run:${runId}`

export const MemoryAccess = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const versionedStoreFor = yield* MemoryVersions

	const resolveStore = (storeId: MemoryStoreId, workspaceId?: WorkspaceId) =>
		workspaceId !== undefined
			? tenants.forTenant(workspaceId).getMemoryStoreV2(storeId)
			: tenants.getMemoryStoreById(storeId)

	const currentIndex = (
		storeId: MemoryStoreId,
		_after?: ReadonlyArray<{ readonly stream: string; readonly version: number }>,
		workspaceId?: WorkspaceId,
	): Effect.Effect<{
		readonly entries: ReadonlyArray<MemoryIndexEntry>
		readonly layout_version: number
	}> =>
		Effect.gen(function* () {
			const store = yield* resolveStore(storeId, workspaceId)
			if (store === null || store.status === "deleted") {
				return { entries: [], layout_version: 0 }
			}
			const records = yield* listAllLiveRecords(tenants.forTenant(store.workspace_id), storeId)
			return {
				entries: records.map(toMemoryIndexEntry),
				layout_version: store.layout_version,
			}
		})

	const read = (
		storeId: MemoryStoreId,
		memoryId: MemoryId,
		workspaceId?: WorkspaceId,
	): Effect.Effect<MemorySnapshot | null> =>
		Effect.gen(function* () {
			const store = yield* resolveStore(storeId, workspaceId)
			if (store === null || store.status === "deleted") {
				return null
			}
			const record = yield* tenants.forTenant(store.workspace_id).getMemoryV2(storeId, memoryId)
			if (record === null || record.status !== "present" || record.memory_store_id !== storeId) {
				return null
			}
			return toMemorySnapshot(record)
		})

	const write = (
		request: MemoryWrite,
	): Effect.Effect<
		MemoryWriteOutcome,
		| MemoryStoreNotFoundError
		| MemoryStoreArchivedError
		| MemoryStoreFullError
		| MemoryAlreadyExistsError
		| MemoryNotFoundError
		| MemoryPreconditionFailedError
		| MemoryPathConflict
	> =>
		Effect.gen(function* () {
			const store = yield* resolveStore(request.storeId, request.workspaceId)
			if (store === null || store.status === "deleted") {
				return yield* new MemoryStoreNotFoundError({ memory_store_id: request.storeId })
			}
			if (store.status !== "active") {
				return yield* new MemoryStoreArchivedError({ memory_store_id: request.storeId })
			}
			const tenant = tenants.forTenant(store.workspace_id)
			const existing = yield* tenant.getMemoryByPathV2(request.storeId, request.path)
			const isPresent = existing !== null && existing.status === "present"
			const { precondition } = request

			if (precondition.type === "exclusive" && isPresent) {
				return yield* new MemoryAlreadyExistsError({ memory_id: request.memoryId })
			}
			if (precondition.type === "absent" && isPresent) {
				if (existing.content_sha256 === request.content_sha256) {
					return writeOutcomeOf(existing)
				}
				return yield* new MemoryAlreadyExistsError({ memory_id: request.memoryId })
			}
			if (precondition.type === "present" && !isPresent) {
				return yield* new MemoryNotFoundError({ memory_id: request.memoryId })
			}
			if (precondition.type === "content_sha256" || precondition.type === "replaces") {
				if (!isPresent) {
					return yield* new MemoryNotFoundError({ memory_id: request.memoryId })
				}
				if (
					precondition.type === "content_sha256" &&
					existing.content_sha256 === request.content_sha256
				) {
					return writeOutcomeOf(existing)
				}
				if (existing.content_sha256 !== precondition.content_sha256) {
					return yield* new MemoryPreconditionFailedError({
						memory_id: request.memoryId,
						content_sha256: precondition.content_sha256,
					})
				}
			}
			if (isPresent && existing.content_sha256 === request.content_sha256) {
				return writeOutcomeOf(existing)
			}
			if (!isPresent) {
				if (store.memory_count >= MAX_MEMORIES_PER_STORE) {
					return yield* new MemoryStoreFullError({
						memory_store_id: request.storeId,
						memory_count: store.memory_count,
					})
				}
				const live = yield* listAllLiveRecords(tenant, request.storeId)
				const clash = live.find((entry) => holdsOrIsHeldBy(entry.path, request.path))
				if (clash !== undefined) {
					return yield* new MemoryPathConflict({
						path: request.path,
						conflicts_with: clash.path,
					})
				}
			}

			const versioned = versionedStoreFor(store)
			let commitId: string | null = null
			if (versioned !== null) {
				const author =
					request.author ?? (request.sessionId === null ? "api" : sessionAuthor(request.sessionId))
				const commit = yield* versioned.writeMemory({
					path: request.path,
					content: request.content,
					author,
					message: isPresent ? `update ${request.path}` : `create ${request.path}`,
				})
				commitId = commit.commitId
			}

			const sqlPrecondition: TenantMemoryWritePrecondition =
				precondition.type === "exclusive" || precondition.type === "absent"
					? { type: "if_not_exists" }
					: precondition.type === "content_sha256" || precondition.type === "replaces"
						? { type: "content_sha256", content_sha256: precondition.content_sha256 }
						: precondition.type === "present" && isPresent
							? { type: "content_sha256", content_sha256: existing.content_sha256 }
							: { type: "none" }

			const doWrite = (writePrecondition: TenantMemoryWritePrecondition) =>
				tenant.writeMemoryV2({
					id: request.memoryId,
					workspace_id: store.workspace_id,
					memory_store_id: request.storeId,
					path: request.path,
					content: request.content,
					content_sha256: request.content_sha256,
					content_size_bytes: request.content_size_bytes,
					precondition: writePrecondition,
					max_memories: MAX_MEMORIES_PER_STORE,
					commit_id: commitId,
					session_id: request.sessionId,
				})

			let result = yield* doWrite(sqlPrecondition)
			if (result.status === "precondition_failed" && precondition.type === "present") {
				const raced = yield* tenant.getMemoryByPathV2(request.storeId, request.path)
				if (raced === null || raced.status !== "present") {
					return yield* new MemoryNotFoundError({ memory_id: request.memoryId })
				}
				if (raced.content_sha256 === request.content_sha256) {
					return writeOutcomeOf(raced)
				}
				result = yield* doWrite({ type: "content_sha256", content_sha256: raced.content_sha256 })
			}

			if (result.status === "store_not_found") {
				return yield* new MemoryStoreNotFoundError({ memory_store_id: request.storeId })
			}
			if (result.status === "store_archived") {
				return yield* new MemoryStoreArchivedError({ memory_store_id: request.storeId })
			}
			if (result.status === "path_conflict") {
				return yield* new MemoryPathConflict({
					path: request.path,
					conflicts_with: result.conflicts_with,
				})
			}
			if (result.status === "limit_reached") {
				return yield* new MemoryStoreFullError({
					memory_store_id: request.storeId,
					memory_count: MAX_MEMORIES_PER_STORE,
				})
			}
			if (result.status === "precondition_failed") {
				const raced = yield* tenant.getMemoryByPathV2(request.storeId, request.path)
				if (precondition.type === "exclusive") {
					return yield* new MemoryAlreadyExistsError({ memory_id: request.memoryId })
				}
				if (precondition.type === "absent") {
					if (
						raced !== null &&
						raced.status === "present" &&
						raced.content_sha256 === request.content_sha256
					) {
						return writeOutcomeOf(raced)
					}
					return yield* new MemoryAlreadyExistsError({ memory_id: request.memoryId })
				}
				if (raced === null || raced.status !== "present") {
					return yield* new MemoryNotFoundError({ memory_id: request.memoryId })
				}
				if (precondition.type !== "replaces" && raced.content_sha256 === request.content_sha256) {
					return writeOutcomeOf(raced)
				}
				return yield* new MemoryPreconditionFailedError({
					memory_id: request.memoryId,
					content_sha256:
						precondition.type === "content_sha256" || precondition.type === "replaces"
							? precondition.content_sha256
							: raced.content_sha256,
				})
			}
			return writeOutcomeOf(result.memory)
		})

	const remove = (
		request: MemoryDelete,
	): Effect.Effect<
		{
			readonly memory: TenantMemoryRecord
			readonly content_sha256: string
			readonly commitId: string | null
		},
		| MemoryStoreNotFoundError
		| MemoryStoreArchivedError
		| MemoryNotFoundError
		| MemoryPreconditionFailedError
	> =>
		Effect.gen(function* () {
			const store = yield* resolveStore(request.storeId, request.workspaceId)
			if (store === null || store.status === "deleted") {
				return yield* new MemoryStoreNotFoundError({ memory_store_id: request.storeId })
			}
			if (store.status !== "active") {
				return yield* new MemoryStoreArchivedError({ memory_store_id: request.storeId })
			}
			const tenant = tenants.forTenant(store.workspace_id)
			const existing =
				request.path !== undefined
					? yield* tenant.getMemoryByPathV2(request.storeId, request.path)
					: yield* tenant.getMemoryV2(request.storeId, request.memoryId)
			if (existing === null || existing.status !== "present") {
				return yield* new MemoryNotFoundError({ memory_id: request.memoryId })
			}
			if (
				request.expected_content_sha256 !== null &&
				existing.content_sha256 !== request.expected_content_sha256
			) {
				return yield* new MemoryPreconditionFailedError({
					memory_id: request.memoryId,
					content_sha256: request.expected_content_sha256,
				})
			}
			const versioned = versionedStoreFor(store)
			let commitId: string | null = null
			if (versioned !== null) {
				const commit = yield* versioned.deleteMemory({
					path: existing.path,
					author: request.author,
				})
				commitId = commit.commitId
			}
			const deleted = yield* tenant.deleteMemoryV2({
				memory_store_id: request.storeId,
				id: existing.id,
				...(request.expected_content_sha256 === null
					? {}
					: { expected_content_sha256: request.expected_content_sha256 }),
			})
			if (deleted.status === "store_not_found") {
				return yield* new MemoryStoreNotFoundError({ memory_store_id: request.storeId })
			}
			if (deleted.status === "store_archived") {
				return yield* new MemoryStoreArchivedError({ memory_store_id: request.storeId })
			}
			if (deleted.status === "not_found") {
				return yield* new MemoryNotFoundError({ memory_id: request.memoryId })
			}
			if (deleted.status === "precondition_failed") {
				return yield* new MemoryPreconditionFailedError({
					memory_id: request.memoryId,
					content_sha256: request.expected_content_sha256 ?? "",
				})
			}
			return {
				memory: deleted.memory,
				content_sha256: existing.content_sha256,
				commitId,
			}
		})

	/** The versions saved for the memory at `path`, newest first. */
	const listMemoryVersions = (
		storeId: MemoryStoreId,
		path: string,
		options: {
			readonly limit: number
			readonly before?: string
			readonly workspaceId?: WorkspaceId
		},
	): Effect.Effect<MemoryVersionPage, MemoryStoreNotFoundError> =>
		Effect.gen(function* () {
			const store = yield* resolveStore(storeId, options.workspaceId)
			if (store === null || store.status === "deleted") {
				return yield* new MemoryStoreNotFoundError({ memory_store_id: storeId })
			}
			const versioned = versionedStoreFor(store)
			if (versioned === null) {
				return { versions: [], next: null }
			}
			return yield* versioned.listVersionsOf(path, options.limit, options.before)
		})

	/** One saved version of the memory at `path` with its content; null when there is no such version. */
	const readMemoryVersion = (
		storeId: MemoryStoreId,
		path: string,
		commitId: string,
		options?: { readonly workspaceId?: WorkspaceId },
	): Effect.Effect<
		{ readonly summary: MemoryVersionSummary; readonly content: string | null } | null,
		MemoryStoreNotFoundError
	> =>
		Effect.gen(function* () {
			const store = yield* resolveStore(storeId, options?.workspaceId)
			if (store === null || store.status === "deleted") {
				return yield* new MemoryStoreNotFoundError({ memory_store_id: storeId })
			}
			const versioned = versionedStoreFor(store)
			return versioned === null ? null : yield* versioned.readVersionOf(commitId, path)
		})

	const redactMemoryVersion = (
		storeId: MemoryStoreId,
		input: {
			readonly commitId: string
			readonly reason: string
			readonly author: string
			readonly workspaceId?: WorkspaceId
		},
	): Effect.Effect<void, MemoryStoreNotFoundError | MemoryVersionNotFound> =>
		Effect.gen(function* () {
			const store = yield* resolveStore(storeId, input.workspaceId)
			if (store === null || store.status === "deleted") {
				return yield* new MemoryStoreNotFoundError({ memory_store_id: storeId })
			}
			const versioned = versionedStoreFor(store)
			if (versioned === null) {
				return yield* new MemoryVersionNotFound({
					commitId: input.commitId,
					message: `Version history is unavailable for memory store ${storeId}`,
				})
			}
			yield* versioned.redactVersion({
				commitId: input.commitId,
				reason: input.reason,
				author: input.author,
			})
		})

	return {
		currentIndex,
		write,
		read,
		remove,
		listMemoryVersions,
		readMemoryVersion,
		redactMemoryVersion,
	}
})
