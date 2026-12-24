import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { FileId } from "./File.id.ts"

export interface FileBytesService {
	readonly purge: (args: { readonly file_id: FileId }) => Effect.Effect<void>
	readonly release: (args: {
		readonly file_id: FileId
		readonly reservation: number
	}) => Effect.Effect<void>
}

export class FileBytes extends Context.Service<FileBytes, FileBytesService>()(
	"@checkfu/domain/FileBytes",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<FileBytesService, E, R>) =>
		Layer.effect(FileBytes, impl)
}
