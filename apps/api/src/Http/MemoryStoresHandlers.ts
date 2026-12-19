import { ARCHIVED, DELETED, LISTED, listingSearchKey } from "@checkfu/domain/Listing"
import {
	EMPTY_RESOURCE_METADATA,
	StoredResourceMetadata,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import { memoryStoreProjectDefinition } from "@checkfu/sdk/ResourceConfiguration"
import { MAX_MEMORY_CONTENT_BYTES, MemoryId, MemoryPath, MemoryStoreId } from "@checkfu/sdk/Schemas"
import type { WorkspaceId, WritePrecondition } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Base64Url from "effect/encoding/Base64Url"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { MemoryAccess } from "../MemoryAccess.ts"
import { measureContent, memoryIdOf } from "../MemoryIdentity.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantListingUpsertRow, TenantMemoryStoreRecord } from "../Tenant/TenantStore.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"
import { CheckfuApi } from "./Api.ts"
import {
	canonicalJsonDigest,
	handled,
	recordedAt,
	reject,
	reusedKey,
	rejectArchived,
} from "./HttpHelpers.ts"
import { listPage } from "./Listing.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

export const MemoryReadWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/MemoryReadWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

const isDirectChild = (path: string, prefix: string): boolean =>
	!path.slice(prefix.length).includes("/")

const memoryPageCursor = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ scope: Schema.String, after: MemoryPath })),
)
const utf8 = new TextEncoder()

const storeResource = (record: TenantMemoryStoreRecord) => ({
	id: MemoryStoreId.make(record.id),
	type: "memory_store" as const,
	name: record.name,
	description: record.description,
	created_at: recordedAt(record.created_at),
	updated_at: recordedAt(record.updated_at),
	archived_at: record.archived_at === null ? null : recordedAt(record.archived_at),
	...resourceMetadataFields(StoredResourceMetadata.make(record.metadata_json)),
})

const memoryStoreListingRow = (
	record: TenantMemoryStoreRecord,
	status: typeof LISTED | typeof ARCHIVED | typeof DELETED,
): TenantListingUpsertRow => ({
	kind: "memory_store",
	id: record.id,
	workspace_id: record.workspace_id,
	created_at: record.created_at,
	agent_id: null,
	status,
	resource_created_at: record.created_at,
	resource_name_search: listingSearchKey(record.name),
	resource_name_version: record.configuration_version + 1,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: null,
	file_session_id: null,
	deployment_id: null,
	run_trigger: null,
	run_has_error: null,
	run_status: null,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
})

