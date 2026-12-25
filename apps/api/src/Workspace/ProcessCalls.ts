import { listProcesses, readProcess, startProcess, stopProcess } from "./ProcessTools.ts"
import type { MachineScript } from "./ProcessTools.ts"
import {
	isMachineReplaced,
	isMachineStartFailed,
	isMachineStartPaused,
} from "./WorkspaceMachine.ts"
import type { ProcessAnswer, ProcessCall } from "./WorkspaceShapes.ts"

/** "exited" is an exit the process reported; "ended" is one it could not, as when it was killed. */
const stateOf = (state: string) => {
	const code = /^exited (\d+)$/u.exec(state)?.[1]
	return code === undefined
		? { status: state === "running" ? ("running" as const) : ("ended" as const), exitCode: null }
		: { status: "exited" as const, exitCode: Number(code) }
}

/** What a failed call is answered when it is certain what became of it; undefined when it is not. */
export const failedProcessCall = (error: unknown): ProcessAnswer | undefined => {
	if (isMachineStartFailed(error)) {
		return { type: "unavailable", reason: error.message }
	}
	if (isMachineStartPaused(error)) {
		return { type: "paused" }
	}
	return isMachineReplaced(error) ? { type: "refused", message: error.message } : undefined
}

export const answerProcessCall = async (
	call: ProcessCall,
	run: MachineScript,
	options: { readonly workingDirectory: string; readonly newId: () => string },
	signal: AbortSignal,
): Promise<ProcessAnswer> => {
	switch (call.type) {
		case "list":
			return {
				type: "list",
				processes: (await listProcesses(run, signal)).map(({ id, state, startedBy, command }) => ({
					id,
					command,
					startedBy: startedBy === "api" ? "api" : "agent",
					...stateOf(state),
				})),
			}
		case "start": {
			const id = options.newId()
			const refused = await startProcess(
				run,
				{
					id,
					cwd: call.cwd ?? options.workingDirectory,
					command: call.command,
					startedBy: "api",
					maxSeconds: call.maxSeconds,
				},
				signal,
			)
			return refused === undefined
				? { type: "started", id }
				: { type: "refused", message: `The process did not start: ${refused}` }
		}
		case "read": {
			const read = await readProcess(run, call.id, call.offset, signal)
			return read._tag === "Gone"
				? { type: "missing" }
				: {
						type: "output",
						text: read.text,
						next: read.next,
						size: read.size,
						...stateOf(read.state),
					}
		}
		case "stop":
			return (await stopProcess(run, call.id, signal)) === "missing"
				? { type: "missing" }
				: { type: "stopped" }
	}
}
