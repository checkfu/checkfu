import { MAX_OUTPUT_FILES } from "@checkfu/domain/Outputs"

export { MAX_OUTPUT_FILES }

export const WORKING_DIRECTORY = "/workspace"

/**
 * The session's own files in its workspace: background processes' output and exit codes, and saved
 * tool results. They are saved with the workspace but are no one's edit, so a diff leaves them out.
 */
export const SESSION_STATE_DIRECTORY = `${WORKING_DIRECTORY}/.checkfu`

/** Keeps the session's own files out of a repository made at /workspace: git ignores everything beside it, itself too. */
export const SESSION_STATE_IGNORE = {
	path: `${SESSION_STATE_DIRECTORY}/.gitignore`,
	content: "*\n",
} as const
export const SESSION_OUTPUTS_PATH = "/mnt/session/outputs"

/** Where a self-hosted machine has a folder its runner was started with. */
export const hostFolderPath = (name: string): string => `/mnt/host/${name}`

export const DEFAULT_GIT_IDENTITY = {
	GIT_AUTHOR_NAME: "Checkfu",
	GIT_AUTHOR_EMAIL: "agent@checkfu.com",
	GIT_COMMITTER_NAME: "Checkfu",
	GIT_COMMITTER_EMAIL: "agent@checkfu.com",
} as const

export const gitEnvironment = (
	identity: { readonly name: string; readonly email: string } | undefined,
): Readonly<Record<keyof typeof DEFAULT_GIT_IDENTITY, string>> =>
	identity === undefined
		? DEFAULT_GIT_IDENTITY
		: {
				GIT_AUTHOR_NAME: identity.name,
				GIT_AUTHOR_EMAIL: identity.email,
				GIT_COMMITTER_NAME: identity.name,
				GIT_COMMITTER_EMAIL: identity.email,
			}

export const SCRIPT_OUTPUT = {
	cwd: WORKING_DIRECTORY,
	directory: `${WORKING_DIRECTORY}/.scripts`,
}

const MEBIBYTE = 1024 * 1024
export const MAX_OUTPUT_FILE_BYTES = 100 * MEBIBYTE
export const MAX_OUTPUT_ENTRIES = 8 * MAX_OUTPUT_FILES

export const WORKSPACE_PROMPT = `Use the read, ls, find, grep, write, edit and delete tools with absolute paths in the durable /workspace and shared /mnt mounts. Run commands with bash. Files in ${SESSION_OUTPUTS_PATH} are saved for the user after each completed turn. Removing a file unlists it. A file over ${MAX_OUTPUT_FILE_BYTES / MEBIBYTE} MiB is not saved. Only the first ${MAX_OUTPUT_FILES} files in path order are saved, out of the first ${MAX_OUTPUT_ENTRIES} files and folders counted together.`

/** The most processes of one session that may wait to wake it. */
export const MAX_WAKING_PROCESSES = 8
