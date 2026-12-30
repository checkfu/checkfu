import type { FileId } from "@checkfu/domain/File"
import type { SessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as Stream from "effect/Stream"
import {
	ProducingRun,
	RepeatsPlatformEvent,
	ResourceEvents,
	ResourceOrigin,
} from "../ResourceEvents.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantFileRecord } from "../Tenant/TenantStore.ts"
import { FileStore } from "./FileStore.ts"
import type { FileStoreError, StoredBytes } from "./FileStore.ts"

interface FileOrigin {
	readonly session_id: string
	readonly turn: number
	readonly path: string
}

export interface NewFile {
	readonly id: FileId
	readonly workspace_id?: WorkspaceId
	readonly filename: string
	readonly content_type: string
	readonly origin: FileOrigin | null
	readonly body: Stream.Stream<Uint8Array, FileStoreError>
	readonly size: number
	readonly expires_in_seconds?: number
	readonly internal?: boolean
	/** The session whose message the image was sent inside; the file goes with it until something else names it. */
	readonly image_of_session?: SessionId
}

export type StoreFileOutcome =
	| { readonly _tag: "Stored"; readonly state: TenantFileRecord }
	| { readonly _tag: "Taken" }
	| { readonly _tag: "Busy" }
	| { readonly _tag: "SizeMismatch"; readonly declared: number; readonly received: number }

const busy: StoreFileOutcome = { _tag: "Busy" }
const taken: StoreFileOutcome = { _tag: "Taken" }

export interface FileCommit {
	readonly id: FileId
	readonly workspace_id: WorkspaceId
	readonly reservation: number
	readonly filename: string
	readonly content_type: string
	readonly origin: FileOrigin | null
	readonly bytes: StoredBytes
	readonly expires_in_seconds: number
	readonly internal: boolean
	readonly image_of_session?: SessionId
}

const creationOrigin = Schema.fromJsonString(Schema.NullOr(ResourceOrigin))
const encodeOrigin = Schema.encodeSync(creationOrigin)
const decodeOrigin = Schema.decodeUnknownSync(creationOrigin)

/** Writes the file record for bytes stored under a reservation, and announces it. */
export const makeCommitFile = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* FileStore
	const publishEvent = yield* ResourceEvents

	const announceCreation = Effect.fn("Files.announceCreation")(function* (
		state: TenantFileRecord,
		workspaceId: WorkspaceId,
		original?: string,
	) {
		const pending = state.pending_creation_origin
		const encoded = pending ?? original
		if (encoded === undefined || state.internal) {
			return
		}
		const publish = publishEvent(
			{
				event_id: `evt_file_${state.id}_${state.created_at}`,
				event_type: "file.created",
				resource_type: "file",
				resource_id: state.id,
				workspace_id: workspaceId,
				occurred_at: state.created_at,
			},
			decodeOrigin(encoded),
		)
		if (pending === undefined) {
			// Older tenant objects cannot replay a committed creation.
			return yield* publish.pipe(Effect.provideService(RepeatsPlatformEvent, false))
		}
		yield* publish
		yield* tenants.forTenant(workspaceId).confirmResourceEvent(state.id, "file.created", 1)
	})

	const releaseReservation = (workspaceId: WorkspaceId, id: FileId, reserved: number) =>
		Effect.gen(function* () {
			const expired = yield* tenants
				.forTenant(workspaceId)
				.expireFileReservation(id, reserved)
				.pipe(Effect.catchDefect(() => Effect.succeed(false)))
			if (expired) {
				yield* store.release(id, reserved).pipe(
					Effect.ignore,
					Effect.catchDefect(() => Effect.void),
				)
			}
		})

	const commit = Effect.fn("Files.commit")(function* (file: FileCommit) {
		const { id, origin, reservation, bytes } = file
		const workspaceId = file.workspace_id
		const tenant = tenants.forTenant(workspaceId)
		const encoded = encodeOrigin(origin ?? (yield* ProducingRun) ?? null)
		// A cut after the create leaves a record that a retry finds complete, so its row comes first.
		const created = yield* tenants.directory.registerFileDirectory(id, workspaceId).pipe(
			Effect.andThen(
				tenant.createFile({
					id,
					workspace_id: workspaceId,
					reservation,
					filename: file.filename,
					content_type: file.content_type,
					size: bytes.size,
					sha256: bytes.sha256,
					origin_session_id: origin?.session_id ?? "",
					origin_turn: origin?.turn ?? 0,
					origin_path: origin?.path ?? "",
					expires_in_seconds: file.expires_in_seconds,
					internal: file.internal,
					...(file.internal ? {} : { pending_creation_origin: encoded }),
					...(file.image_of_session === undefined
						? {}
						: { image_of_session: file.image_of_session }),
				}),
			),
			Effect.onError(() => releaseReservation(workspaceId, id, reservation)),
		)
		if (created.status === "reservation_lapsed" || created.status === "session_deleted") {
			return busy
		}
		if (created.status === "origin_incomplete") {
			yield* releaseReservation(workspaceId, id, reservation)
			return yield* Effect.die(new Error(`File ${id} origin is incomplete.`))
		}
		if (created.status === "created") {
			yield* announceCreation(created.file, workspaceId, encoded)
		}
		return null
	})

	const settled = Effect.fn("Files.settled")(function* (file: Omit<FileCommit, "reservation">) {
		const state = yield* tenants.forTenant(file.workspace_id).getFile(file.id)
		if (
			state === null ||
			state.status !== "ready" ||
			state.workspace_id !== file.workspace_id ||
			state.sha256 !== file.bytes.sha256 ||
			state.filename !== file.filename ||
			state.content_type !== file.content_type ||
			state.expires_in_seconds !== file.expires_in_seconds ||
			state.internal !== file.internal
		) {
			return taken
		}
		yield* announceCreation(state, file.workspace_id)
		const stored: StoreFileOutcome = { _tag: "Stored", state }
		return stored
	})

	return { commit, settled, releaseReservation, announceCreation }
})

