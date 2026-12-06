import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import {
	EnvironmentConfig,
	EnvironmentDescription,
	EnvironmentName,
	PositiveInt,
} from "./EnvironmentTypes.ts"
import { EnvironmentId } from "./Environment.id.ts"

export class EnvironmentCreated extends Domain.Event("environment.created", {
	workspace_id: StoredWorkspaceId,
	version: PositiveInt,
	name: EnvironmentName,
	description: Schema.NullOr(EnvironmentDescription),
	config: EnvironmentConfig,
	metadata: StoredResourceMetadata,
}) {}

export class EnvironmentAlreadyExists extends Domain.Rejection(
	"EnvironmentAlreadyExists",
	{ environment_id: EnvironmentId },
	{ httpApiStatus: 409, description: "An environment with this id already exists." },
) {}

export class CreateEnvironment extends Domain.Command("CreateEnvironment", {
	input: {
		environment_id: EnvironmentId,
		workspace_id: StoredWorkspaceId,
		name: EnvironmentName,
		description: Schema.NullOr(EnvironmentDescription),
		config: EnvironmentConfig,
		metadata: Schema.optionalKey(Schema.String),
	},
	events: [EnvironmentCreated],
	rejects: [EnvironmentAlreadyExists],
	reply: {
		version: PositiveInt,
	},
}) {}
