import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import { FileCreated } from "./CreateFile.command.ts"
import { ExpireFile } from "./ExpireFile.command.ts"
import { File } from "./File.aggregate.ts"

export class ExpireFiles extends Domain.Policy("ExpireFiles", {
	from: File,
	on: [FileCreated],
}) {}

export const ExpireFilesLive = ExpireFiles.toLayer(
	Effect.gen(function* () {
		const files = yield* File
		return Effect.fn(function* ({ source, event, envelope }) {
			if (event.expires_in_seconds === 0) {
				return
			}
			yield* files.schedule(new ExpireFile({ file_id: source.id }), {
				at: DateTime.add(envelope.at, { seconds: event.expires_in_seconds }),
				commandId: "expire-file",
			})
		})
	}),
)
