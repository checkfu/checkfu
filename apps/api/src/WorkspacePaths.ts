export const WORKING_DIRECTORY = "/workspace"

/**
 * The session's own files in its workspace: background processes' output and exit codes, and saved
 * tool results. They are saved with the workspace but are no one's edit, so a diff leaves them out.
 */
export const SESSION_STATE_DIRECTORY = `${WORKING_DIRECTORY}/.checkfu`
