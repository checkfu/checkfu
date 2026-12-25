import * as Effect from "effect/Effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { TIMED_OUT } from "../Sandbox/Sandboxes.ts"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"

const AGENT_CALLS = "/tmp/checkfu-calls"
const INTERNAL_CALLS = "/run/checkfu-internal-calls"
const VALID_UNIX_USER = /^[a-z_][a-z0-9_-]*$/u
export const COMMAND_MARK = "CHECKFU_COMMAND=1"
const GRACE_SECONDS = 30
export const commandTimeoutMs = (seconds: number) => (seconds + GRACE_SECONDS) * 1000
const NOT_STARTED = "0 0 not-started"
const KILLED_EXIT_CODE = 137

const callsDirFor = (user: string | undefined): string => {
	if (user === undefined) {
		return INTERNAL_CALLS
	}
	if (!VALID_UNIX_USER.test(user)) {
		throw new RangeError(`Invalid machine command user: ${user}`)
	}
	return user === "agent" ? AGENT_CALLS : `/tmp/checkfu-calls-${user}`
}

// The output is kept as its first head bytes and its last tail bytes, with one line between
// them that says how much was left out. With marked streams, each stderr line starts with "stderr: ".
const commandScript = (calls: string): string =>
	`dir=$1; seconds=$2; head=$3; tail=$4; lines=$5; call=${calls}/$6; root=$7; signal=$8; has_stdin=$9; marked=\${10}; shift 10
mkdir -p -m 0700 ${calls}; [ -e "$call.stop" ] && { rm -f -- "$call.stop"; echo "${NOT_STARTED}" >&2; exit 143; }
[ "$dir" != "$root" ] || mkdir -p -- "$root" 2>/dev/null
work=$(mktemp -d); mkfifo "$work/in" "$work/out" "$work/h" "$work/n"
if [ "$has_stdin" = 1 ]; then cat >"$work/stdin"; stdin_src="$work/stdin"; else stdin_src=/dev/null; fi
dd if="$work/in" of="$work/out" bs=65536 2>"$work/total" & copier=$!
{ head -c "$head" >"$work/a"; cat >/dev/null; } <"$work/h" & header=$!
wc -l <"$work/n" >"$work/count" & counter=$!
tee "$work/h" "$work/n" <"$work/out" | tail -c "$tail" >"$work/b" & keeper=$!
if [ "$signal" = KILL ]; then limit=--signal=KILL; else limit=--kill-after=5; fi
if [ "$marked" = 1 ]; then streams='exec "$@" 2> >(exec sed -u "s/^/stderr: /")'; else streams='exec "$@" 2>&1'; fi
{ cd "$dir" && ${COMMAND_MARK} exec timeout --verbose "$limit" "$seconds" bash -c "$streams" bash "$@" 2>"$work/deadline"; } >"$work/in" 2>&1 <"$stdin_src" &
pid=$!; echo "$pid" >"$call"
[ -e "$call.stop" ] && { kill -s "$signal" -- "-$pid" 2>/dev/null || kill -s "$signal" "$pid" 2>/dev/null; }
wait "$pid" 2>/dev/null; code=$?; rm -f -- "$call" "$call.stop"
for try in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$copier" 2>/dev/null || break; sleep 0.1; done
if kill -0 "$copier" 2>/dev/null; then kill -USR1 "$copier"; sleep 0.1; kill -TERM "$copier" 2>/dev/null; fi
wait "$copier" "$keeper" "$header" "$counter" 2>/dev/null
total=$(sed -n '$s/ .*//p' "$work/total"); total=\${total:-0}; deadline=0
[ ! -s "$work/deadline" ] || deadline=1
kept_a=$(wc -c <"$work/a"); kept_b=$(wc -c <"$work/b")
if [ "$total" -le $((kept_a + kept_b)) ]; then tail -c +$((kept_a + kept_b - total + 1)) "$work/b" >>"$work/a"; : >"$work/b"; fi
if [ $(($(wc -l <"$work/a") + $(wc -l <"$work/b"))) -gt "$lines" ]; then
	if [ -s "$work/b" ]; then from="$work/b"; else from="$work/a"; fi
	tail -n $((lines / 2)) "$from" >"$work/b2"; head -n $((lines / 2)) "$work/a" >"$work/a2"; mv -f -- "$work/a2" "$work/a"; mv -f -- "$work/b2" "$work/b"
fi
left=$((total - $(cat "$work/a" "$work/b" | wc -c)))
printf '%s %s %s\\n' "$total" "$deadline" "$left" >&2; cat "$work/a"
if [ "$left" -gt 0 ]; then
	[ ! -s "$work/a" ] || [ -z "$(tail -c 1 "$work/a")" ] || echo
	printf '[%s bytes and about %s lines omitted]\\n' "$left" $(($(cat "$work/count" 2>/dev/null || echo 0) - $(cat "$work/a" "$work/b" | wc -l)))
fi
cat "$work/b"; rm -rf -- "$work"; exit "$code"`

