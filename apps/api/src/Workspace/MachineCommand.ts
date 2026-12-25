import { MEMORY_DIRECTORIES } from "@checkfu/pi/machine-entrypoint"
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
const NO_ROOM =
	"The command was not run: the machine has no room left, neither on its disk nor in memory. Stop background processes that use memory, then try again."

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
// On a full disk that output is kept in memory, so a command that deletes files still runs. Its
// input is then read as it comes, and its process id is kept beside the output for the stop script.
const commandScript = (calls: string): string =>
	`dir=$1; seconds=$2; head=$3; tail=$4; lines=$5; call=${calls}/$6; root=$7; signal=$8; has_stdin=$9; marked=\${10}; name=$6; shift 10
mkdir -p -m 0700 ${calls}; [ -e "$call.stop" ] && { rm -f -- "$call.stop"; echo "${NOT_STARTED}" >&2; exit 143; }
[ "$dir" != "$root" ] || mkdir -p -- "$root" 2>/dev/null
room() { work=$(mktemp -d "$@" 2>/dev/null) || return 1; head -c $((2 * (head + tail) + 16384)) /dev/zero 2>/dev/null >"$work/a" && return; rm -rf -- "$work"; work=; return 1; }
no_room() { [ -z "$work" ] || rm -rf -- "$work"; echo "${NO_ROOM}"; echo "0 0 0" >&2; exit 1; }
full=
room || { full=" full"; for memory in ${MEMORY_DIRECTORIES.join(" ")}; do room -p "$memory" "checkfu-$name.XXXXXX" && break; done; }
[ -n "$work" ] || no_room
mkfifo "$work/in" "$work/out" "$work/h" "$work/n"
if [ "$has_stdin" != 1 ]; then exec 5</dev/null
elif [ -n "$full" ]; then exec 5<&0
elif cat 2>/dev/null >"$work/stdin"; then exec 5<"$work/stdin"
else no_room; fi
dd if="$work/in" of="$work/out" bs=65536 2>"$work/total" & copier=$!
{ head -c "$head" >"$work/a"; cat >/dev/null; } <"$work/h" & header=$!
wc -l <"$work/n" >"$work/count" & counter=$!
tee "$work/h" "$work/n" <"$work/out" | tail -c "$tail" >"$work/b" & keeper=$!
if [ "$signal" = KILL ]; then limit=--signal=KILL; else limit=--kill-after=5; fi
if [ "$marked" = 1 ]; then streams='exec "$@" 2> >(exec sed -u "s/^/stderr: /")'; else streams='exec "$@" 2>&1'; fi
{ cd "$dir" && ${COMMAND_MARK} exec timeout --verbose "$limit" "$seconds" bash -c "$streams" bash "$@" 2>"$work/deadline"; } >"$work/in" 2>&1 <&5 5<&- &
pid=$!; exec 5<&-; { echo "$pid" >"$call"; } 2>/dev/null; [ -z "$full" ] || echo "$pid" >"$work/pid"
[ -e "$call.stop" ] && { kill -s "$signal" -- "-$pid" 2>/dev/null || kill -s "$signal" "$pid" 2>/dev/null; }
wait "$pid" 2>/dev/null; code=$?; rm -f -- "$call" "$call.stop" "$work/pid"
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
kept=$work; if room; then rm -rf -- "$work"; full=; else full=" full"; fi; work=$kept
printf '%s %s %s%s\\n' "$total" "$deadline" "$left" "$full" >&2; cat "$work/a"
if [ "$left" -gt 0 ]; then
	[ ! -s "$work/a" ] || [ -z "$(tail -c 1 "$work/a")" ] || echo
	printf '[%s bytes and about %s lines omitted]\\n' "$left" $(($(cat "$work/count" 2>/dev/null || echo 0) - $(cat "$work/a" "$work/b" | wc -l)))
fi
cat "$work/b"; rm -rf -- "$work"; exit "$code"`

/**
 * How a command ended, from the line the command script writes to stderr: its output's size,
 * whether its deadline stopped it, how many bytes of output were left out, and whether /tmp had no
 * room left after it. Without that line the script did not end, and stderr says why.
 */
export const commandReport = (exitCode: number, stderr: string) => {
	const report = /^(\d+) ([01])(?: (\d+)( full)?)?$/mu.exec(stderr.trimEnd())
	const deadline = report === null ? undefined : report[2] === "1"
	return {
		timedOut:
			(exitCode === TIMED_OUT && deadline !== false) ||
			(exitCode === KILLED_EXIT_CODE && deadline === true),
		killed: exitCode === KILLED_EXIT_CODE && deadline === false,
		diskFull: report?.[4] !== undefined,
		problem: report === null ? stderr.trim() : "",
		cut: Number(report?.[3] ?? 0) > 0,
	}
}

const stopScript = (calls: string): string =>
	`mkdir -p -m 0700 ${calls}; call=${calls}/$1; signal=$2; : >"$call.stop"
pid=
for file in "$call" ${MEMORY_DIRECTORIES.map((memory) => `${memory}/checkfu-"$1".*/pid`).join(" ")}; do [ -O "$file" ] && pid=$(cat "$file" 2>/dev/null) && [ -n "$pid" ] && break; done
[ -n "$pid" ] || exit 0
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
