import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"
import type { JournalStepSummary } from "../Session/SessionState.ts"

export const WORKSPACE_AGENT_UNIX_USER = "workspace-agent"
export const WORKSPACE_AGENT_UID = 1002
export const WORKSPACE_AGENT_CONTROL_DIR = "/run/checkfu-workspace-agent"
export const WORKSPACE_AGENT_SOCKET_PATH = `${WORKSPACE_AGENT_CONTROL_DIR}/control.sock`

/** Request payload sent to hosted container `POST /hydrate` (no endpoints, credentials, or signed URLs). */
export const HostedHydrateRequestSchema = Schema.Struct({
	ref: Schema.optionalKey(Schema.String),
	commit_id: Schema.optionalKey(Schema.String),
	target_dir: Schema.optionalKey(Schema.String),
	excluded_dirs: Schema.optionalKey(Schema.Array(Schema.String)),
	allow_missing_ref: Schema.optionalKey(Schema.Boolean),
	roots: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** Request payload sent to hosted container `POST /commit` (no endpoints, credentials, or signed URLs). */
export const HostedCommitRequestSchema = Schema.Struct({
	ref: Schema.optionalKey(Schema.String),
	parent_commit_id: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Schema.String),
	target_dir: Schema.optionalKey(Schema.String),
	excluded_dirs: Schema.optionalKey(Schema.Array(Schema.String)),
	roots: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** Request payload sent to hosted container `POST /dep-cache/restore` (no signed URLs). */
export const HostedDepCacheRestoreRequestSchema = Schema.Struct({
	target_dir: Schema.optionalKey(Schema.String),
	skip_seed: Schema.optionalKey(Schema.Boolean),
})

/** Request payload sent to hosted container `POST /dep-cache/save` (no signed URLs). */
export const HostedDepCacheSaveRequestSchema = Schema.Struct({
	target_dir: Schema.optionalKey(Schema.String),
	dep_dirs: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** All request schemas sent from the host into a hosted container workspace agent. */
export const HOSTED_CONTAINER_REQUEST_SCHEMAS = {
	hydrate: HostedHydrateRequestSchema,
	commit: HostedCommitRequestSchema,
	restoreDepCache: HostedDepCacheRestoreRequestSchema,
	saveDepCache: HostedDepCacheSaveRequestSchema,
} as const

export type HostedHydrateRequest = typeof HostedHydrateRequestSchema.Type
export type HostedCommitRequest = typeof HostedCommitRequestSchema.Type
export type HostedDepCacheRestoreRequest = typeof HostedDepCacheRestoreRequestSchema.Type
export type HostedDepCacheSaveRequest = typeof HostedDepCacheSaveRequestSchema.Type

const HealthResponseSchema = Schema.Struct({
	ok: Schema.Boolean,
	uid: Schema.Finite,
	gid: Schema.Finite,
	version: Schema.String,
	workspace: Schema.String,
	concurrency: Schema.Finite,
})

const HydrateResponseSchema = Schema.Struct({
	ref: Schema.String,
	commit_id: Schema.String,
	tree_id: Schema.optionalKey(Schema.String),
	target_dir: Schema.String,
	total_files: Schema.Finite,
	downloaded_files: Schema.Finite,
	skipped_files: Schema.Finite,
	removed_files: Schema.Finite,
	bytes_downloaded: Schema.Finite,
	duration_ms: Schema.Finite,
})

const CommitResponseSchema = Schema.Struct({
	commit_id: Schema.String,
	tree_id: Schema.optionalKey(Schema.String),
	ref: Schema.String,
	changed_files: Schema.Finite,
	deleted_files: Schema.Finite,
	uploaded_blobs: Schema.Finite,
	hashed_files: Schema.Finite,
	total_files: Schema.Finite,
	scan_ms: Schema.Finite,
	commit_ms: Schema.Finite,
})

const DepCacheRestoreResponseSchema = Schema.Struct({
	source: Schema.String,
	restored: Schema.Boolean,
	files_extracted: Schema.optionalKey(Schema.Finite),
	bytes_extracted: Schema.optionalKey(Schema.Finite),
	duration_ms: Schema.optionalKey(Schema.Finite),
})

const DepCacheSaveResponseSchema = Schema.Struct({
	saved: Schema.Boolean,
	directories: Schema.optionalKey(Schema.Array(Schema.String)),
	files_packed: Schema.optionalKey(Schema.Finite),
	bytes_uploaded: Schema.optionalKey(Schema.Finite),
	duration_ms: Schema.optionalKey(Schema.Finite),
})

const decodeHealth = Schema.decodeUnknownSync(Schema.fromJsonString(HealthResponseSchema))
const decodeHydrate = Schema.decodeUnknownSync(Schema.fromJsonString(HydrateResponseSchema))
const decodeCommit = Schema.decodeUnknownSync(Schema.fromJsonString(CommitResponseSchema))
const decodeDepRestore = Schema.decodeUnknownSync(
	Schema.fromJsonString(DepCacheRestoreResponseSchema),
)
const decodeDepSave = Schema.decodeUnknownSync(Schema.fromJsonString(DepCacheSaveResponseSchema))

export type WorkspaceAgentHealth = typeof HealthResponseSchema.Type
export type WorkspaceAgentHydrateResult = typeof HydrateResponseSchema.Type
export type WorkspaceAgentCommitResult = typeof CommitResponseSchema.Type
export type DepCacheRestoreResult = typeof DepCacheRestoreResponseSchema.Type
export type DepCacheSaveResult = typeof DepCacheSaveResponseSchema.Type

export interface WorkspaceAgentTransport {
	readonly request: (input: {
		readonly method: "GET" | "POST"
		readonly path: string
		readonly body?: string
	}) => Promise<{ readonly status: number; readonly body: string }>
}

export interface WorkspaceAgentClient {
	readonly health: () => Promise<WorkspaceAgentHealth>
	readonly hydrate: (input?: {
		readonly ref?: string
		readonly commitId?: string
		readonly targetDir?: string
		readonly excludedDirs?: ReadonlyArray<string>
		readonly allowMissingRef?: boolean
		/** Directories restored from one tree, each saved under its own path; replaces `targetDir`. */
		readonly roots?: ReadonlyArray<string>
	}) => Promise<WorkspaceAgentHydrateResult>
	readonly commit: (input?: {
		readonly ref?: string
		readonly parentCommitId?: string
		readonly message?: string
		readonly targetDir?: string
		readonly excludedDirs?: ReadonlyArray<string>
		/** Directories saved in one tree, each under its own path; replaces `targetDir`. */
		readonly roots?: ReadonlyArray<string>
	}) => Promise<WorkspaceAgentCommitResult>
	readonly restoreDepCache: (input?: {
		readonly targetDir?: string
		readonly skipSeed?: boolean
	}) => Promise<DepCacheRestoreResult>
	readonly saveDepCache: (input?: {
		readonly targetDir?: string
		readonly dirs?: ReadonlyArray<string>
	}) => Promise<DepCacheSaveResult>
}

const AGENT_CALL_TIMEOUT = "10 minutes"

/**
 * Reaches the workspace agent's control socket through a root command in the running machine: only
 * root and the agent's own UID can open the socket.
 */
export const sandboxAgentTransport = (sandbox: Sandbox): WorkspaceAgentTransport => ({
	request: async ({ method, path, body }) => {
		const ran = await Effect.runPromise(
			sandbox.exec(
				[
					"curl",
					"--silent",
					"--show-error",
					"--unix-socket",
					WORKSPACE_AGENT_SOCKET_PATH,
					"--request",
					method,
					...(body === undefined
						? []
						: ["--header", "content-type: application/json", "--data-binary", "@-"]),
					"--write-out",
					"\n%{http_code}",
					`http://agent${path}`,
				],
				{ timeout: AGENT_CALL_TIMEOUT, ...(body === undefined ? {} : { stdin: body }) },
			),
		)
		const split = ran.stdout.lastIndexOf("\n")
		const status = Number(ran.stdout.slice(split + 1))
		if (ran.exitCode !== 0 || split === -1 || !Number.isInteger(status)) {
			throw new Error(`The workspace agent did not answer ${method} ${path}: ${ran.stderr.trim()}`)
		}
		return { status, body: ran.stdout.slice(0, split) }
	},
})

export const makeWorkspaceAgentClient = (
	transport: WorkspaceAgentTransport,
): WorkspaceAgentClient => {
	const call = async (method: "GET" | "POST", path: string, payload?: unknown): Promise<string> => {
		const res = await transport.request({
			method,
			path,
			...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
		})
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`workspace-agent ${method} ${path} failed (${res.status}): ${res.body}`)
		}
		return res.body
	}

	return {
		health: async () => decodeHealth(await call("GET", "/health")),
		hydrate: async (input = {}) => {
			const payload: HostedHydrateRequest = {
				...(input.ref === undefined ? {} : { ref: input.ref }),
				...(input.commitId === undefined ? {} : { commit_id: input.commitId }),
				...(input.targetDir === undefined ? {} : { target_dir: input.targetDir }),
				...(input.excludedDirs === undefined ? {} : { excluded_dirs: input.excludedDirs }),
				...(input.allowMissingRef === undefined
					? {}
					: { allow_missing_ref: input.allowMissingRef }),
				...(input.roots === undefined ? {} : { roots: input.roots }),
			}
			return decodeHydrate(await call("POST", "/hydrate", payload))
		},
		commit: async (input = {}) => {
			const payload: HostedCommitRequest = {
				...(input.ref === undefined ? {} : { ref: input.ref }),
				...(input.parentCommitId === undefined ? {} : { parent_commit_id: input.parentCommitId }),
				...(input.message === undefined ? {} : { message: input.message }),
				...(input.targetDir === undefined ? {} : { target_dir: input.targetDir }),
				...(input.excludedDirs === undefined ? {} : { excluded_dirs: input.excludedDirs }),
				...(input.roots === undefined ? {} : { roots: input.roots }),
			}
			return decodeCommit(await call("POST", "/commit", payload))
		},
		restoreDepCache: async (input = {}) => {
			const payload: HostedDepCacheRestoreRequest = {
				...(input.targetDir === undefined ? {} : { target_dir: input.targetDir }),
				...(input.skipSeed === undefined ? {} : { skip_seed: input.skipSeed }),
			}
			return decodeDepRestore(await call("POST", "/dep-cache/restore", payload))
		},
		saveDepCache: async (input = {}) => {
			const payload: HostedDepCacheSaveRequest = {
				...(input.targetDir === undefined ? {} : { target_dir: input.targetDir }),
				...(input.dirs === undefined ? {} : { dep_dirs: input.dirs }),
			}
			return decodeDepSave(await call("POST", "/dep-cache/save", payload))
		},
	}
}

export interface CommitBeforeStepResult {
	readonly commit: WorkspaceAgentCommitResult
	readonly step: JournalStepSummary
}

/**
 * Enforces Architecture Invariant 1 (Commit-Before-Step ordering):
 * 1. Commits container workspace changes into RepoLineageDO via the UID-1002 workspace-agent.
 * 2. Only after RepoLineageDO returns a durable `commit_id`, journals the step in SessionDO
 *    pointing at `commit_id`. If the commit fails, the step is never journaled.
 */
export const commitWorkspaceBeforeStep = async (input: {
	readonly agent: WorkspaceAgentClient
	readonly ref: string
	readonly parentCommitId?: string
	readonly targetDir?: string
	readonly message?: string
	readonly recordStep: (commitId: string) => Promise<JournalStepSummary> | JournalStepSummary
}): Promise<CommitBeforeStepResult> => {
	const commit = await input.agent.commit({
		ref: input.ref,
		...(input.parentCommitId === undefined ? {} : { parentCommitId: input.parentCommitId }),
		...(input.targetDir === undefined ? {} : { targetDir: input.targetDir }),
		...(input.message === undefined ? {} : { message: input.message }),
	})
	const step = await input.recordStep(commit.commit_id)
	return { commit, step }
}

const CONTAINER_TOOL_NAMES = new Set([
	"bash",
	"shell",
	"exec",
	"run_command",
	"execute_command",
	"terminal",
	"computer",
])

const shouldWakeForTool = (toolName: string): boolean =>
	CONTAINER_TOOL_NAMES.has(toolName.trim().toLowerCase())

/**
 * Coalesced `toolcall_start` predictive container prewarmer (PR 2.3):
 * When a model begins streaming a container-backed tool call (e.g. `bash`, `exec`), triggers a
 * single non-blocking container wake + hydrate in flight before tool arguments finish streaming.
 * Pure 0-VM repo file tools (`read_file`, `grep`, `glob`) never wake a container.
 */
export const makeToolCallPrewarmer = (wakeContainer: (sessionId: string) => Promise<void>) => {
	const inFlight = new Map<string, Promise<void>>()

	const onToolCallStart = (sessionId: string, toolName: string): Promise<boolean> => {
		if (!shouldWakeForTool(toolName)) {
			return Promise.resolve(false)
		}
		const existing = inFlight.get(sessionId)
		if (existing !== undefined) {
			return existing.then(() => true)
		}
		const promise = wakeContainer(sessionId).finally(() => {
			inFlight.delete(sessionId)
		})
		inFlight.set(sessionId, promise)
		return promise.then(() => true)
	}

	return {
		shouldWake: shouldWakeForTool,
		onToolCallStart,
		pendingCount: () => inFlight.size,
	}
}
