import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { FileId } from "./File.id.ts"
import { FileReservationLapsed } from "./FileReservationLapsed.rejection.ts"
import {
	FileContentType,
	FileName,
	FileSha256,
	NonNegativeInt,
	OriginPath,
	OriginSessionId,
} from "./FileTypes.ts"

const Described = {
	workspace_id: StoredWorkspaceId,
	filename: FileName,
	content_type: FileContentType,
	size: NonNegativeInt,
	sha256: FileSha256,
	origin_session_id: OriginSessionId,
	origin_turn: NonNegativeInt,
	origin_path: OriginPath,
	expires_in_seconds: NonNegativeInt.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(0)),
		Schema.withConstructorDefault(Effect.succeed(0)),
	),
	internal: Schema.Boolean.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(false)),
		Schema.withConstructorDefault(Effect.succeed(false)),
	),
}

export class FileCreated extends Domain.Event("file.created", Described) {}

export class FileAlreadyExists extends Domain.Rejection(
	"FileAlreadyExists",
	{ file_id: FileId },
	{ httpApiStatus: 409, description: "A file with this id already exists." },
) {}

export class FileOriginIncomplete extends Domain.Rejection(
	"FileOriginIncomplete",
	{ file_id: FileId },
	{
		httpApiStatus: 400,
		description: "A file a session produced names its session, turn and path together.",
	},
) {}

export class CreateFile extends Domain.Command("CreateFile", {
	input: {
		file_id: FileId,
		...Described,
		reservation: NonNegativeInt,
	},
	events: [FileCreated],
	rejects: [FileReservationLapsed, FileAlreadyExists, FileOriginIncomplete],
}) {}
