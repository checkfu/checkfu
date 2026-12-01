import { realpath } from "node:fs/promises"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"

// Native realpath preserves the directory entry's spelling on normalization-insensitive volumes.
export const ProjectFilesystem = Layer.effect(
	FileSystem.FileSystem,
	Effect.map(FileSystem.FileSystem, (filesystem) =>
		FileSystem.FileSystem.of({
			...filesystem,
			realPath: (file) =>
				Effect.promise(() => realpath(file).catch(() => undefined)).pipe(
					Effect.filterOrElse(
						(resolved) => resolved !== undefined,
						() => filesystem.realPath(file),
					),
				),
		}),
	),
)