/**
 * How a command ended, from the line the command script writes to stderr: its output's size,
 * whether its deadline stopped it, and how many bytes of output were left out.
 */
export const commandReport = (exitCode: number, stderr: string) => {
	const report = /^(\d+) ([01])(?: (\d+))?$/mu.exec(stderr.trimEnd())
	const deadline = report === null ? undefined : report[2] === "1"
	return {
		timedOut:
			(exitCode === TIMED_OUT && deadline !== false) ||
			(exitCode === KILLED_EXIT_CODE && deadline === true),
		cut: Number(report?.[3] ?? 0) > 0,
	}
}

const stopScript = (calls: string): string =>
	`mkdir -p -m 0700 ${calls}; call=${calls}/$1; signal=$2; : >"$call.stop"
pid=$(cat "$call" 2>/dev/null) || exit 0
kill -s "$signal" -- "-$pid" 2>/dev/null || kill -s "$signal" "$pid" 2>/dev/null; exit 0`

export const runMachineCommand = (
	sandbox: Sandbox,
	argv: ReadonlyArray<string>,
	settings: {
		readonly cwd: string
		readonly seconds: number
		readonly root: string
		/** The output kept from its start and from its end; what lies between is left out. */
		readonly headBytes: number
		readonly tailBytes: number
		readonly lines: number
		/** Each stderr line starts with "stderr: "; otherwise stderr is merged into stdout. */
		readonly markStderr: boolean
		readonly env: Readonly<Record<string, string>>
		readonly stdin?: string
		readonly killImmediately?: true
		readonly user?: string
	},
	signal?: AbortSignal,
) =>
	Effect.gen(function* () {
		const calls = callsDirFor(settings.user)
		const userOption = settings.user === undefined ? {} : { user: settings.user }
		const random = yield* SecureRandom.SecureRandom
		const name = yield* random.uuidV4()
		const context = yield* Effect.context<never>()
		if (signal?.aborted === true) {
			return { exitCode: 143, stdout: "", stderr: "0 0 0", dispatched: false }
		}
		const stopSignal = settings.killImmediately === true ? "KILL" : "TERM"
		const stop = (): void => {
			void Effect.runPromiseWith(context)(
				sandbox.exec(["bash", "-c", stopScript(calls), "bash", name, stopSignal], {
					timeout: 5000,
					...userOption,
				}),
			).catch(() => undefined)
		}
		signal?.addEventListener("abort", stop, { once: true })
		const result = yield* Effect.ensuring(
			sandbox.exec(
				[
					"bash",
					"-c",
					commandScript(calls),
					"bash",
					settings.cwd,
					String(settings.seconds),
					String(settings.headBytes),
					String(settings.tailBytes),
					String(settings.lines),
					name,
					settings.root,
					stopSignal,
					settings.stdin === undefined ? "0" : "1",
					settings.markStderr ? "1" : "0",
					...argv,
				],
				{
					env: settings.env,
					timeout: commandTimeoutMs(settings.seconds),
					...(settings.stdin === undefined ? {} : { stdin: settings.stdin }),
					...userOption,
				},
			),
			Effect.sync(() => signal?.removeEventListener("abort", stop)),
		)
		return { ...result, dispatched: result.stderr.trimEnd() !== NOT_STARTED }
	}).pipe(Effect.provide(SecureRandom.layerWebCrypto))
