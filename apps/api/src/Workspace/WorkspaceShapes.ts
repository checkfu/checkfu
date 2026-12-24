import { RepositoryCheckout } from "@checkfu/domain/Session"
import {
	CodingTaskMount,
	EnvironmentConfig,
	RepositoryAccess,
	RepositoryCloneDepth,
	RepositorySparsePaths,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { MachineCredentialBinding } from "./MachineCredentials.ts"

export const TurnToken = Schema.Struct({ turn: Schema.Finite })
export type TurnToken = typeof TurnToken.Type

export const RepositoryMount = Schema.Struct({
	coding_task: Schema.optionalKey(CodingTaskMount),
	id: Schema.String,
	url: Schema.String,
	mount_path: Schema.String,
	checkout: Schema.NullOr(RepositoryCheckout),
	access: RepositoryAccess,
	requires_token: Schema.optionalKey(Schema.Literal(true)),
	depth: Schema.optionalKey(RepositoryCloneDepth),
	sparse_paths: Schema.optionalKey(RepositorySparsePaths),
})
export type RepositoryMount = typeof RepositoryMount.Type

export interface WorkspaceEnvironment {
	readonly turn: number
	readonly config: EnvironmentConfig | null
	readonly environment_id: string
}

export const pinWorkspaceEnvironment = (
	previous: WorkspaceEnvironment | undefined,
	token: TurnToken,
	config: EnvironmentConfig | null,
	environmentId: string,
): WorkspaceEnvironment =>
	previous?.turn === token.turn
		? previous
		: { turn: token.turn, config, environment_id: environmentId }

export const WorkspacePreparation = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		environment_config: Schema.NullOr(EnvironmentConfig),
		machine_credentials: Schema.Array(MachineCredentialBinding),
		/** Repositories that could not be cloned; the turn runs without their mounts. */
		unavailable_repositories: Schema.optionalKey(
			Schema.Array(Schema.Struct({ resource_id: Schema.String, message: Schema.String })),
		),
	}),
	Schema.Struct({ ok: Schema.Literal(false), resource_id: Schema.String, message: Schema.String }),
	Schema.Struct({ ok: Schema.Literal(false), interrupted: Schema.Literal(true) }),
	Schema.Struct({ ok: Schema.Literal(false), credentials_unavailable: Schema.Literal(true) }),
	Schema.Struct({
		ok: Schema.Literal(false),
		machine_unavailable: Schema.Literal(true),
		message: Schema.String,
	}),
])
export type WorkspacePreparation = typeof WorkspacePreparation.Type

/** What a request to put a session's workspace back to an earlier commit came to. */
export const WorkspaceRestore = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("restored"),
		commit: Schema.Struct({ id: Schema.String, message: Schema.String, created_at: Schema.Finite }),
	}),
	Schema.Struct({ status: Schema.Literals(["busy", "unknown_commit"]) }),
])
export type WorkspaceRestore = typeof WorkspaceRestore.Type

/** What a caller of the API asks of the background processes in a session's machine. */
export const ProcessCall = Schema.Union([
	Schema.Struct({ type: Schema.Literal("list") }),
	Schema.Struct({
		type: Schema.Literal("start"),
		command: Schema.String,
		cwd: Schema.optionalKey(Schema.String),
		maxSeconds: Schema.Int,
	}),
	Schema.Struct({ type: Schema.Literal("read"), id: Schema.String, offset: Schema.Int }),
	Schema.Struct({ type: Schema.Literal("stop"), id: Schema.String }),
])
export type ProcessCall = typeof ProcessCall.Type

const ProcessState = {
	status: Schema.Literals(["running", "exited", "ended"]),
	exitCode: Schema.NullOr(Schema.Int),
}

export const ProcessAnswer = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("list"),
		processes: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				command: Schema.String,
				startedBy: Schema.Literals(["agent", "api"]),
				...ProcessState,
			}),
		),
	}),
	Schema.Struct({ type: Schema.Literal("started"), id: Schema.String }),
	Schema.Struct({
		type: Schema.Literal("output"),
		text: Schema.String,
		next: Schema.Int,
		size: Schema.Int,
		...ProcessState,
	}),
	Schema.Struct({ type: Schema.Literal("stopped") }),
	Schema.Struct({ type: Schema.Literal("missing") }),
	Schema.Struct({ type: Schema.Literal("refused"), message: Schema.String }),
])
export type ProcessAnswer = typeof ProcessAnswer.Type
