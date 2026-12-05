import * as Domain from "@alchemy.run/domain"
import { FileDeleted } from "./DeleteFile.command.ts"
import { FileId } from "./File.id.ts"

export class ExpireFile extends Domain.Command("ExpireFile", {
	input: {
		file_id: FileId,
	},
	events: [FileDeleted],
}) {}
