// The workspace agent's place in the sandbox image and the script that keeps it running, shared by
// every machine that runs the image: a Checkfu-hosted one and a self-hosted runner's container.

/** Where the workspace agent's binary sits in the sandbox image. */
export const WORKSPACE_AGENT_BINARY = "/usr/local/bin/checkfu-workspace-agent"
/** The agent's 0700 control directory, owned by its own UID. */
export const WORKSPACE_AGENT_DIRECTORY = "/run/checkfu-workspace-agent"
/** The per-boot token the workspace agent presents to host-served internal origins. */
export const MACHINE_TOKEN_PATH = `${WORKSPACE_AGENT_DIRECTORY}/storage-token`

/**
 * Where a command keeps its output when the disk is full, in memory: the first of these with room.
 * The entrypoint makes the second one, since the runtime's own memory disk may not be there.
 */
export const MEMORY_DIRECTORIES = ["/dev/shm", "/run/checkfu-spare"] as const

/**
 * Set by a self-hosted runner to an id of its own for each container. An image made from a used
 * container holds that machine's name; the id keeps the new machine from reading it as its own.
 */
export const MACHINE_ID_ENV = "CHECKFU_MACHINE_ID"

/**
 * Run as root: makes the agent's control directory, owned by its UID and closed to everyone else.
 * The runtime mounts its own tmpfs over /run when a machine starts, so a directory the image made
 * there is gone and nothing else makes it. The agent runs as its own UID and cannot make it in
 * root's /run: it would exit at once, every second, forever. Making the directory is safe to repeat.
 * The paths can be set by environment for tests.
 */
export const MACHINE_AGENT_DIRECTORY_SCRIPT = [
	`agent="\${CHECKFU_AGENT_BIN:-${WORKSPACE_AGENT_BINARY}}"`,
	`dir="\${CHECKFU_AGENT_DIR:-${WORKSPACE_AGENT_DIRECTORY}}"`,
	'owner="${CHECKFU_AGENT_OWNER:-workspace-agent:workspace-agent}"',
	"make_agent_dir() {",
	'	mkdir -p "$dir" && chown "$owner" "$dir" && chmod 0700 "$dir" ||',
	'		{ echo "the workspace agent has no control directory: could not make $dir" >&2; return 1; }',
	"}",
].join("\n")

/**
 * The machine's entrypoint: makes the agent's directory, keeps the workspace agent running as its
 * own UID, restarting it when it exits, and stays up itself. An image without the agent only
 * sleeps. A directory that could not be made is said on stderr, and the machine's setup, which
 * makes it again, fails.
 */
export const MACHINE_ENTRYPOINT_SCRIPT = [
	MACHINE_AGENT_DIRECTORY_SCRIPT,
	'if [ -x "$agent" ]; then',
	"	make_agent_dir || true",
	"	(",
	"		while :; do",
	'			setpriv --reuid=workspace-agent --regid=workspace-agent --init-groups --no-new-privs -- "$agent"',
	"			sleep 1",
	"		done",
	"	) &",
	"fi",
	`mkdir -p -m 1777 ${MEMORY_DIRECTORIES[1]} 2>/dev/null || true`,
	"exec sleep infinity",
].join("\n")
