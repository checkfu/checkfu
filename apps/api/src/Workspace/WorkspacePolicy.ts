import { MAX_OUTPUT_FILES } from "@checkfu/domain/Outputs"

export { MAX_OUTPUT_FILES }

export const WORKING_DIRECTORY = "/workspace"
export const SESSION_OUTPUTS_PATH = "/mnt/session/outputs"

export const DEFAULT_GIT_IDENTITY = {
	GIT_AUTHOR_NAME: "Checkfu",
	GIT_AUTHOR_EMAIL: "agent@checkfu.com",
	GIT_COMMITTER_NAME: "Checkfu",
	GIT_COMMITTER_EMAIL: "agent@checkfu.com",
} as const

export const SCRIPT_OUTPUT = {
	cwd: WORKING_DIRECTORY,
	directory: `${WORKING_DIRECTORY}/.scripts`,
}

const MEBIBYTE = 1024 * 1024
export const MAX_OUTPUT_FILE_BYTES = 1024 * 1024
export const MAX_OUTPUT_TOTAL_BYTES = 4 * 1024 * 1024
export const MAX_OUTPUT_ENTRIES = 8 * MAX_OUTPUT_FILES

export const WORKSPACE_PROMPT = `You have a durable workspace that lasts for the whole session. Its working directory is /workspace. Use the read, ls, find, grep, write, edit and delete tools with absolute paths, and the bash tool to run commands. Mounted files, skills, artifacts, and memory stores are visible under /mnt both to the file tools and to bash; use copy_file if you need a writable copy of a read-only mounted input in /workspace. Files you leave in ${SESSION_OUTPUTS_PATH} are saved for the user after each completed turn. Put there what the user should keep. A file over ${MAX_OUTPUT_FILE_BYTES / MEBIBYTE} MiB, or past ${MAX_OUTPUT_TOTAL_BYTES / MEBIBYTE} MiB in total, is not saved. With more than ${MAX_OUTPUT_FILES} files, or more than ${MAX_OUTPUT_ENTRIES} files and folders counted together, none are. A file you remove is no longer listed for the user.`
