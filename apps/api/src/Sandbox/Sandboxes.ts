import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Duration from "effect/Duration"
import type { ExecOptions, ExecResult } from "alchemy/Sandbox"
import type { RunnerSilence } from "../SelfHosted/RunnerContact.ts"
import * as Context from "effect/Context"
import * as Predicate from "effect/Predicate"
import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { EnvironmentInstanceType, EnvironmentMachine } from "@checkfu/sdk/Schemas"

export class SandboxError extends Schema.TaggedError<
	SandboxError,
	{ readonly brand: unique symbol }
>()("SandboxError", { message: Schema.String }) {}

/**
 * A failed machine call as the model and the person read it: the error's own message, never its
 * class name or stack frames.
 */
export const sandboxFailure = (cause: Cause.Cause<unknown>): SandboxError => {
	const error = Cause.squash(cause)
	return new SandboxError({
		message:
			error instanceof Error
				? error.message
				: Predicate.hasProperty(error, "message") && typeof error.message === "string"
					? error.message
					: String(error),
	})
}

export type { ExecOptions, ExecResult } from "alchemy/Sandbox"

export interface SandboxExecOptions extends ExecOptions {
	readonly user?: string
}

/** The unprivileged user everything the model asks for runs as. */
export const AGENT_UNIX_USER = "agent"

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

export interface MachineSize {
	readonly instanceType: EnvironmentInstanceType
	readonly idleMs: number
}

export const machineSizeOf = (
	machine: EnvironmentMachine | undefined,
	idle: Duration.Duration,
): MachineSize => ({
	instanceType: machine?.instance_type ?? "standard-1",
	idleMs:
		machine?.idle_timeout_seconds === undefined
			? Duration.toMillis(idle)
			: machine.idle_timeout_seconds * 1000,
})

/** A prepared filesystem is valid only for its original machine image. Named by the published type of `saveLayerSnapshot`. @public */
export interface MachineSnapshot {
	readonly id: string
	readonly image: string
}

/** A clean machine for preparing a layer, or a session booting from one. */
export type MachineBoot =
	| { readonly type: "template" }
	| (MachineSnapshot & { readonly type: "restore"; readonly layer: string })

export interface Sandbox {
	readonly restoredLayer?: string
	/** The snapshot this machine could not start from, though it started without it. */
	readonly failedSnapshot?: string
	readonly snapshot?: () => Effect.Effect<MachineSnapshot, SandboxError>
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
		readonly open: (
			key: string,
			size?: MachineSize,
			boot?: MachineBoot,
		) => Effect.Effect<Sandbox, SandboxError>
		readonly remove: (key: string) => Effect.Effect<void, SandboxError>
		/** Whether that machine no longer runs, on a platform that can tell without starting one. */
		readonly gone?: (key: string, incarnation: string) => Effect.Effect<boolean, SandboxError>
		/** That the host of the machines, a self-hosted runner, no longer calls; null while it does. */
		readonly silence?: Effect.Effect<RunnerSilence | null>
	}
>()("@checkfu/api/Sandboxes") {}
