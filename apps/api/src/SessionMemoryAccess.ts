import { MAX_SESSION_MEMORY_STORES, memoryStoresOf } from "@checkfu/domain/Session"
import type { MemoryStoreResource } from "@checkfu/domain/Session"
import {
	ContentSha256,
	MAX_MEMORY_CONTENT_BYTES,
	MemoryId,
	MemoryPath,
	MemoryStoreId,
} from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { MemoryAccess, sessionAuthor } from "./MemoryAccess.ts"
import type { MemoryWritePrecondition } from "./MemoryAccess.ts"
import { measureContent, memoryIdOf } from "./MemoryIdentity.ts"
import { SessionResources } from "./SessionResources.ts"
import { TenantClient } from "./Tenant/TenantClient.ts"
import { MEMORY_BUSY_MESSAGE } from "./Workspace/SessionMemory.ts"
import type {
	MemoryByteRange,
	MemoryErrorCode,
	MemoryFileInfo,
	MemoryMountInfo,
	MemoryOutcome,
} from "./Workspace/SessionMemory.ts"

const isMemoryPath = Schema.is(MemoryPath)
const utf8 = new TextEncoder()

const accepted = ({ content_sha256 }: { readonly content_sha256: string }): MemoryOutcome => ({
	ok: true,
	content_sha256,
	receipt: null,
})

const refused = (code: MemoryErrorCode, message: string): MemoryOutcome => ({
	ok: false,
	code,
	message,
})

const accessOf = (store: MemoryStoreResource, status: string): MemoryMountInfo["access"] =>
	status === "active" && store.access === "read_write" ? "read_write" : "read_only"

const isLive = (status: string) => status === "active" || status === "archived"

export const readableMemoryStores = (resources: ReadonlyArray<MemoryStoreResource>) =>
	Effect.gen(function* () {
		if (resources.length === 0) {
			return []
		}
		const tenants = yield* TenantClient
		const resolved = yield* Effect.forEach(
			resources,
			(store) =>
				tenants.getMemoryStoreById(store.memory_store_id).pipe(
					Effect.map((record) =>
						record !== null && isLive(record.status)
							? { ...store, access: accessOf(store, record.status) }
							: null,
					),
					Effect.catchDefect((cause) =>
						Effect.as(
							Effect.logWarning(
								"Could not read a session memory store",
								store.memory_store_id,
								cause,
							),
							null,
						),
					),
				),
			{ concurrency: 8 },
		)
		return resolved.filter((store) => store !== null)
	})

const STORE_GONE_MESSAGE = "The memory store no longer exists."

const archivedMessage = (name: string) =>
	`The memory store ${name} was archived, so changes to it are not saved.`

type MemoryRejection =
	| "MemoryStoreNotFound"
	| "MemoryStoreArchived"
	| "MemoryStoreFull"
	| "MemoryPlacedElsewhere"
	| "MemoryPathConflict"
	| "MemoryPathReserved"
	| "MemoryNotFound"
	| "MemoryAlreadyExists"
	| "MemoryLayoutChanged"
	| "MemoryPreconditionFailed"

const unusablePath = (path: string) => refused("EINVAL", `${path} is not a path a memory can have.`)

const rejection = (tag: MemoryRejection, name: string, path: string): MemoryOutcome => {
	switch (tag) {
		case "MemoryStoreNotFound":
			return refused("ENOENT", STORE_GONE_MESSAGE)
		case "MemoryStoreArchived":
			return refused("EROFS", archivedMessage(name))
		case "MemoryStoreFull":
			return refused("ENOSPC", "The memory store is full; delete a memory first.")
		case "MemoryPlacedElsewhere":
		case "MemoryPathConflict":
			return refused("EISDIR", `${path} cannot be both a memory and a directory of memories.`)
		case "MemoryPathReserved":
			return unusablePath(path)
		case "MemoryNotFound":
			return refused("ENOENT", `No memory at ${path}.`)
		case "MemoryAlreadyExists":
			return refused(
				"EEXIST",
				`${path} was created by someone else after this session read the store, so this change was not saved. Read it again.`,
			)
		case "MemoryLayoutChanged":
			return refused("EIO", MEMORY_BUSY_MESSAGE)
		case "MemoryPreconditionFailed":
			return refused(
				"EEXIST",
				`${path} was changed by someone else after this session read it, so this change was not saved. Read it again.`,
			)
	}
}

