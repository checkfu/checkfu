import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { EnvironmentId } from "./Environment.id.ts"
import { NonNegativeInt } from "./EnvironmentTypes.ts"
import { EnvironmentArchivedError } from "./EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "./EnvironmentNotFound.rejection.ts"
import { RunnerKeyNeedsSelfHosted } from "./RunnerKeyNeedsSelfHosted.rejection.ts"

export class EnvironmentRunnerKeySet extends Domain.Event("environment.runner_key_set", {
	digest: Schema.String,
}) {}

export class SetRunnerKey extends Domain.Command("SetRunnerKey", {
	input: {
		environment_id: EnvironmentId,
		digest: Schema.String,
	},
	events: [EnvironmentRunnerKeySet],
	rejects: [EnvironmentNotFound, EnvironmentArchivedError, RunnerKeyNeedsSelfHosted],
	reply: {
		created_at: Schema.NullOr(NonNegativeInt),
	},
}) {}
