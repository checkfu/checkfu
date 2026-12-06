import * as Domain from "@alchemy.run/domain"
import { EnvironmentSnapshot as PublicEnvironmentSnapshot } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { Environment } from "./Environment.aggregate.ts"

export const EnvironmentSnapshot = Schema.Struct({
	...PublicEnvironmentSnapshot.fields,
	metadata: StoredResourceMetadata,
})
export type EnvironmentSnapshot = typeof EnvironmentSnapshot.Type

export class EnvironmentView extends Domain.View("EnvironmentView", {
	version: 7,
	from: [Environment],
	key: Environment,
	state: Schema.NullOr(EnvironmentSnapshot),
	initial: null,
	evolve: {
		"environment.created": (state, e, ctx) =>
			state !== null
				? state
				: {
						id: ctx.key.id,
						type: "environment" as const,
						version: e.version,
						name: e.name,
						description: e.description,
						config: e.config,
						runner_key: null,
						metadata: e.metadata,
						created_at: ctx.at,
						updated_at: ctx.at,
						archived_at: null,
					},
		"environment.updated": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						version: e.version,
						name: e.name,
						description: e.description,
						config: e.config,
						metadata: e.metadata,
						updated_at: ctx.at,
					},
		"environment.archived": (state, _e, ctx) =>
			state === null || state.archived_at
				? state
				: {
						...state,
						archived_at: ctx.at,
						updated_at: ctx.at,
					},
		"environment.runner_key_set": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						runner_key: e.digest === "" ? null : { created_at: ctx.at },
					},
		"environment.deleted": () => null,
	},
}) {}
