import * as Data from "effect/Data"
import type * as Effect from "effect/Effect"

export class MachineFailed extends Data.TaggedError("MachineFailed")<{
	readonly message: string
}> {}

export interface Ran {
	readonly exitCode: number
	readonly stdout: Uint8Array
	readonly stderr: Uint8Array
	readonly stdoutTruncated?: boolean
	readonly stderrTruncated?: boolean
}

export interface MachineCommand {
	readonly argv: ReadonlyArray<string>
	readonly cwd: string | null
	readonly env: Readonly<Record<string, string>>
	readonly stdin: Uint8Array | undefined
}

export interface MachineLifecycle {
	readonly start: (session: string) => Effect.Effect<Ran, MachineFailed>
	readonly remove: (session: string) => Effect.Effect<Ran, MachineFailed>
	readonly removeAll: Effect.Effect<void, MachineFailed>
}

export interface MachineExecutor {
	readonly exec: (session: string, command: MachineCommand) => Effect.Effect<Ran, MachineFailed>
}

export type Machines = MachineLifecycle & MachineExecutor
