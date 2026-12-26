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
import type {
	MemoryStoreBusy,
	MemoryVersionPage,
	MemoryVersionSummary,
} from "./Memory/VersionedMemoryStore.ts"
import { RepoClient } from "./Repo/RepoClient.ts"
import { TenantClient } from "./Tenant/TenantClient.ts"
import type { TenantStub } from "./Tenant/TenantClient.ts"
import type {
	TenantMemoryIndexPage,
	TenantMemoryRecord,
	TenantMemoryStoreRecord,
	TenantMemoryWritePrecondition,
} from "./Tenant/TenantStore.ts"

export class MemoryPathConflict extends Schema.TaggedError<
	MemoryPathConflict,
	{ readonly brand: unique symbol }
>()("MemoryPathConflict", { path: Schema.String, conflicts_with: Schema.String }) {}

class MemoryPathReservedError extends Schema.TaggedError<
	MemoryPathReservedError,
	{ readonly brand: unique symbol }
>()("MemoryPathReserved", { path: Schema.String }) {}

const STORE_FOLDER = "/.checkfu"

/** Whether the path is in the folder that the store keeps for itself. */
export const isReservedMemoryPath = (path: string): boolean =>
	path === STORE_FOLDER || path.startsWith(`${STORE_FOLDER}/`)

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

const holdsOrIsHeldBy = (a: string, b: string): boolean =>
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
	/** The content is a redaction marker, which an archived store takes too. */
	readonly redaction?: true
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

const toMemoryIndexEntry = (record: TenantMemoryIndexPage["data"][number]): MemoryIndexEntry => ({
	id: MemoryId.make(record.id),
	path: record.path,
	content_sha256: record.content_sha256,
	content_size_bytes: record.content_size_bytes,
	created_at: DateTime.makeUnsafe(record.created_at),
	updated_at: DateTime.makeUnsafe(record.updated_at),
})

// A store holds at most one page of memories.
const readIndex = (tenant: TenantStub, storeId: MemoryStoreId) =>
	Effect.map(
		tenant.pageMemoryIndex({
			memory_store_id: storeId,
			path_prefix: "",
			direct_children_only: false,
			after_path: "",
			limit: MAX_MEMORIES_PER_STORE,
		}),
		(page) => page.data,
	)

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

/** Erases every saved version of a store's memories. The store's repository holds nothing else. */
export const eraseMemoryVersions = Effect.fnUntraced(function* (store: TenantMemoryStoreRecord) {
	if (store.lineage_id === "") {
		return
	}
	const versions = (yield* RepoClient).forLineage(store.lineage_id)
	const refs = yield* versions.listRefs()
	yield* versions.deleteRefsAndGc(refs.map((ref) => ref.refName))
})

export const sessionAuthor = (sessionId: string) => `session:${sessionId}`
export const automationRunAuthor = (runId: string) => `automation_run:${runId}`