export const SessionMemoryAccess = Effect.gen(function* () {
	const access = yield* MemoryAccess
	const tenants = yield* TenantClient
	const resourcesOf = yield* SessionResources
	const digest = yield* Digest.Digest

	const statusOf = (store: MemoryStoreResource) =>
		Effect.map(tenants.getMemoryStoreById(store.memory_store_id), (record) => record?.status ?? "")

	const attached = (sessionId: string) => Effect.map(resourcesOf(sessionId), memoryStoresOf)

	const storeNamed = (sessionId: string, name: string) =>
		Effect.map(attached(sessionId), (all) =>
			all.find((store) => store.mount_path.slice(store.mount_path.lastIndexOf("/") + 1) === name),
		)

	const writable = (sessionId: string, name: string, mountedId: string | undefined) =>
		Effect.gen(function* () {
			const store =
				mountedId === undefined
					? yield* storeNamed(sessionId, name)
					: (yield* attached(sessionId)).find((one) => one.memory_store_id === mountedId)
			if (store === undefined) {
				return refused(
					"EROFS",
					mountedId === undefined
						? `No memory store is mounted as ${name}.`
						: `The session no longer has the memory store that the files in ${name} came from.`,
				)
			}
			const status = yield* statusOf(store)
			if (status === "archived") {
				return refused("EROFS", archivedMessage(name))
			}
			if (status !== "active") {
				return refused("ENOENT", STORE_GONE_MESSAGE)
			}
			if (accessOf(store, status) === "read_only") {
				return refused("EROFS", `The memory store ${name} is read-only.`)
			}
			return MemoryStoreId.make(store.memory_store_id)
		})

	const mountedMemory = (sessionId: string, name: string, path: string) =>
		Effect.gen(function* () {
			const store = yield* storeNamed(sessionId, name)
			if (store === undefined || !isMemoryPath(path) || !isLive(yield* statusOf(store))) {
				return null
			}
			const storeId = MemoryStoreId.make(store.memory_store_id)
			const memoryId = MemoryId.make(yield* memoryIdOf(digest, storeId, path))
			return yield* access.read(storeId, memoryId)
		})

	const writeWithPrecondition = (
		sessionId: string,
		name: string,
		path: string,
		content: string,
		precondition: MemoryWritePrecondition,
		mountedId: string | undefined,
	) =>
		Effect.gen(function* () {
			const storeId = yield* writable(sessionId, name, mountedId)
			if (typeof storeId !== "string") {
				return storeId
			}
			if (!isMemoryPath(path)) {
				return unusablePath(path)
			}
			if (
				precondition.type === "content_sha256" &&
				!Schema.is(ContentSha256)(precondition.content_sha256)
			) {
				return refused("EINVAL", "Expected content hash must be a lowercase SHA-256 hex digest.")
			}
			const measured = yield* measureContent(digest, content)
			if (measured.content_size_bytes > MAX_MEMORY_CONTENT_BYTES) {
				return refused(
					"EINVAL",
					`A memory holds at most ${MAX_MEMORY_CONTENT_BYTES} bytes; this is ${measured.content_size_bytes}.`,
				)
			}
			return yield* access
				.write({
					storeId,
					memoryId: MemoryId.make(yield* memoryIdOf(digest, storeId, path)),
					path,
					content,
					...measured,
					precondition,
					sessionId,
				})
				.pipe(
					Effect.map(accepted),
					Effect.catch((error) =>
						Effect.succeed(
							error._tag === "MemoryPathConflict" &&
								error.path.startsWith(`${error.conflicts_with}/`)
								? refused("ENOTDIR", `A parent of ${path} is a memory file.`)
								: rejection(error._tag, name, path),
						),
					),
				)
		})

	return {
		memoryMounts: (sessionId: string) =>
			Effect.flatMap(attached(sessionId), (all) =>
				Effect.forEach(
					all,
					(store) =>
						Effect.map(statusOf(store), (status) => ({
							name: store.mount_path.slice(store.mount_path.lastIndexOf("/") + 1),
							id: store.memory_store_id,
							access: accessOf(store, status),
						})),
					{ concurrency: MAX_SESSION_MEMORY_STORES },
				),
			),
		memoryList: (sessionId: string, name: string) =>
			Effect.gen(function* () {
				const store = yield* storeNamed(sessionId, name)
				if (store === undefined || !isLive(yield* statusOf(store))) {
					return []
				}
				const entries = yield* access.currentIndex(MemoryStoreId.make(store.memory_store_id))
				return entries.map((entry): MemoryFileInfo => ({
					path: entry.path,
					size: entry.content_size_bytes,
					updated_at: DateTime.toEpochMillis(entry.updated_at),
				}))
			}),
		memoryStat: (sessionId: string, name: string, path: string) =>
			Effect.map(mountedMemory(sessionId, name, path), (found) =>
				found === null
					? null
					: {
							size: found.content_size_bytes,
							updated_at: DateTime.toEpochMillis(found.updated_at),
						},
			),
		memoryRead: (sessionId: string, name: string, path: string) =>
			Effect.map(mountedMemory(sessionId, name, path), (found) =>
				found === null
					? null
					: {
							content: found.content,
							content_sha256: found.content_sha256,
							updated_at: DateTime.toEpochMillis(found.updated_at),
						},
			),
		memoryReadRange: (sessionId: string, name: string, path: string, range: MemoryByteRange) =>
			Effect.map(mountedMemory(sessionId, name, path), (found) => {
				if (found === null) {
					return null
				}
				const bytes = utf8.encode(found.content)
				const size = bytes.byteLength
				const offset = Math.min(range.offset, size)
				const end = offset + Math.min(range.length ?? size, size - offset)
				return {
					// The RPC carries the backing buffer, so a partial read needs its own buffer.
					bytes: offset === 0 && end === size ? bytes : bytes.slice(offset, end),
					offset,
					size,
					updated_at: DateTime.toEpochMillis(found.updated_at),
				}
			}),
		memoryWrite: (
			sessionId: string,
			name: string,
			path: string,
			content: string,
			exclusive: boolean,
			mountedId?: string,
		) =>
			writeWithPrecondition(
				sessionId,
				name,
				path,
				content,
				exclusive ? { type: "exclusive" } : { type: "none" },
				mountedId,
			),
		memoryReplace: (
			sessionId: string,
			name: string,
			path: string,
			content: string,
			expected: string,
			mountedId?: string,
		) =>
			writeWithPrecondition(
				sessionId,
				name,
				path,
				content,
				{ type: "content_sha256", content_sha256: expected },
				mountedId,
			),
		memoryRemove: (
			sessionId: string,
			name: string,
			path: string,
			expected: string | null,
			mountedId?: string,
		) =>
			Effect.gen(function* () {
				const storeId = yield* writable(sessionId, name, mountedId)
				if (typeof storeId !== "string") {
					return storeId
				}
				const memoryId = MemoryId.make(yield* memoryIdOf(digest, storeId, path))
				return yield* access
					.remove({
						storeId,
						memoryId,
						path,
						expected_content_sha256: expected,
						author: sessionAuthor(sessionId),
					})
					.pipe(
						Effect.map(accepted),
						Effect.catch((error) => Effect.succeed(rejection(error._tag, name, path))),
					)
			}),
	}
})