export const makeStoreFile = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* FileStore
	const { commit, settled, releaseReservation: release } = yield* makeCommitFile

	return Effect.fn("Files.store")(function* <E = never>(
		file: NewFile,
		options?: {
			readonly beforeCommit?: Effect.Effect<void, E>
			readonly contentAddressed?: true
			readonly verify?: (bytes: StoredBytes) => Effect.Effect<void, E>
		},
	) {
		const { id, origin } = file
		const workspaceId = file.workspace_id ?? DEFAULT_WORKSPACE_ID
		const tenant = tenants.forTenant(workspaceId)
		const existing = yield* tenant.getFile(id)
		if (existing !== null && existing.status === "deleted") {
			return taken
		}
		const reserve = Effect.map(tenant.reserveFile({ id, workspace_id: workspaceId }), (result) =>
			result.status === "reserved" ? result.reservation : null,
		)
		const open = options?.contentAddressed === true ? (existing?.open_reservation ?? 0) : 0
		const reservation =
			existing !== null && existing.status === "ready" ? null : open || (yield* reserve)
		const releaseReservation = (reserved: number) => release(workspaceId, id, reserved)
		const written = yield* (
			reservation === null
				? store.measure(file.body)
				: store.put(id, reservation, file.body, file.size)
		).pipe(
			Effect.map((bytes) => ({ _tag: "Written" as const, bytes })),
			Effect.catchTags({
				BytesPurged: () => Effect.succeed(busy),
				ReservationStale: () => Effect.succeed(busy),
				FileSizeMismatch: ({ declared, received }) =>
					Effect.succeed<StoreFileOutcome>({ _tag: "SizeMismatch", declared, received }),
			}),
			Effect.onError(() => (reservation === null ? Effect.void : releaseReservation(reservation))),
		)
		if (written._tag !== "Written") {
			if (reservation !== null) {
				yield* releaseReservation(reservation)
			}
			return written
		}
		const { bytes } = written
		if (bytes.size !== file.size) {
			if (reservation !== null) {
				yield* releaseReservation(reservation)
			}
			const mismatch: StoreFileOutcome = {
				_tag: "SizeMismatch",
				declared: file.size,
				received: bytes.size,
			}
			return mismatch
		}
		if (options?.verify !== undefined) {
			yield* options
				.verify(bytes)
				.pipe(
					Effect.onError(() =>
						reservation === null ? Effect.void : releaseReservation(reservation),
					),
				)
		}
		const committed = {
			id,
			workspace_id: workspaceId,
			filename: file.filename,
			content_type: file.content_type,
			origin,
			bytes,
			expires_in_seconds: file.expires_in_seconds ?? 0,
			internal: file.internal ?? false,
			...(file.image_of_session === undefined ? {} : { image_of_session: file.image_of_session }),
		}
		if (reservation !== null) {
			if (options?.beforeCommit !== undefined) {
				yield* options.beforeCommit.pipe(Effect.onError(() => releaseReservation(reservation)))
			}
			const failed = yield* commit({ ...committed, reservation })
			if (failed !== null) {
				return failed
			}
		}
		return yield* settled(committed)
	})
})
