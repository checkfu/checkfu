import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { FileId } from "./File.id.ts"
import { FileNotFound } from "./FileNotFound.rejection.ts"

export class FileDeleted extends Domain.Event("file.deleted", {
	internal: Schema.Boolean.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(false)),
		Schema.withConstructorDefault(Effect.succeed(false)),
	),
}) {}

export class DeleteFile extends Domain.Command("DeleteFile", {
	input: {
		file_id: FileId,
	},
	events: [FileDeleted],
	rejects: [FileNotFound],
}) {}