export const MemoryStoresLive = HttpApiBuilder.group(CheckfuApi, "memory_stores", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const access = yield* MemoryAccess
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
		const automationExecutor = Option.getOrUndefined(
			yield* Effect.serviceOption(AutomationRunExecutor),
		)

		const publishMemoryStoreEvent = (input: {
			readonly event_id: string
			readonly event_type: WebhookPublicationEventType
			readonly resource_id: string
			readonly workspace_id: WorkspaceId
			readonly occurred_at: number
		}) =>
			Effect.gen(function* () {
				if (webhookEvents !== undefined) {
					yield* webhookEvents
						.publish({
							event_id: input.event_id,
							event_type: input.event_type,
							resource_type: "memory_store",
							resource_id: input.resource_id,
							workspace_id: input.workspace_id,
							occurred_at: input.occurred_at,
						})
						.pipe(Effect.ignore)
				}
				if (automationExecutor !== undefined) {
					yield* automationExecutor.dispatchPlatformEvent({
						workspaceId: input.workspace_id,
						eventId: input.event_id,
						eventType: input.event_type,
						resourceId: input.resource_id,
						resourceType: "memory_store",
						occurredAt: input.occurred_at,
					})
				}
			})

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
					return yield* reject(409, "The memory configuration changed.")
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
				const outcome = yield* access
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
							MemoryStoreNotFound: () =>
								reject(404, `Memory store ${storeId} not found.`, { resource_id: storeId }),
							MemoryStoreArchived: () =>
								rejectArchived("Memory store is archived and read-only.", storeId),
							MemoryStoreFull: () =>
								reject(409, "The memory store holds as many memories as it can."),
							MemoryAlreadyExists: () => reject(409, "A memory already exists at this path."),
							MemoryNotFound: () => reject(404, "Memory does not exist."),
							MemoryPreconditionFailed: () => reject(409, "The memory changed since it was read."),
							MemoryPathConflict: ({ conflicts_with }) =>
								reject(
									409,
									`Memory path ${path} conflicts with ${conflicts_with}: a path cannot be both a memory and a directory of memories.`,
								),
							MemoryViewLagging: () => reject(503, "Timed out waiting for view consistency."),
						}),
					)
				return outcome.memory
			})

		const existingMemory = (storeId: MemoryStoreId, memoryId: MemoryId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				yield* requireStore(storeId, workspaceId)
				const found = yield* access
					.read(storeId, memoryId, workspaceId)
					.pipe(
						Effect.catchTag("MemoryViewLagging", () =>
							reject(503, "Timed out waiting for view consistency."),
						),
					)
				return found ?? (yield* reject(404, `Memory ${memoryId} not found in store ${storeId}.`))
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
					yield* tenants.directory.registerMemoryStoreDirectory(created.store.id, workspaceId)
					if (created.status === "reused") {
						return {
							id: MemoryStoreId.make(created.store.id),
							type: "memory_store" as const,
							name,
							description,
							created_at: recordedAt(created.store.created_at),
							updated_at: recordedAt(created.store.created_at),
							archived_at: null,
							...resourceMetadataFields(StoredResourceMetadata.make(metadataJson)),
						}
					}
					yield* tenant.recordListingRows([memoryStoreListingRow(created.store, LISTED)], [])
					yield* publishMemoryStoreEvent({
						event_id: `evt_memory_store_${created.store.id}_created`,
						event_type: "memory_store.created",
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
						return yield* reject(409, "The memory configuration changed.")
					}
					yield* tenant.recordListingRows([memoryStoreListingRow(updated.store, LISTED)], [])
					return storeResource(updated.store)
				}).pipe(handled),
			)
			.handle("archive", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.memory_store_id
					yield* requireStore(id, workspaceId)
					const expected =
						query.configuration_sha256 === undefined
							? undefined
							: yield* expectedConfiguration(id, query.configuration_sha256, workspaceId)
					const tenant = tenants.forTenant(workspaceId)
					const archived = yield* tenant.archiveMemoryStoreV2({
						id,
						...(expected === undefined
							? {}
							: { expected_configuration_version: expected.configuration_version }),
					})
					if (archived.status === "not_found") {
						return yield* reject(404, `Memory store ${id} not found.`, { resource_id: id })
					}
					if (archived.status === "configuration_conflict") {
						return yield* reject(409, "The memory configuration changed.")
					}
					if (archived.status !== "ok") {
						return storeResource(yield* requireStore(id, workspaceId))
					}
					yield* tenant.recordListingRows([memoryStoreListingRow(archived.store, ARCHIVED)], [])
					yield* publishMemoryStoreEvent({
						event_id: `evt_memory_store_${archived.store.id}_archived`,
						event_type: "memory_store.archived",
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
					yield* requireStore(id, workspaceId)
					const tenant = tenants.forTenant(workspaceId)
					const deleted = yield* tenant.deleteMemoryStoreV2(id)
					if (deleted !== null) {
						yield* tenant.recordListingRows([memoryStoreListingRow(deleted, DELETED)], [])
						yield* publishMemoryStoreEvent({
							event_id: `evt_memory_store_${deleted.id}_deleted`,
							event_type: "memory_store.deleted",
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
					const { entries } = yield* access
						.currentIndex(storeId, [], workspaceId)
						.pipe(
							Effect.catchTag("MemoryViewLagging", () =>
								reject(503, "Timed out waiting for view consistency."),
							),
						)
					const page = entries
						.filter(
							(entry) =>
								entry.path > after &&
								entry.path.startsWith(prefix) &&
								(depth !== "1" || isDirectChild(entry.path, prefix)),
						)
						.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
						.slice(0, limit + 1)
					const more = page.length > limit
					if (more) {
						page.pop()
					}
					const last = page.at(-1)
					return listPage(
						page.map((entry) => ({ ...entry, type: "memory" as const, memory_store_id: storeId })),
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
							sessionId: null,
							workspaceId,
						})
						.pipe(
							Effect.catchTags({
								MemoryStoreNotFound: () =>
									reject(404, `Memory store ${params.memory_store_id} not found.`, {
										resource_id: params.memory_store_id,
									}),
								MemoryStoreArchived: () =>
									rejectArchived("Memory store is archived and read-only.", params.memory_store_id),
								MemoryNotFound: () => reject(404, "Memory does not exist."),
								MemoryPreconditionFailed: () =>
									reject(409, "The memory changed since it was read."),
							}),
						)
					return { id: params.memory_id, type: "memory_deleted" as const }
				}).pipe(handled),
			)
	}),
)
