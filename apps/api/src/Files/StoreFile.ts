import { CreateFile, File, ReserveFile } from "@checkfu/domain/File"
import type { FileState, FileId } from "@checkfu/domain/File"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import type * as Stream from "effect/Stream"
import { FileStore } from "./FileStore.ts"
import type { FileStoreError, StoredBytes } from "./FileStore.ts"

export interface FileOrigin {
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
}

export type StoreFileOutcome =
	| { readonly _tag: "Stored"; readonly state: FileState }
	| { readonly _tag: "Taken" }
	| { readonly _tag: "Busy" }
	| { readonly _tag: "SizeMismatch"; readonly declared: number; readonly received: number }

const busy: StoreFileOutcome = { _tag: "Busy" }
const taken: StoreFileOutcome = { _tag: "Taken" }

export const makeStoreFile = Effect.gen(function* () {
	const files = yield* File
	const store = yield* FileStore

	return Effect.fn("Files.store")(function* <E = never>(
		file: NewFile,
		options?: {
			readonly beforeCommit?: Effect.Effect<void, E>
			readonly contentAddressed?: true
			readonly verify?: (bytes: StoredBytes) => Effect.Effect<void, E>
		},
	) {
		const { id, origin } = file
		const existing = yield* files.get(id)
		if (existing.status === "deleted") {
			return taken
		}
		const reserve = files
			.send(
				new ReserveFile({ file_id: id }),
				options?.contentAddressed === true
					? { commandId: `reserve-content-file:${existing.reservations}` }
					: undefined,
			)
			.pipe(
				Effect.catchTag("CommandIdReused", Effect.die),
				Effect.map((reserved): number | null => reserved.reply.reservation),
				Effect.catchTag("FileAlreadyExists", () => Effect.succeed(null)),
			)
		const open = options?.contentAddressed === true ? existing.open_reservation : 0
		const reservation = existing.status === "ready" ? null : open || (yield* reserve)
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
		)
		if (written._tag !== "Written") {
			return written
		}
		const { bytes } = written
		if (bytes.size !== file.size) {
			if (reservation !== null) {
				yield* store.release(id, reservation).pipe(Effect.ignore)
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
					Effect.tapError(() =>
						reservation === null ? Effect.void : store.release(id, reservation).pipe(Effect.ignore),
					),
				)
		}
		if (reservation !== null) {
			yield* options?.beforeCommit ?? Effect.void
			const workspaceId = file.workspace_id ?? DEFAULT_WORKSPACE_ID
			const created = yield* files
				.send(
					new CreateFile({
						file_id: id,
						workspace_id: workspaceId,
						filename: file.filename,
						content_type: file.content_type,
						size: bytes.size,
						sha256: bytes.sha256,
						origin_session_id: origin?.session_id ?? "",
						origin_turn: origin?.turn ?? 0,
						origin_path: origin?.path ?? "",
						expires_in_seconds: file.expires_in_seconds ?? 0,
						internal: file.internal ?? false,
						reservation,
					}),
					{ commandId: `create-file:${id}:${reservation}` },
				)
				.pipe(
					Effect.as(null),
					Effect.catchTags({
						FileReservationLapsed: () => Effect.succeed(busy),
						FileAlreadyExists: () => Effect.succeed(null),
						CommandIdReused: () => Effect.succeed(null),
						FileOriginIncomplete: (refused) => Effect.die(refused),
					}),
				)
			if (created !== null) {
				return created
			}
		}
		const state = yield* files.get(id)
		const expectedWorkspaceId = file.workspace_id ?? DEFAULT_WORKSPACE_ID
		if (
			state.status !== "ready" ||
			state.workspace_id !== expectedWorkspaceId ||
			state.sha256 !== bytes.sha256 ||
			state.filename !== file.filename ||
			state.content_type !== file.content_type ||
			state.expires_in_seconds !== (file.expires_in_seconds ?? 0) ||
			state.internal !== (file.internal ?? false)
		) {
			return taken
		}
		const stored: StoreFileOutcome = { _tag: "Stored", state }
		return stored
	})
})
