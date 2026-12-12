import * as Config from "effect/Config"
import * as Duration from "effect/Duration"
import type { ExecOptions, ExecResult } from "alchemy/Sandbox"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export class SandboxError extends Schema.TaggedError<
	SandboxError,
	{ readonly brand: unique symbol }
>()("SandboxError", { message: Schema.String }) {}

export type { ExecOptions, ExecResult } from "alchemy/Sandbox"

export interface SandboxExecOptions extends ExecOptions {
	readonly user?: string
}

export const TIMED_OUT = 124
/** Maximum single-turn execution timeout aligned with HarnessTurnTimeout / MAX_BASH_SECONDS (600s). */
export const SANDBOX_TURN_TIMEOUT_MS = 600_000

const VALID_UNIX_USER = /^[a-z_][a-z0-9_-]*$/u

export const sandboxCommand = (
	command: string | ReadonlyArray<string>,
	options?: SandboxExecOptions,
): ReadonlyArray<string> => {
	const args = typeof command === "string" ? ["sh", "-c", command] : command
	// Container runtimes may set their default HOME when the requested value is empty.
	const withHome =
		options?.env?.["HOME"] === ""
			? ["sh", "-c", 'export HOME=; exec "$@"', "command", ...args]
			: args
	if (options?.user === undefined) {
		return withHome
	}
	if (!VALID_UNIX_USER.test(options.user)) {
		throw new RangeError(`Invalid sandbox user: ${options.user}`)
	}
	return [
		"setpriv",
		`--reuid=${options.user}`,
		`--regid=${options.user}`,
		"--init-groups",
		"--no-new-privs",
		"--",
		...withHome,
	]
}

export const MACHINE_IDLE_ENV = "CHECKFU_MACHINE_IDLE"

export const machineIdle = Config.withDefault(
	Config.Duration(MACHINE_IDLE_ENV),
	Duration.minutes(10),
)

export interface Sandbox {
	readonly incarnation: string
	readonly exec: (
		command: string | ReadonlyArray<string>,
		options?: SandboxExecOptions,
	) => Effect.Effect<ExecResult, SandboxError>
	readonly readFile: (path: string) => Effect.Effect<Uint8Array, SandboxError>
	readonly readTextFile: (path: string) => Effect.Effect<string, SandboxError>
	readonly writeFile: (
		path: string,
		content: string | Uint8Array,
	) => Effect.Effect<void, SandboxError>
}

export class Sandboxes extends Context.Service<
	Sandboxes,
	{
		readonly open: (key: string) => Effect.Effect<Sandbox, SandboxError>
		readonly remove: (key: string) => Effect.Effect<void, SandboxError>
	}
>()("@checkfu/api/Sandboxes") {}
