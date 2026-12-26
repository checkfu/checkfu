import { RepositoryCheckout } from "@checkfu/domain/Session"
import {
	CodingTaskMount,
	EnvironmentConfig,
	EnvironmentServiceStatus,
	RepositoryAccess,
	RepositoryCloneDepth,
	RepositorySparsePaths,
	RunnerMounts,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { MachineCredentialBinding } from "./MachineCredentials.ts"

export const TurnToken = Schema.Struct({
	turn: Schema.Finite,
	/** Sent when the workspace is prepared for a session whose first turn is not turn 1. */
	first: Schema.optionalKey(Schema.Literal(true)),
})
export type TurnToken = typeof TurnToken.Type

export const RepositoryMount = Schema.Struct({
	coding_task: Schema.optionalKey(CodingTaskMount),
	id: Schema.String,
	url: Schema.String,
	mount_path: Schema.String,
	checkout: Schema.NullOr(RepositoryCheckout),
	access: RepositoryAccess,
	requires_token: Schema.optionalKey(Schema.Literal(true)),
	token_not_copied: Schema.optionalKey(Schema.Literal(true)),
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
		/** What a cloned repository's checkout lacks, for the agent. */
		repository_notes: Schema.optionalKey(
			Schema.Array(Schema.Struct({ resource_id: Schema.String, message: Schema.String })),
		),
		/** Folders of the self-hosted runner's machine, at `/mnt/host/<name>`. */
		host_folders: Schema.optionalKey(RunnerMounts),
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
	Schema.Struct({
		status: Schema.Literals(["busy", "unknown_commit", "not_committed", "no_commits"]),
	}),
])
export type WorkspaceRestore = typeof WorkspaceRestore.Type

/** Why a workspace that could only be saved as an archive has no commit to restore or merge onto. */
export const UNCOMMITTED = {
	not_committed:
		"A file over 512 MiB is the usual cause: move it out of the workspace, then try again.",
	no_commits: "The machine's image has no workspace agent, so its files are saved without commits.",
} as const

/** What a session's machine is doing, read without waking it. */
export const MachineStatus = Schema.Struct({
	services: Schema.Array(EnvironmentServiceStatus),
	/** Null for a session that has used no machine. */
	machine: Schema.NullOr(
		Schema.Union([
			Schema.Struct({ state: Schema.Literal("asleep") }),
			/** Its runner no longer calls: `seenAt` is its last call, or null when none is known. */
			Schema.Struct({ state: Schema.Literal("unknown"), seenAt: Schema.NullOr(Schema.Finite) }),
			Schema.Struct({ state: Schema.Literal("unreadable") }),
			Schema.Struct({
				state: Schema.Literal("awake"),
				reason: Schema.Literals(["command", "background_process", "idle_timer"]),
				sleepsAt: Schema.NullOr(Schema.Finite),
			}),
		]),
	),
	/** Whether something runs in it, or the session is still to be told that something ended. */
	working: Schema.Boolean,
})
export type MachineStatus = typeof MachineStatus.Type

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
	/** The machine could not be started or asked, so nothing was done in it. */
	Schema.Struct({ type: Schema.Literal("unavailable"), reason: Schema.String }),
	Schema.Struct({ type: Schema.Literal("paused") }),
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
