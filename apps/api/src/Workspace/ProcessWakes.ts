import { readProcess } from "./ProcessTools.ts"
import type { MachineScript } from "./ProcessTools.ts"

/** A process whose end starts a turn, and the turn that started it. */
export interface WakingProcess {
	readonly id: string
	readonly command: string
	readonly turn: number
	readonly incarnation?: string
	/** How it ended, once read: the machine can stop before the session is told. */
	readonly end?: string
	/** Its turn was stopped before it ended, so it is stopped too and wakes nobody. */
	readonly stop?: true
}

/**
 * How a process that no longer runs ended, "running" while it does, and undefined when it was stopped on purpose. A
 * machine that is not `run`-able took its processes with it.
 */
export const processEnd = async (
	id: string,
	run: MachineScript | undefined,
	signal: AbortSignal,
): Promise<string | undefined> => {
	if (run === undefined) {
		return "ended when the machine stopped"
	}
	const read = await readProcess(run, id, Number.MAX_SAFE_INTEGER, signal)
	if (read._tag === "Gone") {
		return read.gone === "stopped" ? undefined : "ended when the machine stopped"
	}
	const code = /^exited (\d+)$/u.exec(read.state)?.[1]
	return read.state === "running"
		? "running"
		: code === undefined
			? "was killed before it could report an exit code"
			: `exited with code ${code}`
}

/** What the session is told. It names no output: that is the process's own words, for a tool result to carry. */
export const wakeMessage = (process: WakingProcess, end: string): string =>
	`Background process ${process.id} ${end}. Read its output with process_read.\nCommand: ${process.command}`
