import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredWorkspaceId, WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { ArtifactId } from "./Artifact.id.ts"
import { CapabilitiesText } from "./ArtifactCapabilities.ts"
import { MadeFromText } from "./ArtifactMadeFrom.ts"
import { ArtifactReservationLapsed } from "./ArtifactReservationLapsed.rejection.ts"
import {
	ArtifactName,
	ArtifactOriginSessionId,
	ArtifactWriteRequest,
	ManifestHash,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
} from "./ArtifactTypes.ts"

export class ArtifactCreated extends Domain.Event("artifact.created", {
	workspace_id: StoredWorkspaceId,
	version: PositiveInt,
	name: NonEmptyString,
	manifest: ManifestHash,
	file_count: PositiveInt,
	total_bytes: NonNegativeInt,
	capabilities: CapabilitiesText,
	made_from: MadeFromText,
	request: ArtifactWriteRequest,
	origin_session_id: ArtifactOriginSessionId,
}) {}

export class ArtifactAlreadyExists extends Domain.Rejection(
	"ArtifactAlreadyExists",
	{ artifact_id: ArtifactId },
	{ httpApiStatus: 409, description: "An artifact with this id already exists." },
) {}

export class CreateArtifact extends Domain.Command("CreateArtifact", {
	input: {
		artifact_id: ArtifactId,
		workspace_id: Schema.optionalKey(WorkspaceId),
		name: ArtifactName,
		manifest: ManifestHash,
		file_count: PositiveInt,
		total_bytes: NonNegativeInt,
		capabilities: CapabilitiesText,
		made_from: MadeFromText,
		request: ArtifactWriteRequest,
		origin_session_id: ArtifactOriginSessionId,
		reservation: NonNegativeInt,
	},
	events: [ArtifactCreated],
	rejects: [ArtifactReservationLapsed, ArtifactAlreadyExists],
	reply: {
		version: PositiveInt,
	},
}) {}
