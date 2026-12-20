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

export const WORKSPACE_PROMPT = `You have a durable workspace that lasts for the whole session. Its working directory is /workspace. Use the read, ls, find, grep, write, edit and delete tools with absolute paths, and the bash tool to run commands. Mounted files, skills, artifacts, and memory stores are visible under /mnt both to the file tools and to bash; use copy_file if you need a writable copy of a read-only mounted input in /workspace. Files you leave in ${SESSION_OUTPUTS_PATH} are saved for the user after each completed turn. Put there what the user should keep. A file over ${MAX_OUTPUT_FILE_BYTES / MEBIBYTE} MiB is not saved. Only the first ${MAX_OUTPUT_FILES} files in path order are saved, out of the first ${MAX_OUTPUT_ENTRIES} files and folders counted together. A file you remove is no longer listed for the user.`
