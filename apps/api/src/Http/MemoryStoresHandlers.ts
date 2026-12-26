import { ARCHIVED, DELETED, LISTED } from "@checkfu/domain/Listing"
import {
	EMPTY_RESOURCE_METADATA,
	StoredResourceMetadata,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import { memoryStoreProjectDefinition } from "@checkfu/sdk/ResourceConfiguration"
import {
	MAX_MEMORIES_PER_STORE,
	MAX_MEMORY_CONTENT_BYTES,
	MemoryId,
	MemoryPath,
	MemoryStoreId,
} from "@checkfu/sdk/Schemas"
import type { WorkspaceId, WritePrecondition } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Base64Url from "effect/encoding/Base64Url"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { memoryStoreListingRow } from "../Memory/MemoryStoreRecords.ts"
import { MemoryAccess, eraseMemoryVersions } from "../MemoryAccess.ts"
import type { MemoryVersionSummary } from "../Memory/VersionedMemoryStore.ts"
import { measureContent, memoryIdOf } from "../MemoryIdentity.ts"
import { RepoClient } from "../Repo/RepoClient.ts"
import { ResourceEvents } from "../ResourceEvents.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantMemoryStoreRecord } from "../Tenant/TenantStore.ts"
import { CheckfuApi } from "./Api.ts"
import {
	canonicalJsonDigest,
	handled,
	recordedAt,
	reject,
	reusedKey,
	rejectArchived,
	rejectStaleConfiguration,
	requireEmptyBody,
	rejectWorkspaceErasing,
} from "./HttpHelpers.ts"
import { checkAutomationArchiveConflict, refuseWhileClaimed } from "./ArchiveInventory.ts"
import { listPage } from "./Listing.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const memoryPageCursor = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ scope: Schema.String, after: MemoryPath })),
)
const utf8 = new TextEncoder()

/** What a memory's live content becomes when its latest version is redacted. */
const redactedContent = (reason: string) => `[redacted: ${reason}]`

const versionResource = (
	storeId: MemoryStoreId,
	memoryId: MemoryId,
	path: string,
	version: MemoryVersionSummary,
) => ({
	id: version.commitId,
	type: "memory_version" as const,
	memory_id: memoryId,
	memory_store_id: storeId,
	path,
	author: version.author,
	created_at: recordedAt(version.createdAt),
	redacted: version.redacted,
	redaction_reason: version.redactionReason,
})

/** What writing and deleting a memory both refuse. */
const memoryRefusals = (storeId: MemoryStoreId, memoryId: MemoryId) => ({
	MemoryStoreNotFound: () =>
		reject(404, `Memory store ${storeId} not found.`, { resource_id: storeId }),
	MemoryStoreArchived: () => rejectArchived("Memory store is archived and read-only.", storeId),
	MemoryNotFound: () => reject(404, `Memory ${memoryId} not found in store ${storeId}.`),
	MemoryPreconditionFailed: () =>
		reject(
			409,
			`Memory ${memoryId} changed since it was read. Read it again before you repeat the request; a content_sha256 you send must be its current one.`,
		),
})

const storeResource = (record: TenantMemoryStoreRecord) => ({
	id: MemoryStoreId.make(record.id),
	type: "memory_store" as const,
	name: record.name,
	description: record.description,
	memory_count: record.memory_count,
	created_at: recordedAt(record.created_at),
	updated_at: recordedAt(record.updated_at),
	archived_at: record.archived_at === null ? null : recordedAt(record.archived_at),
	...resourceMetadataFields(StoredResourceMetadata.make(record.metadata_json)),
})

