import { RuntimeContext } from "alchemy/RuntimeContext"
import type { SandboxExec } from "alchemy/Sandbox"
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { SandboxError, Sandboxes, TIMED_OUT } from "./Sandboxes.ts"
import { WRITE_FILE } from "./WriteFile.ts"
import type { ExecOptions, ExecResult, Sandbox } from "./Sandboxes.ts"

export interface SandboxPlatform<E> {
	readonly open: (key: string) => Effect.Effect<SandboxExec<E>, E, RuntimeContext>
	readonly remove: (key: string) => Effect.Effect<unknown, E, RuntimeContext>
}

const MARKER = String.raw`[ -n "$HOME" ] || HOME=/tmp
f="$HOME/.checkfu/incarnation"`

const MARK = String.raw`${MARKER}
if [ ! -s "$f" ]; then
	mkdir -p "$(dirname "$f")" || exit 1
	t="$f.$$"
	od -An -N16 -tx1 /dev/urandom | tr -d ' \n' > "$t" || exit 1
	ln "$t" "$f" 2>/dev/null
	rm -f "$t"
fi
cat "$f"`

const STALE_EXIT = 199
const STALE = "checkfu: this handle's machine was replaced"

const GUARD = String.raw`${MARKER}
[ "$(cat "$f" 2>/dev/null)" = "$1" ] || { echo "${STALE}" >&2; exit ${STALE_EXIT}; }
shift
exec "$@"`

const READ_FILE = String.raw`[ -f "$1" ] || { echo "Not a regular file: $1" >&2; exit 1; }
exec base64 < "$1"`

const GRACE = Duration.seconds(10)

const succeeded = (result: ExecResult) =>
	result.exitCode === 0
		? Effect.succeed(result.stdout)
		: Effect.fail(new SandboxError({ message: result.stderr.trim() }))

const argv = (command: string | ReadonlyArray<string>): ReadonlyArray<string> =>
	typeof command === "string" ? ["sh", "-c", command] : command

const timed = (command: ReadonlyArray<string>, timeout: Duration.Duration | undefined) =>
	timeout === undefined
		? command
		: ["timeout", "-k", "2", String(Duration.toMillis(timeout) / 1000), ...command]

const fromBase64 = (text: string): Uint8Array =>
	Uint8Array.from(atob(text.replaceAll(/\s/gu, "")), (char) => char.charCodeAt(0))

export const layerPlatform = <E, R>(
	platform: Effect.Effect<SandboxPlatform<E>, never, R>,
): Layer.Layer<Sandboxes, never, R | RuntimeContext> =>
	Layer.effect(
		Sandboxes,
		Effect.gen(function* () {
			const { open, remove } = yield* platform
			const runtime = yield* RuntimeContext
			const asked = <A>(
				call: Effect.Effect<A, E, RuntimeContext>,
			): Effect.Effect<A, SandboxError> =>
				Effect.catchCause(Effect.provideService(call, RuntimeContext, runtime), (cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.fail(new SandboxError({ message: Cause.pretty(cause) })),
				)

			const sandboxOf = (handle: SandboxExec<E>, incarnation: string): Sandbox => {
				const run = (command: ReadonlyArray<string>, options: ExecOptions = {}) => {
					const timeout =
						options.timeout === undefined ? undefined : Duration.fromInputUnsafe(options.timeout)
					const ran = asked(
						handle.exec(["sh", "-c", GUARD, "guard", incarnation, ...timed(command, timeout)], {
							...(options.cwd === undefined ? {} : { cwd: options.cwd }),
							...(options.env === undefined ? {} : { env: options.env }),
							...(options.stdin === undefined ? {} : { stdin: options.stdin }),
						}),
					)
					const bounded =
						timeout === undefined
							? ran
							: Effect.map(
									Effect.timeoutOption(ran, Duration.sum(timeout, GRACE)),
									Option.getOrElse((): ExecResult => ({
										exitCode: TIMED_OUT,
										stdout: "",
										stderr: `Timed out after ${Duration.format(timeout)}.`,
									})),
								)
					return Effect.filterOrFail(
						bounded,
						(result) => result.exitCode !== STALE_EXIT || result.stderr !== `${STALE}\n`,
						() => new SandboxError({ message: STALE }),
					)
				}
				const readFile = (path: string) =>
					Effect.map(
						Effect.flatMap(run(["sh", "-c", READ_FILE, "sh", path]), succeeded),
						fromBase64,
					)
				return {
					incarnation,
					exec: (command, options) => run(argv(command), options),
					readFile,
					readTextFile: (path) =>
						Effect.map(readFile(path), (bytes) => new TextDecoder().decode(bytes)),
					writeFile: (path, content) =>
						Effect.asVoid(
							Effect.flatMap(
								run(["sh", "-c", WRITE_FILE, "sh", path], { stdin: content }),
								succeeded,
							),
						),
				}
			}

			return {
				open: (key) =>
					Effect.gen(function* () {
						const handle = yield* asked(open(key))
						const marked = yield* asked(handle.exec(["sh", "-c", MARK]))
						if (marked.exitCode !== 0 || marked.stdout.trim() === "") {
							return yield* new SandboxError({
								message: `The machine could not be marked: ${marked.stderr.trim()}`,
							})
						}
						return sandboxOf(handle, marked.stdout.trim())
					}),
				remove: (key) => Effect.asVoid(asked(remove(key))),
			}
		}),
	)
