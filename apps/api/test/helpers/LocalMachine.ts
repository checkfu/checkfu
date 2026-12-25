import { execFile } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SESSION_STATE_DIRECTORY } from "../../src/Workspace/WorkspacePolicy.ts"
import type { MachineScript } from "../../src/Workspace/ProcessTools.ts"

// macOS has no setsid, which puts a background process in its own group, and its head refuses a count of 0.
const LINUX_COMMANDS = `head() { if [ "$1 $2" = "-c 0" ]; then cat >/dev/null; else command head "$@"; fi; }
command -v setsid >/dev/null || setsid() { exec perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' "$@"; }
`

/** Runs the machine's scripts in bash on this computer, over a workspace folder of their own. */
export const makeLocalMachine = () => {
	const workspace = mkdtempSync(join(tmpdir(), "checkfu-machine-"))
	const run: MachineScript = (script, args, _options, signal) =>
		new Promise((resolve) => {
			execFile(
				"bash",
				[
					"-c",
					LINUX_COMMANDS + script.replaceAll(SESSION_STATE_DIRECTORY, join(workspace, ".checkfu")),
					"bash",
					...args,
				],
				{ signal },
				(error, stdout) => {
					resolve({ ok: error === null, output: stdout })
				},
			)
		})
	return { workspace, run, remove: () => rmSync(workspace, { recursive: true, force: true }) }
}