export const MemoryStoresLive = HttpApiBuilder.group(CheckfuApi, "memory_stores", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const access = yield* MemoryAccess
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const publishEvent = yield* ResourceEvents

		const repos = yield* RepoClient
		const requireStore = (id: MemoryStoreId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const committed = yield* tenants.forTenant(workspaceId).getMemoryStoreV2(id)
				if (
					committed === null ||
					committed.status === "deleted" ||
					committed.workspace_id !== workspaceId
				) {
					return yield* reject(404, `Memory store ${id} not found.`, { resource_id: id })
				}
				return committed
			})

		const expectedConfiguration = Effect.fnUntraced(function* (
			id: MemoryStoreId,
			sha256: string | undefined,
			workspaceId: WorkspaceId,
		) {
			const committed = yield* requireStore(id, workspaceId)
			const metadata = StoredResourceMetadata.make(committed.metadata_json)
			if (sha256 !== undefined) {
				const config = memoryStoreProjectDefinition({
					name: committed.name,
					description: committed.description,
					...resourceMetadataFields(metadata),
				})
				const hash = yield* canonicalJsonDigest(digest, config)
				if (hash !== sha256) {
					return yield* rejectStaleConfiguration("Memory store", id, "sent")
				}
			}
			return { configuration_version: committed.configuration_version, metadata }
		})

		const write = (
			workspaceId: WorkspaceId,
			storeId: MemoryStoreId,
			memoryId: MemoryId,
			path: string,
			content: string,
			precondition: WritePrecondition,
		) =>
			Effect.gen(function* () {
				const measured = yield* measureContent(digest, content)
				if (measured.content_size_bytes > MAX_MEMORY_CONTENT_BYTES) {
					return yield* reject(
						400,
						`A memory holds at most ${MAX_MEMORY_CONTENT_BYTES} bytes; this one is ${measured.content_size_bytes}.`,
					)
				}
				return yield* access
					.write({
						storeId,
						memoryId,
						path,
						content,
						...measured,
						precondition,
						sessionId: null,
						workspaceId,
					})
					.pipe(
						Effect.catchTags({
							...memoryRefusals(storeId, memoryId),
							MemoryStoreFull: () =>
								reject(
									409,
									`Memory store ${storeId} holds ${MAX_MEMORIES_PER_STORE} memories, the most it can. Delete one first.`,
								),
							MemoryAlreadyExists: () =>
								reject(
									409,
									`A memory already exists at ${path}. Update that one, or choose another path.`,
								),
							MemoryPathReserved: () =>
								reject(
									409,
									"No memory can be at /.checkfu or under it: the store keeps that folder.",
								),
							MemoryPathConflict: ({ conflicts_with }) =>
								reject(
									409,
									`Memory path ${path} conflicts with ${conflicts_with}: a path cannot be both a memory and a directory of memories.`,
								),
						}),
					)
			})

		const existingMemory = (storeId: MemoryStoreId, memoryId: MemoryId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				yield* requireStore(storeId, workspaceId)
				const found = yield* access.read(storeId, memoryId, workspaceId)
				return found ?? (yield* reject(404, `Memory ${memoryId} not found in store ${storeId}.`))
			})

		const readVersion = (
			storeId: MemoryStoreId,
			path: string,
			versionId: string,
			options: { readonly workspaceId: WorkspaceId; readonly since?: number },
		) =>
			Effect.gen(function* () {
				const found = yield* access
					.readMemoryVersion(storeId, path, versionId, options)
					.pipe(
						Effect.catchTag("MemoryStoreNotFound", () =>
							reject(404, `Memory store ${storeId} not found.`, { resource_id: storeId }),
						),
					)
				return found ?? (yield* reject(404, `Memory version ${versionId} not found.`))
			})

		return handlers
			.handle("create", ({ payload, request }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const { name, description, metadata } = memoryStoreProjectDefinition(payload).body
					const metadataJson =
						metadata === undefined ? EMPTY_RESOURCE_METADATA : encodeResourceMetadata(metadata)
					const identity = yield* createIdentity(digest, random, {
						resource: "memory_store",
						key: request.headers["idempotency-key"],
						scope: workspaceCreationScope(workspaceId),
						body: { name, description, ...(metadata === undefined ? {} : { metadata }) },
					})
					const id = MemoryStoreId.make(identity.id)
					const tenant = tenants.forTenant(workspaceId)
					const created = yield* tenant.createMemoryStoreV2({
						id,
						workspace_id: workspaceId,
						name,
						description,
						metadata_json: metadataJson,
						...(identity.options === undefined
							? {}
							: {
									idempotency_key_hash: identity.id,
									idempotency_fingerprint: identity.options.commandId,
								}),
					})
					if (created.status === "conflict" || created.status === "already_exists") {
						return yield* reusedKey
					}
					if (created.status === "erasing") {
						return yield* rejectWorkspaceErasing(workspaceId)
					}
					yield* tenants.directory.registerMemoryStoreDirectory(created.store.id, workspaceId)
					if (created.status === "reused") {
						return {
							id: MemoryStoreId.make(created.store.id),
							type: "memory_store" as const,
							name,
							description,
							memory_count: 0,
							created_at: recordedAt(created.store.created_at),
							updated_at: recordedAt(created.store.created_at),
							archived_at: null,
							...resourceMetadataFields(StoredResourceMetadata.make(metadataJson)),
						}
					}
					yield* tenant.recordListingRows([memoryStoreListingRow(created.store, LISTED)], [])
					yield* publishEvent({
						event_id: `evt_memory_store_${created.store.id}_created`,
						event_type: "memory_store.created",
						resource_type: "memory_store",
						resource_id: created.store.id,
						workspace_id: workspaceId,
						occurred_at: created.store.created_at,
					})
					return storeResource(created.store)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const page = yield* tenants.forTenant(workspaceId).listMemoryStoresV2({
						workspace_id: workspaceId,
						order: query.order ?? "desc",
						...(query.include_archived === undefined
							? {}
							: { include_archived: query.include_archived }),
						...(query.limit === undefined ? {} : { limit: query.limit }),
						...(query.page === undefined ? {} : { cursor: query.page }),
					})
					return listPage(page.data.map(storeResource), page.next_cursor)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					Effect.map(requireStore(params.memory_store_id, workspaceId), storeResource),
				).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.memory_store_id
					yield* requireStore(id, workspaceId)
					const { precondition, metadata, ...changes } = payload
					const expected =
						precondition === undefined && metadata === undefined
							? undefined
							: yield* expectedConfiguration(id, precondition?.configuration_sha256, workspaceId)
					const encoded =
						metadata === undefined || expected === undefined
							? undefined
							: yield* applyMetadataPatch(expected.metadata, metadata)
					const tenant = tenants.forTenant(workspaceId)
					const updated = yield* tenant.updateMemoryStoreV2({
						id,
						...(expected === undefined
							? {}
							: { expected_configuration_version: expected.configuration_version }),
						...(changes.name === undefined ? {} : { name: changes.name }),
						...(changes.description === undefined ? {} : { description: changes.description }),
						...(encoded === undefined ? {} : { metadata_json: encoded }),
					})
					if (updated.status === "not_found") {
						return yield* reject(404, `Memory store ${id} not found.`, { resource_id: id })
					}
					if (updated.status === "archived") {
						return yield* rejectArchived("Memory store is archived and read-only.", id)
					}
					if (updated.status === "configuration_conflict") {
						return yield* rejectStaleConfiguration("Memory store", id, "raced")
					}
					yield* tenant.recordListingRows([memoryStoreListingRow(updated.store, LISTED)], [])
					return storeResource(updated.store)
				}).pipe(handled),
			)
			.handle("archive", ({ params, query, request }) =>
				Effect.gen(function* () {
					yield* requireEmptyBody(
						request,
						"Memory Store archive takes no body. Pass configuration_sha256 in the query string.",
					)
					const workspaceId = yield* CurrentWorkspace
					const id = params.memory_store_id
					const head = yield* requireStore(id, workspaceId)
					const expected =
						query.configuration_sha256 === undefined
							? undefined
							: yield* expectedConfiguration(id, query.configuration_sha256, workspaceId)
					const tenant = tenants.forTenant(workspaceId)
					if (head.status !== "archived") {
						yield* checkAutomationArchiveConflict(
							tenants,
							{ field: "memory_store_id", id, deleting: false },
							workspaceId,
						)
					}
					const archived = yield* refuseWhileClaimed(
						workspaceId,
						tenant.archiveMemoryStoreV2({
							id,
							...(expected === undefined
								? {}
								: { expected_configuration_version: expected.configuration_version }),
						}),
					)
					if (archived.status === "not_found") {
						return yield* reject(404, `Memory store ${id} not found.`, { resource_id: id })
					}
					if (archived.status === "configuration_conflict") {
						return yield* rejectStaleConfiguration("Memory store", id, "raced")
					}
					if (archived.status !== "ok") {
						return storeResource(yield* requireStore(id, workspaceId))
					}
					yield* tenant.recordListingRows([memoryStoreListingRow(archived.store, ARCHIVED)], [])
					yield* publishEvent({
						event_id: `evt_memory_store_${archived.store.id}_archived`,
						event_type: "memory_store.archived",
						resource_type: "memory_store",
						resource_id: archived.store.id,
						workspace_id: workspaceId,
						occurred_at: archived.store.archived_at ?? archived.store.updated_at,
					})
					return storeResource(archived.store)
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.memory_store_id
					const store = yield* requireStore(id, workspaceId)
					const tenant = tenants.forTenant(workspaceId)
					const eraseVersions = eraseMemoryVersions(store).pipe(
						Effect.provideService(RepoClient, repos),
					)
					yield* checkAutomationArchiveConflict(
						tenants,
						{ field: "memory_store_id", id, deleting: true },
						workspaceId,
					)
					// Archived first, so that no Automation saved meanwhile can mount it.
					const held = yield* refuseWhileClaimed(
						workspaceId,
						tenant.archiveMemoryStoreV2({ id, for_deletion: true }),
					)
					if (held.status === "ok") {
						yield* tenant.recordListingRows([memoryStoreListingRow(held.store, ARCHIVED)], [])
					}
					// The versions go before the store: a failure here leaves one that a repeated request finds.
					yield* eraseVersions
					const deleted = yield* refuseWhileClaimed(workspaceId, tenant.deleteMemoryStoreV2(id))
					if (deleted !== null) {
						yield* tenant.recordListingRows([memoryStoreListingRow(deleted, DELETED)], [])
						// A write that began before the store was marked may have saved one more.
						yield* eraseVersions
						yield* publishEvent({
							event_id: `evt_memory_store_${deleted.id}_deleted`,
							event_type: "memory_store.deleted",
							resource_type: "memory_store",
							resource_id: deleted.id,
							workspace_id: workspaceId,
							occurred_at: deleted.updated_at,
						})
					}
					return { id, type: "memory_store_deleted" as const }
				}).pipe(handled),
			)
			.handle("createMemory", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const storeId = params.memory_store_id
					yield* requireStore(storeId, workspaceId)
					const memoryId = MemoryId.make(yield* memoryIdOf(digest, storeId, payload.path))
					return yield* write(workspaceId, storeId, memoryId, payload.path, payload.content, {
						type: "absent",
					})
				}).pipe(handled),
			)
			.handle("listMemories", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const storeId = params.memory_store_id
					yield* requireStore(storeId, workspaceId)
					const prefix = query.path_prefix ?? "/"
					const depth = query.depth ?? "0"
					const limit = query.limit ?? 50
					const scope = yield* digest.digestHex(
						Digest.sha256,
						utf8.encode(JSON.stringify([storeId, prefix, depth])),
					)
					let after = ""
					if (query.page !== undefined) {
						const decoded = Base64Url.decodeString(query.page)
						const cursor = Result.isSuccess(decoded)
							? Option.getOrUndefined(memoryPageCursor(decoded.success))
							: undefined
						if (cursor === undefined || cursor.scope !== scope) {
							return yield* reject(
								400,
								"Use a page token returned for the same memory store and path filters.",
							)
						}
						after = cursor.after
					}
					const { data: page, has_more: more } = yield* tenants
						.forTenant(workspaceId)
						.pageMemoryIndex({
							memory_store_id: storeId,
							path_prefix: prefix,
							direct_children_only: depth === "1",
							after_path: after,
							limit,
						})
					const last = page.at(-1)
					return listPage(
						page.map((entry) => ({
							id: MemoryId.make(entry.id),
							path: entry.path,
							content_sha256: entry.content_sha256,
							content_size_bytes: entry.content_size_bytes,
							created_at: DateTime.makeUnsafe(entry.created_at),
							updated_at: DateTime.makeUnsafe(entry.updated_at),
							type: "memory" as const,
							memory_store_id: storeId,
						})),
						more && last !== undefined
							? Base64Url.encode(JSON.stringify({ scope, after: last.path }))
							: null,
					)
				}).pipe(handled),
			)
			.handle("getMemory", ({ params }) =>
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					existingMemory(params.memory_store_id, params.memory_id, workspaceId),
				).pipe(handled),
			)
			.handle("listMemoryVersions", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const storeId = params.memory_store_id
					yield* requireStore(storeId, workspaceId)
					const memory = yield* existingMemory(storeId, params.memory_id, workspaceId)
					const page = yield* access
						.listMemoryVersions(storeId, memory.path, {
							since: memory.created_at.epochMilliseconds,
							limit: query.limit ?? 50,
							...(query.page === undefined ? {} : { before: query.page }),
							workspaceId,
						})
						.pipe(
							Effect.catchTag("MemoryStoreNotFound", () =>
								reject(404, `Memory store ${storeId} not found.`, { resource_id: storeId }),
							),
						)
					return listPage(
						page.versions.map((version) =>
							versionResource(storeId, params.memory_id, memory.path, version),
						),
						page.next,
					)
				}).pipe(handled),
			)
			.handle("getMemoryVersion", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const storeId = params.memory_store_id
					yield* requireStore(storeId, workspaceId)
					const memory = yield* existingMemory(storeId, params.memory_id, workspaceId)
					const found = yield* readVersion(storeId, memory.path, params.version_id, {
						workspaceId,
						since: memory.created_at.epochMilliseconds,
					})
					return {
						...versionResource(storeId, params.memory_id, memory.path, found.summary),
						content: found.content,
					}
				}).pipe(handled),
			)
			.handle("redactMemory", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const storeId = params.memory_store_id
					const store = yield* requireStore(storeId, workspaceId)
					if (store.status !== "active") {
						return yield* rejectArchived("Memory store is archived and read-only.", storeId)
					}
					const memory = yield* existingMemory(storeId, params.memory_id, workspaceId)
					const current = yield* access.currentVersionId(storeId, params.memory_id, workspaceId)
					const target = payload.version_id ?? current
					if (target === null) {
						return yield* reject(404, "The memory has no saved version to redact.")
					}
					yield* readVersion(storeId, memory.path, target, { workspaceId })
					yield* access
						.redactMemoryVersion(storeId, {
							commitId: target,
							reason: payload.reason,
							author: "api",
							workspaceId,
						})
						.pipe(
							Effect.catchTags({
								MemoryStoreNotFound: () =>
									reject(404, `Memory store ${storeId} not found.`, { resource_id: storeId }),
								MemoryVersionNotFound: () => reject(404, `Memory version ${target} not found.`),
								MemoryStoreBusy: () =>
									reject(
										409,
										"The memory store changed too often to redact this version. Try again.",
									),
							}),
						)
					if (current === target) {
						yield* write(
							workspaceId,
							storeId,
							params.memory_id,
							memory.path,
							redactedContent(payload.reason),
							{ type: "content_sha256", content_sha256: memory.content_sha256 },
						)
					}
					const found = yield* readVersion(storeId, memory.path, target, { workspaceId })
					return {
						...versionResource(storeId, params.memory_id, memory.path, found.summary),
						content: found.content,
					}
				}).pipe(handled),
			)
			.handle("updateMemory", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const current = yield* existingMemory(
						params.memory_store_id,
						params.memory_id,
						workspaceId,
					)
					return yield* write(
						workspaceId,
						params.memory_store_id,
						params.memory_id,
						current.path,
						payload.content,
						payload.precondition ?? { type: "present" },
					)
				}).pipe(handled),
			)
			.handle("deleteMemory", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* requireStore(params.memory_store_id, workspaceId)
					yield* access
						.remove({
							storeId: params.memory_store_id,
							memoryId: params.memory_id,
							expected_content_sha256: query.expected_content_sha256 ?? null,
							author: "api",
							workspaceId,
						})
						.pipe(Effect.catchTags(memoryRefusals(params.memory_store_id, params.memory_id)))
					return { id: params.memory_id, type: "memory_deleted" as const }
				}).pipe(handled),
			)
	}),
)
