import { FileId } from "@checkfu/domain/File"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { FileStore } from "../Files/FileStore.ts"
import type { FileStoreError } from "../Files/FileStore.ts"
import { makeStoreFile } from "../Files/StoreFile.ts"
import type { StoreFileOutcome } from "../Files/StoreFile.ts"
import { idempotentId, randomId } from "../Http/HttpHelpers.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"

export const WORK_BODY_SECONDS = 60 * 60

const fileIdOf = (id: string) => FileId.make(id.slice(0, "file_".length + 32))

export const makeWorkBodies = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* FileStore
	const storeFile = yield* makeStoreFile
	const digest = yield* Digest.Digest
	const random = yield* SecureRandom.SecureRandom

	const put = (
		id: FileId,
		body: Stream.Stream<Uint8Array, FileStoreError>,
		size: number,
		workspaceId?: WorkspaceId,
	): Effect.Effect<StoreFileOutcome, FileStoreError> =>
		storeFile({
			id,
			...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
			filename: "work-body",
			content_type: "application/octet-stream",
			origin: null,
			body,
			size,
			expires_in_seconds: WORK_BODY_SECONDS,
			internal: true,
		})

	const held = (id: string) =>
		Effect.gen(function* () {
			const state = yield* tenants.getFileById(id)
			if (state === null || state.status !== "ready" || !state.internal) {
				return null
			}
			if (state.expires_at !== null && state.expires_at <= (yield* Clock.currentTimeMillis)) {
				return null
			}
			return state
		})

	const open = (id: string) =>
		Effect.gen(function* () {
			const state = yield* held(id)
			if (state === null) {
				return null
			}
			const body = yield* store.content(id)
			return body === null ? null : { size: state.size, body }
		})

	const drop = (id: string) =>
		Effect.gen(function* () {
			const state = yield* held(id)
			if (state === null) {
				return
			}
			yield* tenants.forTenant(state.workspace_id).deleteFile(id)
			yield* store.purge(id)
		})

	return {
		has: (id: string) => Effect.map(held(id), (state) => state !== null),
		put,
		open,
		drop,
		outputId: (environmentId: string, itemId: string) =>
			Effect.map(idempotentId(digest, "file", ["work", "output", environmentId, itemId]), fileIdOf),
		store: (bytes: Uint8Array, workspaceId?: WorkspaceId) =>
			Effect.gen(function* () {
				const id = FileId.make(yield* randomId(random, "file"))
				const outcome = yield* put(id, Stream.succeed(bytes), bytes.byteLength, workspaceId)
				return outcome._tag === "Stored" ? id : null
			}),
		take: (id: string) =>
			Effect.gen(function* () {
				const opened = yield* open(id)
				if (opened === null) {
					return null
				}
				const bytes = new Uint8Array(opened.size)
				let at = 0
				yield* Stream.runForEach(opened.body, (chunk) =>
					Effect.sync(() => {
						bytes.set(chunk.subarray(0, Math.max(0, opened.size - at)), at)
						at += chunk.byteLength
					}),
				)
				yield* drop(id)
				return at === opened.size ? bytes : null
			}),
	}
})

export type WorkBodies = Effect.Success<typeof makeWorkBodies>
