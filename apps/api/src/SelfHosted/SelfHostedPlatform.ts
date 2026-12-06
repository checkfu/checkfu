import type { ExecOptions, ExecResult, SandboxExec } from "alchemy/Sandbox"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import type { SandboxPlatform } from "../Sandbox/PlatformSandboxes.ts"
import { INLINE_WORK_BYTES } from "./WorkQueue.ts"
import type { WorkOutcome, WorkRequest } from "./WorkQueue.ts"

export class SelfHostedWorkFailed extends Data.TaggedError("SelfHostedWorkFailed")<{
	readonly message: string
}> {}

export type SubmitWork = (request: WorkRequest) => Effect.Effect<WorkOutcome>

const utf8 = new TextEncoder()

const stdinOf = (stdin: ExecOptions["stdin"]) => {
	if (stdin === undefined) {
		return Effect.succeed(null)
	}
	const bytes = typeof stdin === "string" ? utf8.encode(stdin) : stdin
	return bytes.byteLength > INLINE_WORK_BYTES
		? Effect.fail(
				new SelfHostedWorkFailed({
					message: `Self-hosted runners do not take inputs over 1 MiB yet (this one is ${bytes.byteLength} bytes).`,
				}),
			)
		: Effect.succeed(Base64.encode(bytes))
}

const answered = (outcome: WorkOutcome) =>
	outcome._tag === "failed"
		? Effect.fail(new SelfHostedWorkFailed({ message: outcome.message }))
		: "error" in outcome.result
			? Effect.fail(new SelfHostedWorkFailed({ message: outcome.result.error }))
			: Effect.succeed<ExecResult>({
					exitCode: outcome.result.exit_code,
					stdout: outcome.result.stdout,
					stderr: outcome.result.stderr,
				})

const lifecycle = (submit: SubmitWork, session: string, op: "start" | "remove") =>
	Effect.flatMap(
		submit({ session_id: session, op, argv: [], cwd: null, env: {}, stdin_base64: null }),
		(outcome) =>
			Effect.flatMap(answered(outcome), (result) =>
				result.exitCode === 0
					? Effect.void
					: Effect.fail(
							new SelfHostedWorkFailed({
								message: `The runner could not ${op} the machine: ${result.stderr.trim()}`,
							}),
						),
			),
	)

export const selfHostedPlatform = (submit: SubmitWork): SandboxPlatform<SelfHostedWorkFailed> => ({
	open: (session) =>
		Effect.as(lifecycle(submit, session, "start"), {
			exec: (command, options: ExecOptions = {}) =>
				Effect.flatMap(stdinOf(options.stdin), (stdin_base64) =>
					Effect.flatMap(
						submit({
							session_id: session,
							op: "exec",
							argv: typeof command === "string" ? ["sh", "-c", command] : [...command],
							cwd: options.cwd ?? null,
							env: { ...options.env },
							stdin_base64,
						}),
						answered,
					),
				),
		} satisfies SandboxExec<SelfHostedWorkFailed>),
	remove: (session) => lifecycle(submit, session, "remove"),
})
