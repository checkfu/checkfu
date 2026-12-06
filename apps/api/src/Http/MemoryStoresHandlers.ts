import { memoryStoreProjectDefinition } from "@checkfu/sdk/ResourceConfiguration"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { MemoryStoreNotFound } from "@checkfu/domain/Memory/MemoryStoreNotFound.rejection"
import { ArchiveMemoryStore } from "@checkfu/domain/Memory/ArchiveMemoryStore.command"
import { CreateMemoryStore } from "@checkfu/domain/Memory/CreateMemoryStore.command"
import { DeleteMemory } from "@checkfu/domain/Memory/DeleteMemory.command"
import { DeleteMemoryDecision } from "@checkfu/domain/Memory/DeleteMemory.decision"
import { DeleteMemoryStore } from "@checkfu/domain/Memory/DeleteMemoryStore.command"
import { Memory } from "@checkfu/domain/Memory/Memory.aggregate"
import { MemoryId } from "@checkfu/domain/Memory/Memory.id"
import { MemoryStore } from "@checkfu/domain/Memory/MemoryStore.aggregate"
import { MemoryStoreId } from "@checkfu/domain/Memory/MemoryStore.id"
import { MemoryStoreView } from "@checkfu/domain/Memory/MemoryStoreView.view"
import type { MemoryStoreSnapshot } from "@checkfu/domain/Memory/MemoryStoreView.view"
import { encodeResourceMetadata, resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import { MAX_MEMORY_CONTENT_BYTES, MemoryPath } from "@checkfu/domain/Memory/MemoryTypes"
import type { WritePrecondition } from "@checkfu/domain/Memory/MemoryTypes"
import { MemoryView } from "@checkfu/domain/Memory/MemoryView.view"
import type { MemorySnapshot } from "@checkfu/domain/Memory/MemoryView.view"
import {
	MemoryStoreConfigurationConflict,
	UpdateMemoryStore,
} from "@checkfu/domain/Memory/UpdateMemoryStore.command"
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
import { CheckfuApi } from "./Api.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"
import { listPage, makeLister } from "./Listing.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import {
	archiveAndRead,
	bestEffortAfterCommit,
	canonicalJsonDigest,
	commitForStream,
	createIdentity,
	reusedKey,
	handled,
	orCommitted,
	recordedAt,
	retryAfterCommit,
	present,
	readExisting,
	reject,
} from "./HttpHelpers.ts"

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
const storeResource = ({ metadata, ...snapshot }: MemoryStoreSnapshot) => ({
	...snapshot,
	...resourceMetadataFields(metadata),
})
export const MemoryStoresLive = HttpApiBuilder.group(CheckfuApi, "memory_stores", (handlers) =>
	Effect.gen(function* () {
		const stores = yield* MemoryStore
		const storeViews = yield* MemoryStoreView
		const memoryViews = yield* MemoryView
		const memories = yield* Memory
		const access = yield* MemoryAccess
		const deleteMemory = yield* DeleteMemoryDecision
		const list = yield* makeLister
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom

		const storeMissing = (id: MemoryStoreId, workspaceId: WorkspaceId) =>
			Effect.flatMap(stores.get(id), (committed) =>
				committed.status === "" ||
				committed.status === "deleted" ||
				committed.workspace_id !== workspaceId
					? reject(404, `Memory store ${id} not found.`)
					: Effect.void,
			)

		const expectedConfiguration = Effect.fnUntraced(function* (
			id: MemoryStoreId,
			sha256: string | undefined,
			workspaceId: WorkspaceId,
		) {
			const committed = yield* stores.get(id)
			if (
				committed.status === "" ||
				committed.status === "deleted" ||
				committed.workspace_id !== workspaceId
			) {
				return yield* new MemoryStoreNotFound({ memory_store_id: id })
			}
			const { name, description, metadata, configuration_version } = committed
			if (sha256 !== undefined) {
				const config = memoryStoreProjectDefinition({
					name,
					description,
					...resourceMetadataFields(metadata),
				})
				const hash = yield* canonicalJsonDigest(digest, config)
				if (hash !== sha256) {
					return yield* new MemoryStoreConfigurationConflict({ memory_store_id: id })
				}
			}
			return { configuration_version, metadata }
		})

		const committedStore = (id: MemoryStoreId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const state = yield* stores.get(id)
				if (
					state.status === "" ||
					state.status === "deleted" ||
					state.workspace_id !== workspaceId
				) {
					return yield* reject(404, `Memory store ${id} not found.`)
				}
				if (state.created_at === 0) {
					return yield* retryAfterCommit(`Memory store ${id} is not readable yet.`)
				}
				return {
					id,
					type: "memory_store" as const,
					name: state.name,
					description: state.description,
					metadata: state.metadata,
					created_at: recordedAt(state.created_at),
					updated_at: recordedAt(state.updated_at),
					archived_at: state.archived_at === null ? null : recordedAt(state.archived_at),
				} satisfies MemoryStoreSnapshot
			})

		const existingStore = (id: MemoryStoreId, workspaceId: WorkspaceId) => {
			const ref = MemoryStore.ref(id)
			return readExisting({
				missingFirst: true,
				current: storeViews.get(ref),
				missing: storeMissing(id, workspaceId),
				projected: Effect.flatMap(MemoryReadWaitTimeout, (timeout) =>
					storeViews.waitFor(ref, { id }, { timeout }),
				),
			}).pipe(Effect.map(storeResource))
		}

		const write = (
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
				const { receipt, commit } = yield* access
					.write({
						storeId,
						memoryId,
						path,
						content,
						...measured,
						precondition,
						sessionId: null,
					})
					.pipe(
						Effect.catchTags({
							MemoryPathConflict: ({ conflicts_with }) =>
								reject(
									409,
									`Memory path ${path} conflicts with ${conflicts_with}: a path cannot be both a memory and a directory of memories.`,
								),
							MemoryViewLagging: () => reject(503, "Timed out waiting for view consistency."),
						}),
					)
				const ref = Memory.ref(memoryId)
				const read = Effect.gen(function* () {
					if (commit !== undefined) {
						return yield* memoryViews.get(ref, { atLeast: commit })
					}
					const timeout = yield* MemoryReadWaitTimeout
					const written = yield* memoryViews.waitFor(
						ref,
						{ version: { gte: receipt.reply.version } },
						{ timeout },
					)
					return Option.some(written)
				})
				const deletedAfterWrite = reject(
					404,
					`Memory ${memoryId} was deleted after the write committed.`,
				)
				const committed = Effect.gen(function* () {
					const state = yield* memories.get(memoryId)
					if (state.status === "deleted") {
						return yield* deletedAfterWrite
					}
					if (
						state.status !== "present" ||
						state.created_at === 0 ||
						state.version !== receipt.reply.version
					) {
						return yield* retryAfterCommit(`Memory ${memoryId} is not readable yet.`)
					}
					return {
						id: memoryId,
						type: "memory" as const,
						memory_store_id: storeId,
						path: state.path,
						content,
						content_sha256: state.content_sha256,
						content_size_bytes: measured.content_size_bytes,
						version: state.version,
						created_at: recordedAt(state.created_at),
						updated_at: recordedAt(state.updated_at),
					} satisfies MemorySnapshot
				})
				const result = yield* read.pipe(orCommitted(Effect.asSome(committed)))
				return Option.getOrNull(result) ?? (yield* deletedAfterWrite)
			})

		const existingMemory = (storeId: MemoryStoreId, memoryId: MemoryId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				yield* storeMissing(storeId, workspaceId)
				const found = yield* access
					.read(storeId, memoryId)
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
					const identity = yield* createIdentity(digest, random, {
						resource: "memory_store",
						prefix: "memstore",
						key: request.headers["idempotency-key"],
						...(workspaceId === DEFAULT_WORKSPACE_ID ? {} : { scope: [workspaceId] }),
						body: { name, description, ...(metadata === undefined ? {} : { metadata }) },
					})
					const id = MemoryStoreId.make(identity.id)
					const receipt = yield* stores
						.send(
							new CreateMemoryStore({
								memory_store_id: id,
								workspace_id: workspaceId,
								name,
								description,
								...(metadata === undefined ? {} : { metadata: encodeResourceMetadata(metadata) }),
							}),
							identity.options,
						)
						.pipe(Effect.catchTag("MemoryStoreAlreadyExists", () => reusedKey))
					const caughtUp = yield* storeViews
						.get(MemoryStore.ref(id), { atLeast: receipt })
						.pipe(Effect.as(true), orCommitted(Effect.succeed(false)))
					if (!caughtUp) {
						return storeResource(yield* committedStore(id, workspaceId))
					}
					const page = yield* storeViews.list(MemoryStore.ref(id), { take: 1, order: "asc" })
					const created = page.entries[0]
					if (created === undefined || created.event._tag !== "memory_store.created") {
						return yield* reject(500, "Failed to load created memory store.")
					}
					return storeResource(
						created.state ?? {
							id,
							type: "memory_store" as const,
							name,
							description,
							metadata: created.event.metadata,
							created_at: created.envelope.at,
							updated_at: created.envelope.at,
							archived_at: null,
						},
					)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					return yield* list("memory_store", { ...query, workspace_id: workspaceId }, (id) =>
						existingStore(MemoryStoreId.make(id), workspaceId),
					)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					existingStore(params.memory_store_id, workspaceId),
				).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.memory_store_id
					yield* storeMissing(id, workspaceId)
					const { precondition, metadata, ...changes } = payload
					const expected =
						precondition === undefined && metadata === undefined
							? undefined
							: yield* expectedConfiguration(id, precondition?.configuration_sha256, workspaceId)
					const encoded =
						metadata === undefined || expected === undefined
							? undefined
							: yield* applyMetadataPatch(expected.metadata, metadata)
					const receipt = yield* stores.send(
						new UpdateMemoryStore({
							memory_store_id: id,
							...(expected === undefined
								? {}
								: { expected_configuration_version: expected.configuration_version }),
							changes: { ...changes, ...(encoded === undefined ? {} : { metadata: encoded }) },
						}),
					)
					const result = yield* storeViews
						.get(MemoryStore.ref(id), { atLeast: receipt })
						.pipe(orCommitted(Effect.asSome(committedStore(id, workspaceId))))
					return storeResource(yield* present(result, 404, `Memory store ${id} not found.`))
				}).pipe(handled),
			)
			.handle("archive", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.memory_store_id
					yield* storeMissing(id, workspaceId)
					const expected =
						query.configuration_sha256 === undefined
							? undefined
							: yield* expectedConfiguration(id, query.configuration_sha256, workspaceId)
					const result = yield* archiveAndRead(
						id,
						"Memory store",
						stores.send(
							new ArchiveMemoryStore({
								memory_store_id: id,
								...(expected === undefined
									? {}
									: { expected_configuration_version: expected.configuration_version }),
							}),
						),
						(receipt) => storeViews.get(MemoryStore.ref(id), { atLeast: receipt }),
						committedStore(id, workspaceId),
					)
					return storeResource(result)
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.memory_store_id
					yield* storeMissing(id, workspaceId)
					const receipt = yield* stores.send(new DeleteMemoryStore({ memory_store_id: id }))
					yield* storeViews
						.get(MemoryStore.ref(id), { atLeast: receipt })
						.pipe(bestEffortAfterCommit)
					return { id, type: "memory_store_deleted" as const }
				}).pipe(handled),
			)
			.handle("createMemory", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const storeId = params.memory_store_id
					yield* storeMissing(storeId, workspaceId)
					const memoryId = MemoryId.make(yield* memoryIdOf(digest, storeId, payload.path))
					return yield* write(storeId, memoryId, payload.path, payload.content, {
						type: "absent",
					})
				}).pipe(handled),
			)
			.handle("listMemories", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const storeId = params.memory_store_id
					yield* storeMissing(storeId, workspaceId)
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
						.currentIndex(storeId)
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
					yield* storeMissing(params.memory_store_id, workspaceId)
					const receipt = yield* deleteMemory.send(
						new DeleteMemory({
							memory_id: params.memory_id,
							memory_store_id: params.memory_store_id,
							expected_content_sha256: query.expected_content_sha256 ?? null,
							session_id: null,
						}),
					)
					const commit = commitForStream(receipt.commits, `Memory/${params.memory_id}`)
					yield* memoryViews
						.get(Memory.ref(params.memory_id), commit === undefined ? {} : { atLeast: commit })
						.pipe(bestEffortAfterCommit)
					return { id: params.memory_id, type: "memory_deleted" as const }
				}).pipe(handled),
			)
	}),
)
