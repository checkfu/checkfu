import * as Effect from "effect/Effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"

const CALLS = "/tmp/checkfu-calls"
export const COMMAND_MARK = "CHECKFU_COMMAND=1"
const GRACE_SECONDS = 30
const NOT_STARTED = "0 0 not-started"

const COMMAND = `dir=$1; seconds=$2; bytes=$3; lines=$4; call=${CALLS}/$5; root=$6; signal=$7; has_stdin=$8; shift 8
mkdir -p ${CALLS}; [ -e "$call.stop" ] && { rm -f -- "$call.stop"; echo "${NOT_STARTED}" >&2; exit 143; }
[ "$dir" != "$root" ] || mkdir -p -- "$root" 2>/dev/null
work=$(mktemp -d); mkfifo "$work/in" "$work/out"
if [ "$has_stdin" = 1 ]; then cat >"$work/stdin"; stdin_src="$work/stdin"; else stdin_src=/dev/null; fi
dd if="$work/in" of="$work/out" bs=65536 2>"$work/total" & copier=$!
tail -c "$bytes" <"$work/out" >"$work/log" & keeper=$!
if [ "$signal" = KILL ]; then limit=--signal=KILL; else limit=--kill-after=5; fi
{ cd "$dir" && ${COMMAND_MARK} exec timeout --verbose "$limit" "$seconds" bash -c 'exec "$@" 2>&1' bash "$@" 2>"$work/deadline"; } >"$work/in" 2>&1 <"$stdin_src" &
pid=$!; echo "$pid" >"$call"
[ -e "$call.stop" ] && { kill -s "$signal" -- "-$pid" 2>/dev/null || kill -s "$signal" "$pid" 2>/dev/null; }
wait "$pid" 2>/dev/null; code=$?; rm -f -- "$call" "$call.stop"
for try in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$copier" 2>/dev/null || break; sleep 0.1; done
if kill -0 "$copier" 2>/dev/null; then kill -USR1 "$copier"; sleep 0.1; kill -TERM "$copier" 2>/dev/null; fi
wait "$copier" "$keeper" 2>/dev/null
total=$(sed -n '$s/ .*//p' "$work/total"); deadline=0
[ ! -s "$work/deadline" ] || deadline=1
printf '%s %s\\n' "\${total:-0}" "$deadline" >&2; tail -n "$lines" "$work/log"; rm -rf -- "$work"; exit "$code"`
const STOP = `mkdir -p ${CALLS}; call=${CALLS}/$1; signal=$2; : >"$call.stop"
pid=$(cat "$call" 2>/dev/null) || exit 0
kill -s "$signal" -- "-$pid" 2>/dev/null || kill -s "$signal" "$pid" 2>/dev/null; exit 0`

export const runMachineCommand = (
	sandbox: Sandbox,
	argv: ReadonlyArray<string>,
	settings: {
		readonly cwd: string
		readonly seconds: number
		readonly root: string
		readonly bytes: number
		readonly lines: number
		readonly env: Readonly<Record<string, string>>
		readonly stdin?: string
		readonly killImmediately?: true
	},
	signal?: AbortSignal,
) =>
	Effect.gen(function* () {
		const random = yield* SecureRandom.SecureRandom
		const name = yield* random.uuidV4()
		const context = yield* Effect.context<never>()
		if (signal?.aborted === true) {
			return { exitCode: 143, stdout: "", stderr: "0 0", dispatched: false }
		}
		const stopSignal = settings.killImmediately === true ? "KILL" : "TERM"
		const stop = (): void => {
			void Effect.runPromiseWith(context)(
				sandbox.exec(["bash", "-c", STOP, "bash", name, stopSignal], { timeout: 5000 }),
			).catch(() => undefined)
		}
		signal?.addEventListener("abort", stop, { once: true })
		const result = yield* Effect.ensuring(
			sandbox.exec(
				[
					"bash",
					"-c",
					COMMAND,
					"bash",
					settings.cwd,
					String(settings.seconds),
					String(settings.bytes),
					String(settings.lines),
					name,
					settings.root,
					stopSignal,
					settings.stdin === undefined ? "0" : "1",
					...argv,
				],
				{
					env: settings.env,
					timeout: (settings.seconds + GRACE_SECONDS) * 1000,
					...(settings.stdin === undefined ? {} : { stdin: settings.stdin }),
				},
			),
			Effect.sync(() => signal?.removeEventListener("abort", stop)),
		)
		return { ...result, dispatched: result.stderr.trimEnd() !== NOT_STARTED }
	}).pipe(Effect.provide(SecureRandom.layerWebCrypto))
