import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import {
	EnvironmentConfig,
	EnvironmentDescription,
	EnvironmentName,
	PositiveInt,
} from "./EnvironmentTypes.ts"
import { EnvironmentId } from "./Environment.id.ts"
import { EnvironmentArchivedError } from "./EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "./EnvironmentNotFound.rejection.ts"

export class EnvironmentUpdated extends Domain.Event("environment.updated", {
	version: PositiveInt,
	name: EnvironmentName,
	description: Schema.NullOr(EnvironmentDescription),
	config: EnvironmentConfig,
	metadata: StoredResourceMetadata,
}) {}

export class EnvironmentVersionConflict extends Domain.Rejection(
	"EnvironmentVersionConflict",
	{
		environment_id: EnvironmentId,
		expected_version: PositiveInt,
		current_version: PositiveInt,
	},
	{ httpApiStatus: 409, description: "Environment version does not match." },
) {}

export class EnvironmentTypeChange extends Domain.Rejection(
	"EnvironmentTypeChange",
	{ environment_id: EnvironmentId },
	{
		httpApiStatus: 400,
		description:
			"An environment's type cannot change after it is created; create a new environment instead.",
	},
) {}

export class UpdateEnvironment extends Domain.Command("UpdateEnvironment", {
	input: {
		environment_id: EnvironmentId,
		expected_version: Schema.NullOr(PositiveInt),
		changes: Schema.Struct({
			name: Schema.optionalKey(EnvironmentName),
			description: Schema.optionalKey(Schema.NullOr(EnvironmentDescription)),
			config: Schema.optionalKey(EnvironmentConfig),
			metadata: Schema.optionalKey(Schema.String),
		}),
	},
	events: [EnvironmentUpdated],
	rejects: [
		EnvironmentNotFound,
		EnvironmentArchivedError,
		EnvironmentVersionConflict,
		EnvironmentTypeChange,
	],
	reply: {
		version: PositiveInt,
	},
}) {}
