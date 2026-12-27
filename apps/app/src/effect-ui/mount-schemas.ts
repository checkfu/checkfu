import { Schema } from "effect"

export const MountAccess = Schema.Literals(["read_write", "read_only"])

const RepositoryCheckout = Schema.Union([
	Schema.Struct({ type: Schema.Literal("branch"), name: Schema.String }),
	Schema.Struct({ type: Schema.Literal("commit"), sha: Schema.String }),
	Schema.Struct({ type: Schema.Literal("pull_request"), number: Schema.Finite }),
])
export const AutomationMounts = [
	Schema.Struct({
		type: Schema.Literal("github_repository"),
		url: Schema.String,
		access: Schema.optionalKey(MountAccess),
		mount_path: Schema.optionalKey(Schema.String),
		checkout: Schema.optionalKey(Schema.NullOr(RepositoryCheckout)),
		depth: Schema.optionalKey(Schema.Finite),
		sparse_paths: Schema.optionalKey(Schema.Array(Schema.String)),
	}),
	Schema.Struct({
		type: Schema.Literal("memory_store"),
		memory_store_id: Schema.String,
		access: Schema.optionalKey(MountAccess),
		instructions: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	Schema.Struct({
		type: Schema.Literal("artifact"),
		artifact_id: Schema.String,
		version: Schema.optionalKey(Schema.Finite),
		access: Schema.optionalKey(MountAccess),
		mount_path: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		type: Schema.Literal("skill"),
		artifact_id: Schema.String,
		version: Schema.optionalKey(Schema.Finite),
	}),
] as const
