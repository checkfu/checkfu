import { FileBytes } from "@checkfu/domain/File"
import * as Effect from "effect/Effect"
import { FileStore } from "./FileStore.ts"
import type { FileStoreError, FileStoreService } from "./FileStore.ts"

export const purgeFileBytes = (
	store: Pick<FileStoreService, "purge">,
	fileId: string,
): Effect.Effect<void, FileStoreError> => store.purge(fileId)

export const releaseFileBytes = (
	store: Pick<FileStoreService, "release">,
	fileId: string,
	reservation: number,
): Effect.Effect<void, FileStoreError> => store.release(fileId, reservation)

export const FileCleanup = {
	purge: purgeFileBytes,
	release: releaseFileBytes,
} as const

export const FileBytesLive = FileBytes.toLayer(
	Effect.map(FileStore, (store) => ({
		purge: ({ file_id }) => Effect.orDie(purgeFileBytes(store, file_id)),
		release: ({ file_id, reservation }) =>
			Effect.orDie(releaseFileBytes(store, file_id, reservation)),
	})),
)