export const MemoryAccess = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const versionedStoreFor = yield* MemoryVersions
	const repos = yield* RepoClient
	// A version is saved before its memory. When the store was deleted in between, the deletion may
	// not have seen that version, so the write that finds the store gone erases it.
	const eraseLateVersion = (store: TenantMemoryStoreRecord) =>
		eraseMemoryVersions(store).pipe(Effect.provideService(RepoClient, repos))

	const resolveStore = (storeId: MemoryStoreId, workspaceId?: WorkspaceId) =>
		workspaceId !== undefined
			? tenants.forTenant(workspaceId).getMemoryStoreV2(storeId)
			: tenants.getMemoryStoreById(storeId)

	const currentIndex = (storeId: MemoryStoreId): Effect.Effect<ReadonlyArray<MemoryIndexEntry>> =>
		Effect.gen(function* () {
			const store = yield* resolveStore(storeId)
			if (store === null || store.status === "deleted") {
				return []
			}
			const records = yield* readIndex(tenants.forTenant(store.workspace_id), storeId)
			return records.map(toMemoryIndexEntry)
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

	/** The version whose content the memory has now; null when none was saved for it. */
	const currentVersionId = (
		storeId: MemoryStoreId,
		memoryId: MemoryId,
		workspaceId: WorkspaceId,
	): Effect.Effect<string | null> =>
		Effect.map(tenants.forTenant(workspaceId).getMemoryV2(storeId, memoryId), (record) =>
			record?.status === "present" ? record.commit_id : null,
		)

	const write = (
		request: MemoryWrite,
	): Effect.Effect<
		MemorySnapshot,
		| MemoryStoreNotFoundError
		| MemoryStoreArchivedError
		| MemoryStoreFullError
		| MemoryAlreadyExistsError
		| MemoryNotFoundError
		| MemoryPreconditionFailedError
		| MemoryPathConflict
		| MemoryPathReservedError
	> =>
		Effect.gen(function* () {
			const store = yield* resolveStore(request.storeId, request.workspaceId)
			if (store === null || store.status === "deleted") {
				return yield* new MemoryStoreNotFoundError({ memory_store_id: request.storeId })
			}
			if (store.status !== "active" && request.redaction !== true) {
				return yield* new MemoryStoreArchivedError({ memory_store_id: request.storeId })
			}
			if (isReservedMemoryPath(request.path)) {
				return yield* new MemoryPathReservedError({ path: request.path })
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
					return toMemorySnapshot(existing)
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
					return toMemorySnapshot(existing)
				}
				if (existing.content_sha256 !== precondition.content_sha256) {
					return yield* new MemoryPreconditionFailedError({
						memory_id: request.memoryId,
						content_sha256: precondition.content_sha256,
					})
				}
			}
			if (isPresent && existing.content_sha256 === request.content_sha256) {
				return toMemorySnapshot(existing)
			}
			if (!isPresent) {
				if (store.memory_count >= MAX_MEMORIES_PER_STORE) {
					return yield* new MemoryStoreFullError({
						memory_store_id: request.storeId,
						memory_count: store.memory_count,
					})
				}
				const live = yield* readIndex(tenant, request.storeId)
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
					...(request.redaction === undefined ? {} : { redaction: request.redaction }),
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
					return toMemorySnapshot(raced)
				}
				result = yield* doWrite({ type: "content_sha256", content_sha256: raced.content_sha256 })
			}

			if (result.status === "store_not_found") {
				yield* eraseLateVersion(store)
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
						return toMemorySnapshot(raced)
					}
					return yield* new MemoryAlreadyExistsError({ memory_id: request.memoryId })
				}
				if (raced === null || raced.status !== "present") {
					return yield* new MemoryNotFoundError({ memory_id: request.memoryId })
				}
				if (precondition.type !== "replaces" && raced.content_sha256 === request.content_sha256) {
					return toMemorySnapshot(raced)
				}
				return yield* new MemoryPreconditionFailedError({
					memory_id: request.memoryId,
					content_sha256:
						precondition.type === "content_sha256" || precondition.type === "replaces"
							? precondition.content_sha256
							: raced.content_sha256,
				})
			}
			return toMemorySnapshot(result.memory)
		})

	const remove = (
		request: MemoryDelete,
	): Effect.Effect<
		{ readonly content_sha256: string },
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
			if (versioned !== null && !isReservedMemoryPath(existing.path)) {
				yield* versioned.deleteMemory({ path: existing.path, author: request.author })
			}
			const deleted = yield* tenant.deleteMemoryV2({
				memory_store_id: request.storeId,
				id: existing.id,
				...(request.expected_content_sha256 === null
					? {}
					: { expected_content_sha256: request.expected_content_sha256 }),
			})
			if (deleted.status === "store_not_found") {
				yield* eraseLateVersion(store)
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
			return { content_sha256: existing.content_sha256 }
		})

	/** The versions of the memory at `path` that was created at `since`, newest first. */
	const listMemoryVersions = (
		storeId: MemoryStoreId,
		path: string,
		options: {
			readonly since: number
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
			return yield* versioned.listVersionsOf(path, options.since, options.limit, options.before)
		})

	/**
	 * One version saved at `path` with its content; null when there is no such version. With `since`,
	 * only a version of the memory created then.
	 */
	const readMemoryVersion = (
		storeId: MemoryStoreId,
		path: string,
		commitId: string,
		options?: { readonly workspaceId?: WorkspaceId; readonly since?: number },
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
			return versioned === null
				? null
				: yield* versioned.readVersionOf(commitId, path, options?.since)
		})

	const redactMemoryVersion = (
		storeId: MemoryStoreId,
		input: {
			readonly commitId: string
			readonly reason: string
			readonly author: string
			readonly workspaceId?: WorkspaceId
		},
	): Effect.Effect<void, MemoryStoreNotFoundError | MemoryVersionNotFound | MemoryStoreBusy> =>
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
			const kept = yield* resolveStore(storeId, input.workspaceId)
			if (kept === null || kept.status === "deleted") {
				yield* eraseLateVersion(store)
				return yield* new MemoryStoreNotFoundError({ memory_store_id: storeId })
			}
		})

	return {
		currentIndex,
		currentVersionId,
		write,
		read,
		remove,
		listMemoryVersions,
		readMemoryVersion,
		redactMemoryVersion,
	}
})
