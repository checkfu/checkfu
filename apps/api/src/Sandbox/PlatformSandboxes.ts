import { MACHINE_ID_ENV } from "@checkfu/pi/machine-entrypoint"
import { RuntimeContext } from "alchemy/RuntimeContext"
import type { SandboxExec } from "alchemy/Sandbox"
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { SandboxError, Sandboxes, TIMED_OUT, sandboxCommand, sandboxFailure } from "./Sandboxes.ts"
import { WRITE_FILE } from "./WriteFile.ts"
import type { ExecOptions, ExecResult, Sandbox } from "./Sandboxes.ts"

export interface SandboxPlatform<E> {
	readonly open: (key: string) => Effect.Effect<SandboxExec<E>, E, RuntimeContext>
	readonly remove: (key: string) => Effect.Effect<unknown, E, RuntimeContext>
}

const READ_MARKER = String.raw`read_marker() {
	[ -f "$1" ] && [ ! -L "$1" ] || return 1
	[ "$(stat -c %s -- "$1" 2>/dev/null)" = 32 ] || return 1
	found=
	extra=
	{
		IFS= read -r found || :
		if IFS= read -r extra || [ -n "$extra" ]; then return 1; fi
		[ "${"${#found}"}" -eq 32 ]
	} 2>/dev/null < "$1"
}`

const MARK = String.raw`${READ_MARKER}
root="$HOME"
[ -n "$root" ] || root=/tmp
case "$root" in
	/*) ;;
	*) root="$(pwd -P)/$root" ;;
esac
f="$root/.checkfu/incarnation"
[ -z "$${MACHINE_ID_ENV}" ] || f="$f-$${MACHINE_ID_ENV}"
if [ ! -s "$f" ]; then
	mkdir -p "$(dirname "$f")" || exit 1
	t="$f.$$"
	od -An -N16 -tx1 /dev/urandom | tr -d ' \n' > "$t" || exit 1
	ln "$t" "$f" 2>/dev/null
	rm -f "$t"
fi
read_marker "$f" || exit 1
printf '%s\n%s' "$found" "$f"`

const STALE_EXIT = 199
const STALE = "checkfu: this handle's machine was replaced"

const GUARD = String.raw`${READ_MARKER}
if ! read_marker "$2" || [ "$found" != "$1" ]; then
	echo "${STALE}" >&2
	exit ${STALE_EXIT}
fi
shift 2
exec "$@"`

const READ_FILE = String.raw`[ -f "$1" ] || { echo "Not a regular file: $1" >&2; exit 1; }
exec base64 < "$1"`

const GRACE = Duration.seconds(10)

const succeeded = (result: ExecResult) =>
	result.exitCode === 0
		? Effect.succeed(result.stdout)
		: Effect.fail(new SandboxError({ message: result.stderr.trim() }))

const timed = (command: ReadonlyArray<string>, timeout: Duration.Duration | undefined) =>
	timeout === undefined
		? command
		: ["timeout", "-k", "2", String(Duration.toMillis(timeout) / 1000), ...command]

const fromBase64 = (text: string): Uint8Array =>
	Uint8Array.from(atob(text.replaceAll(/\s/gu, "")), (char) => char.charCodeAt(0))

export const makePlatformSandboxes = <E, R>(
	platform: Effect.Effect<SandboxPlatform<E>, never, R>,
): Effect.Effect<Sandboxes["Service"], never, R | RuntimeContext> =>
	Effect.gen(function* () {
		const { open, remove } = yield* platform
		const runtime = yield* RuntimeContext
		const asked = <A>(call: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A, SandboxError> =>
			Effect.catchCause(Effect.provideService(call, RuntimeContext, runtime), (cause) =>
				Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(sandboxFailure(cause)),
			)

		const sandboxOf = (handle: SandboxExec<E>, incarnation: string, marker: string): Sandbox => {
			const run = (command: ReadonlyArray<string>, options: ExecOptions = {}) => {
				const timeout =
					options.timeout === undefined ? undefined : Duration.fromInputUnsafe(options.timeout)
				const ran = asked(
					handle.exec(
						["sh", "-c", GUARD, "guard", incarnation, marker, ...timed(command, timeout)],
						{
							...(options.cwd === undefined ? {} : { cwd: options.cwd }),
							...(options.env === undefined ? {} : { env: options.env }),
							...(options.stdin === undefined ? {} : { stdin: options.stdin }),
						},
					),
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
				Effect.map(Effect.flatMap(run(["sh", "-c", READ_FILE, "sh", path]), succeeded), fromBase64)
			return {
				incarnation,
				exec: (command, options) => run(sandboxCommand(command, options), options),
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
					const split = marked.stdout.indexOf("\n")
					const incarnation = marked.stdout.slice(0, split)
					const marker = marked.stdout.slice(split + 1)
					if (
						marked.exitCode !== 0 ||
						split < 0 ||
						!/^[0-9a-f]{32}$/u.test(incarnation) ||
						!marker.startsWith("/")
					) {
						return yield* new SandboxError({
							message: `The machine could not be marked: ${marked.stderr.trim()}`,
						})
					}
					return sandboxOf(handle, incarnation, marker)
				}),
			remove: (key) => Effect.asVoid(asked(remove(key))),
		}
	})

export const layerPlatform = <E, R>(
	platform: Effect.Effect<SandboxPlatform<E>, never, R>,
): Layer.Layer<Sandboxes, never, R | RuntimeContext> =>
	Layer.effect(Sandboxes, makePlatformSandboxes(platform))
