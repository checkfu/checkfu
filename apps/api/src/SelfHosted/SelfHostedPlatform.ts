import type { ExecOptions, ExecResult, SandboxExec } from "alchemy/Sandbox"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import type { SandboxPlatform } from "../Sandbox/PlatformSandboxes.ts"
import { MAX_WORK_BODY_BYTES } from "@checkfu/sdk/Limits"
import { INLINE_WORK_BYTES } from "./WorkQueue.ts"
import type { WorkOutcome, WorkRequest } from "./WorkQueue.ts"

export class SelfHostedWorkFailed extends Data.TaggedError("SelfHostedWorkFailed")<{
	readonly message: string
}> {}

export type SubmitWork = (request: WorkRequest) => Effect.Effect<WorkOutcome>

export interface WorkBodyPort {
	readonly store: (bytes: Uint8Array) => Effect.Effect<string | null, SelfHostedWorkFailed>
	readonly take: (fileId: string) => Effect.Effect<Uint8Array | null, SelfHostedWorkFailed>
	readonly drop: (fileId: string) => Effect.Effect<void, SelfHostedWorkFailed>
}

const utf8 = new TextEncoder()
const text = new TextDecoder()

interface Input {
	readonly stdin_base64: string | null
	readonly stdin_file: string | null
}

const noInput: Input = { stdin_base64: null, stdin_file: null }

const failed = (message: string) => new SelfHostedWorkFailed({ message })

const inputOf = (bodies: WorkBodyPort, stdin: ExecOptions["stdin"]) => {
	if (stdin === undefined) {
		return Effect.succeed(noInput)
	}
	const bytes = typeof stdin === "string" ? utf8.encode(stdin) : stdin
	if (bytes.byteLength <= INLINE_WORK_BYTES) {
		return Effect.succeed<Input>({ stdin_base64: Base64.encode(bytes), stdin_file: null })
	}
	if (bytes.byteLength > MAX_WORK_BODY_BYTES) {
		return Effect.fail(
			failed(
				`Self-hosted runners take inputs of at most ${MAX_WORK_BODY_BYTES} bytes (this one is ${bytes.byteLength}).`,
			),
		)
	}
	const notStored = failed("The input could not be stored for the runner.")
	return bodies.store(bytes).pipe(
		Effect.mapError(() => notStored),
		Effect.flatMap((stdin_file) =>
			stdin_file === null
				? Effect.fail(notStored)
				: Effect.succeed<Input>({ stdin_base64: null, stdin_file }),
		),
	)
}

const answered = (bodies: WorkBodyPort) => (outcome: WorkOutcome) => {
	if (outcome._tag === "failed") {
		return Effect.fail(failed(outcome.message))
	}
	const { result } = outcome
	if ("error" in result) {
		return Effect.fail(failed(result.error))
	}
	if ("stdout" in result) {
		return Effect.succeed<ExecResult>({
			exitCode: result.exit_code,
			stdout: result.stdout,
			stderr: result.stderr,
		})
	}
	return bodies.take(result.stdout_file).pipe(
		Effect.mapError(() => failed("The runner's output could not be read.")),
		Effect.flatMap((bytes) =>
			bytes === null
				? Effect.fail(failed("The runner's output expired before it was read."))
				: Effect.succeed<ExecResult>({
						exitCode: result.exit_code,
						stdout: text.decode(bytes),
						stderr: result.stderr,
					}),
		),
	)
}

/** Hosts a session's machine may reach, or null for any public host. */
export type AllowedHosts = () => ReadonlyArray<string> | null

const lifecycle = (
	submit: SubmitWork,
	session: string,
	op: "start" | "remove",
	allowedHosts: AllowedHosts,
) =>
	Effect.flatMap(
		submit({
			session_id: session,
			op,
			argv: [],
			cwd: null,
			env: {},
			...noInput,
			allowed_hosts: allowedHosts(),
		}),
		(outcome) =>
			outcome._tag === "failed"
				? Effect.fail(failed(outcome.message))
				: "error" in outcome.result
					? Effect.fail(failed(outcome.result.error))
					: outcome.result.exit_code === 0
						? Effect.void
						: Effect.fail(
								failed(
									`The self-hosted runner could not ${op} the machine: ${outcome.result.stderr.trim()}`,
								),
							),
	)

export const selfHostedPlatform = (
	submit: SubmitWork,
	bodies: WorkBodyPort,
	allowedHosts: AllowedHosts,
): SandboxPlatform<SelfHostedWorkFailed> => ({
	open: (session) =>
		Effect.as(lifecycle(submit, session, "start", allowedHosts), {
			exec: (command, options: ExecOptions = {}) =>
				Effect.acquireUseRelease(
					inputOf(bodies, options.stdin),
					(input) =>
						Effect.flatMap(
							submit({
								session_id: session,
								op: "exec",
								argv: typeof command === "string" ? ["sh", "-c", command] : [...command],
								cwd: options.cwd ?? null,
								env: { ...options.env },
								...input,
								allowed_hosts: allowedHosts(),
							}),
							answered(bodies),
						),
					({ stdin_file }) =>
						stdin_file === null ? Effect.void : Effect.ignore(bodies.drop(stdin_file)),
				),
		} satisfies SandboxExec<SelfHostedWorkFailed>),
	remove: (session) => lifecycle(submit, session, "remove", allowedHosts),
})
