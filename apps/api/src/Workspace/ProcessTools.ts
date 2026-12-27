import * as Option from "effect/Option"
import {
	MAX_WAKING_PROCESSES,
	SESSION_STATE_DIRECTORY,
	SESSION_STATE_IGNORE,
} from "./WorkspacePolicy.ts"
import * as Schema from "effect/Schema"
import type { ResultTaker } from "../Session/ProcessWakeLimit.ts"
import { answered, failed } from "./ToolText.ts"
import type { WorkspaceTool, WorkspaceToolResult } from "./WorkspaceTools.ts"
import { toolParameters } from "./WorkspaceTools.ts"

/** Where a background process's output, input and exit code are kept; the folder is saved with /workspace. */
export const PROCESS_DIRECTORY = `${SESSION_STATE_DIRECTORY}/processes`
/** The longest `process_watch` waits in one call. */
export const MAX_PROCESS_WATCH_SECONDS = 600
const DEFAULT_PROCESS_WATCH_SECONDS = 60
const READ_BYTES = 48 * 1024
const WATCH_POLL_MS = 2000
const SCRIPT_SECONDS = 30

/** The background process tools, offered beside bash. */
export const PROCESS_TOOL_NAMES = [
	"process_start",
	"process_read",
	"process_write",
	"process_stop",
	"process_list",
	"process_watch",
] as const
/** The name of one background process tool. */
export type ProcessToolName = (typeof PROCESS_TOOL_NAMES)[number]

const processId = () =>
	Schema.String.check(Schema.isPattern(/^p[0-9a-f]{12}$/u)).annotate({
		description: "The process's ID, as process_start or process_list gave it.",
	})

/** The arguments of each background process tool. */
export const ProcessToolArguments = {
	process_start: Schema.Struct({
		command: Schema.String.check(Schema.isMinLength(1)).annotate({
			description: "The command, run with bash.",
		}),
		cwd: Schema.optionalKey(
			Schema.String.check(Schema.isMinLength(1)).annotate({
				description: "The directory to run in, /workspace when left out.",
			}),
		),
		wake_on_exit: Schema.optionalKey(
			Schema.Boolean.annotate({
				description:
					"Send the session a message when the command ends, which starts a turn if none is running. Set it for a long build or test run, then end your turn instead of waiting.",
			}),
		),
	}),
	process_read: Schema.Struct({
		process_id: processId(),
		offset: Schema.optionalKey(
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
				description:
					"Read from this byte of the output, as an earlier read named it; 0 when left out.",
			}),
		),
	}),
	process_write: Schema.Struct({
		process_id: processId(),
		input: Schema.String.check(Schema.isMinLength(1)).annotate({
			description: "Text written to the process's standard input; end a line with a newline.",
		}),
	}),
	process_stop: Schema.Struct({ process_id: processId() }),
	process_list: Schema.Struct({}),
	process_watch: Schema.Struct({
		process_id: processId(),
		offset: Schema.optionalKey(
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
				description:
					"Look at output from this byte on, 0 when left out, so a line printed before the watch began counts.",
			}),
		),
		pattern: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)).annotate({
			description: "A JavaScript regular expression one line of new output must match.",
		}),
		timeout_seconds: Schema.optionalKey(
			Schema.Int.check(
				Schema.isGreaterThanOrEqualTo(1),
				Schema.isLessThanOrEqualTo(MAX_PROCESS_WATCH_SECONDS),
			).annotate({
				description: `How long to watch, ${DEFAULT_PROCESS_WATCH_SECONDS} seconds when left out.`,
			}),
		),
	}),
} satisfies Record<ProcessToolName, Schema.Top>

const descriptions: Record<ProcessToolName, string> = {
	process_start: `Start a command in the background in the session's machine and return at once with its ID, so you can keep working while it runs, such as a development server, a watcher or a long build. Its output goes to ${PROCESS_DIRECTORY}/<id>.log. The machine stays awake while it runs.`,
	process_read:
		"Read a background process's output from a byte offset, and whether it still runs or how it exited. Returns the offset to read from next.",
	process_write: "Write text to a background process's standard input.",
	process_stop: "Stop a background process and the processes it started.",
	process_list:
		"List the background processes started in this machine, and the state and recent logs of environment services.",
	process_watch: `Wait until a background process prints a line that matches a pattern, or exits, or the timeout passes, at most ${MAX_PROCESS_WATCH_SECONDS} seconds. Returns the matched line and the output printed meanwhile.`,
}

/** The background process tool declarations. */
export const PROCESS_TOOL_DECLARATIONS: ReadonlyArray<WorkspaceTool> = PROCESS_TOOL_NAMES.map(
	(name) => ({
		name,
		description: descriptions[name],
		// An empty struct describes any value, so the tool without arguments states its object itself.
		parameters:
			name === "process_list"
				? { type: "object", properties: {}, additionalProperties: false }
				: toolParameters(ProcessToolArguments[name]),
	}),
)

/** Whether `name` is one of the background process tools. */
export const isProcessTool = (name: string): name is ProcessToolName =>
	PROCESS_TOOL_NAMES.some((tool) => tool === name)

const dir = PROCESS_DIRECTORY

const IGNORE_STATE = `[ -e "${SESSION_STATE_IGNORE.path}" ] || printf '%s' '${SESSION_STATE_IGNORE.content}' 2>/dev/null >"${SESSION_STATE_IGNORE.path}" || true`

// A process whose id cannot be kept could not be listed or stopped, so it does not stay.
const STOPPED_AT_START = "[stopped at its start]"

// setsid gives the process its own group, so the command that started it can end without it, and stop reaches
// what it started. Descriptor 3 holds the input pipe open, so the process sees no end of input until it stops.
// A process given a time limit is stopped by a watchdog in its own group, which leaves timeout's exit code. The
// watchdog outlives a command that ends sooner, to stop what that command left running.
const START = `set -e; exec 2>&1; id=$1; cwd=$2; cmd=$3; by=$4; max=$5; d=${dir}; mkdir -p "$d"; ${IGNORE_STATE}; cd "$cwd" 2>/dev/null || { echo "$cwd is not a directory"; exit 0; }
mkfifo "$d/$id.in"; printf '%s' "$cmd" >"$d/$id.cmd"; printf '%s' "$by" >"$d/$id.by"; : >"$d/$id.log"
setsid bash -c 'exec 3<>"$4"; if [ "$5" -gt 0 ]; then ( trap "" TERM; sleep "$5"; [ -s "$3" ] || echo 124 >"$3"; kill -TERM -- -$$; sleep 5; kill -KILL -- -$$ ) & fi; bash -c "$1" <&3 >"$2" 2>&1; echo $? >"$3"' _ "$cmd" "$d/$id.log" "$d/$id.exit" "$d/$id.in" "$max" </dev/null >/dev/null 2>&1 &
p=$!; echo "$p" >"$d/$id.pid" || { for try in 1 2; do kill -KILL -- "-$p" || kill -KILL "$p" || :; done 2>/dev/null; rm -f -- "$d/$id".* || :; echo "${STOPPED_AT_START}"; exit 0; }
echo started`

const stillRunning = (id: string): string => `[${id} still runs]`

// Runs a command as START does and waits for it. When the wait passes first, the command is left running as a
// background process. Its .pid file is written only then: until then the call that waits for it counts its time,
// and no other tool lists it. It reads no input, as a command of bash never did. The timer has its own group, so
// ending it leaves no sleep behind, and it repeats its signal, which a wait that is about to begin would miss.
// Files that cannot be made, or that the command removes, cost only the background: the command runs as bash runs
// it, its output is read through descriptor 3, and its exit code comes from the shell that ran it.
const WAIT_FOR_COMMAND = `id=$1; wait=$2; max=$3; cmd=$4; d=${dir}; f=$d/$id; p=; t=
{ mkdir -p "$d" && : >"$f.log" && printf '%s' "$cmd" >"$f.cmd" && printf agent >"$f.by"; } 2>/dev/null || { rm -f -- "$f.log" "$f.cmd" "$f.by"; exec bash -c "$cmd"; }
exec 3<"$f.log"
${IGNORE_STATE}
exec 2>/dev/null
quiet() { [ -z "$t" ] || kill -KILL -- "-$t" || kill -KILL "$t"; }
drop() { quiet; rm -f -- "$f.log" "$f.cmd" "$f.by" "$f.exit" "$f.pid"; }
trap 'p=\${p:-$!}; kill -TERM -- "-$p" || kill -TERM "$p"; { sleep 5; kill -KILL -- "-$p"; } </dev/null >/dev/null 3<&- & cat <&3; drop; exit 143' TERM
late=; trap 'late=1' USR1
marked='{ bash -c "$1"; code=$?; } 2> >(exec sed -u "s/^/stderr: /"); marker=$!; for try in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$marker" 2>/dev/null || break; sleep 0.1; done; exit "$code"'
setsid bash -c '
if [ "$4" -gt 0 ]; then
	(
		trap "" TERM
		cancel() { kill -KILL "$!"; wait "$!"; exit 0; }
		trap cancel USR1
		sleep "$4" & wait "$!"
		trap "" USR1
		[ -s "$3" ] || echo 124 >"$3"
		kill -TERM -- -$$; sleep 5; kill -KILL -- -$$
	) & guard=$!
fi
bash -c "$5" _ "$1" >"$2" 2>&1; code=$?
[ -s "$3" ] || echo "$code" >"$3"
[ -z "$guard" ] || kill -USR1 "$guard"
exit "$code"' _ "$cmd" "$f.log" "$f.exit" "$max" "$marked" </dev/null >/dev/null 3<&- &
p=$!
setsid bash -c 'sleep "$1"; while kill -USR1 "$2"; do sleep 0.5; done' _ "$wait" "$$" </dev/null >/dev/null 3<&- &
t=$!
while :; do
	while wait "$p"; code=$?; [ -z "$late" ] && kill -0 "$p"; do :; done
	{ [ -n "$late" ] && [ ! -s "$f.exit" ] && kill -0 "$p"; } || break
	if echo "$p" >"$f.pid"; then
		cat <&3; [ -z "$(tail -c 1 "$f.log")" ] || echo; echo "${stillRunning("$id")}"; quiet; exit 0
	fi
	quiet; t=; late=
done
if [ -n "$late" ]; then wait "$p"; again=$?; [ "$again" -eq 127 ] || code=$again; fi
ended=$(cat "$f.exit"); cat <&3; drop; exit "\${ended:-$code}"`

// A workspace restored in a new machine brings old .pid files, whose numbers other programs may have there.
const STATE = `alive() { kill -0 "$1" 2>/dev/null && { [ ! -r "/proc/$1/cmdline" ] || grep -qa "$2" "/proc/$1/cmdline"; }; }
state() { if [ ! -s "$d/$1.exit" ] && alive "$(cat "$d/$1.pid" 2>/dev/null)" "$1"; then echo running; elif [ -s "$d/$1.exit" ]; then echo "exited $(cat "$d/$1.exit")"; else echo ended; fi; }`

// A stopped process keeps only its .stopped mark, so a later call can say it was stopped.
const GONE = `[ -e "$d/$id.pid" ] || { if [ -e "$d/$id.stopped" ]; then echo stopped; else echo missing; fi; exit 0; }`

// The state is read before the size, so output of a process seen as ended is all there. A read ends before a
// character it would cut: a byte from 128 to 191 goes on with the UTF-8 character before it.
const READ = `d=${dir}; id=$1; offset=$2; ${GONE}
${STATE}
now=$(state "$id"); size=$(($(wc -c <"$d/$id.log"))); left=$((size - offset)); [ "$left" -ge 0 ] || left=0; [ "$left" -le ${READ_BYTES} ] || { left=${READ_BYTES}; for i in 1 2 3; do next=$(($(tail -c +$((offset + left + 1)) "$d/$id.log" | head -c 1 | od -An -tu1))); [ "$next" -ge 128 ] && [ "$next" -lt 192 ] || break; left=$((left - 1)); done; }
echo "$now $size $((offset < size ? offset + left : size))"; tail -c +$((offset + 1)) "$d/$id.log" | head -c "$left"`

const WRITE = `d=${dir}; id=$1; ${GONE}
${STATE}
[ "$(state "$id")" = running ] || { echo "not running"; exit 0; }
[ -p "$d/$id.in" ] || { echo "no input"; exit 0; }
printf '%s' "$2" >"$d/$id.in"; echo written`

// The pid can reach the caller before setsid creates the group. Send TERM once the group exists.
export const PROCESS_STOP_SCRIPT = `d=${dir}; id=$1; ${GONE}
pid=$(cat "$d/$id.pid"); date -r "$d/$id.pid" +%s >"$d/$id.stopped"
sent=
for i in 1 2 3 4 5 6 7 8 9 10; do
 if [ -z "$sent" ] && kill -TERM -- "-$pid" 2>/dev/null; then sent=1; fi
 kill -0 "$pid" 2>/dev/null || break
 sleep 0.5
done
kill -KILL -- "-$pid" 2>/dev/null || true; [ ! -s "$d/$id.exit" ] || touch -r "$d/$id.exit" "$d/$id.stopped"; rm -f -- "$d/$id.in" "$d/$id.pid" "$d/$id.log" "$d/$id.cmd" "$d/$id.by" "$d/$id.exit"; echo stopped`

const LIST = `d=${dir}; [ -d "$d" ] || exit 0
${STATE}
for p in "$d"/*.pid; do [ -e "$p" ] || continue; id=$(basename "$p" .pid); printf '%s\\t%s\\t%s\\t%s\\n' "$id" "$(state "$id")" "$(cat "$d/$id.by" 2>/dev/null || echo agent)" "$(head -c 200 "$d/$id.cmd" | tr '\\t\\n' '  ')"; done`

/**
 * Prints one line for each background process: whether it runs, and how many seconds ago it started and ended. One
 * that was killed ended with its last output, the last that is known of it.
 */
export const PROCESS_TIMES_SCRIPT = `d=${dir}; [ -d "$d" ] || exit 0
${STATE}
now=$(date +%s); ago() { echo $((now - $(date -r "$1" +%s))); }
for p in "$d"/*.pid; do [ -e "$p" ] || continue; id=$(basename "$p" .pid); case "$(state "$id")" in running) echo "running $(ago "$p") 0";; exited*) echo "ended $(ago "$p") $(ago "$d/$id.exit")";; *) echo "ended $(ago "$p") $(ago "$d/$id.log")";; esac; done
for p in "$d"/*.stopped; do [ -s "$p" ] || continue; echo "ended $((now - $(cat "$p"))) $(ago "$p")"; done; exit 0`

/** When one background process ran, in milliseconds since the epoch, up to now while it runs. */
export interface ProcessRan {
	readonly running: boolean
	readonly from: number
	readonly to: number
}

/** Reads what `PROCESS_TIMES_SCRIPT` printed, or undefined when it is something else. */
export const readProcessTimes = (
	output: string,
	now: number,
): ReadonlyArray<ProcessRan> | undefined => {
	const times: Array<ProcessRan> = []
	for (const line of output.split("\n").filter((line) => line !== "")) {
		const parsed = /^(running|ended) (-?\d+) (-?\d+)$/u.exec(line)
		if (parsed === null) {
			return undefined
		}
		times.push({
			running: parsed[1] === "running",
			from: now - Number(parsed[2]) * 1000,
			to: now - Number(parsed[3]) * 1000,
		})
	}
	return times
}

/** Runs a short script in the machine as the agent and returns its standard output. */
export type MachineScript = (
	script: string,
	args: ReadonlyArray<string>,
	options: { readonly cwd: string; readonly seconds: number },
	signal: AbortSignal,
) => Promise<{ readonly ok: boolean; readonly output: string }>

type Gone = "missing" | "stopped"

const goneAnswer = (id: string, gone: Gone) =>
	failed(
		gone === "stopped"
			? `${id} was stopped with process_stop, and its output went with it.`
			: `No background process ${id} was started in this machine. process_list names them.`,
	)

const goneOf = (output: string): Gone | undefined => {
	const first = output.trim().split("\n")[0]
	return first === "missing" || first === "stopped" ? first : undefined
}

/** Starts a command in the background; a refusal says why it did not start. */
export const startProcess = async (
	run: MachineScript,
	process: {
		readonly id: string
		readonly cwd: string
		readonly command: string
		readonly startedBy: "agent" | "api"
		/** Seconds after which it is stopped, 0 for no limit of its own. */
		readonly maxSeconds: number
	},
	signal: AbortSignal,
): Promise<string | undefined> => {
	const started = await run(
		START,
		[process.id, process.cwd, process.command, process.startedBy, String(process.maxSeconds)],
		{ cwd: "/", seconds: SCRIPT_SECONDS },
		signal,
	)
	const output = started.output.trim()
	if (output === "") {
		throw new Error(
			"The machine did not answer in time, so the process may be running. List the processes before you start it again.",
		)
	}
	if (output.endsWith(STOPPED_AT_START)) {
		return `The process started and was stopped at once, because its state could not be written: ${output.slice(0, -STOPPED_AT_START.length).trim()}`
	}
	return output.endsWith("started") ? undefined : `The process did not start: ${output}`
}

// Room for the machine to end the script that waits, after the wait itself.
const WAIT_MARGIN_SECONDS = 10

/** Whether the end of a process wakes the session: not of too many, nor when something takes the turn's result. */
export type WakeHold = "held" | "full" | ResultTaker

const TAKEN: Readonly<Record<ResultTaker, string>> = {
	automation: "an automation takes the result of this turn when the turn ends",
	parent: "the agent that started this subagent takes the result of this turn when the turn ends",
}

const LEFT_RUNNING: Readonly<Record<WakeHold, string>> = {
	held: "A message will tell you when it ends, so go on with other work or end your turn.",
	full: "Too many processes already wait to wake this session, so look at it with process_read.",
	automation: `No message will tell you when it ends, because ${TAKEN.automation}. Wait for it with process_watch.`,
	parent: `No message will tell you when it ends, because ${TAKEN.parent}. Wait for it with process_watch.`,
}

const NOT_WOKEN: Readonly<Record<Exclude<WakeHold, "held">, string>> = {
	full: `${MAX_WAKING_PROCESSES} processes already wait to wake this session. Start it without wake_on_exit, or stop one of them.`,
	automation: `Nothing wakes the session later, because ${TAKEN.automation}. Start it without wake_on_exit and wait for it with process_watch.`,
	parent: `Nothing wakes the session later, because ${TAKEN.parent}. Start it without wake_on_exit and wait for it with process_watch.`,
}

/**
 * Runs a command for at most `waitSeconds`, then leaves it running as the background process `id`.
 * `adopt` is told of a command left running, and says whether the session is woken when it ends.
 */
export const waitForCommand = async (
	command: {
		readonly id: string
		readonly text: string
		readonly waitSeconds: number
		/** Seconds after which it is stopped. */
		readonly maxSeconds: number
	},
	run: (argv: ReadonlyArray<string>, seconds: number) => Promise<WorkspaceToolResult>,
	adopt: () => Promise<WakeHold>,
): Promise<WorkspaceToolResult> => {
	const { id, waitSeconds, maxSeconds } = command
	const startedAt = Date.now()
	const result = await run(
		[
			"bash",
			"-c",
			WAIT_FOR_COMMAND,
			"bash",
			id,
			String(waitSeconds),
			String(maxSeconds),
			command.text,
		],
		waitSeconds + WAIT_MARGIN_SECONDS,
	)
	const [block] = result.content
	const mark = stillRunning(id)
	if (block?.type !== "text" || !block.text.endsWith(mark)) {
		return result
	}
	const elapsed = Math.round((Date.now() - startedAt) / 1000)
	const next = LEFT_RUNNING[await adopt()]
	return {
		...result,
		content: [
			{
				type: "text",
				text: `${block.text.slice(0, -mark.length)}[Still running after ${elapsed} seconds, now as background process ${id}. ${next} It is stopped after ${maxSeconds} seconds in all. The process tools read, watch and stop it.]`,
			},
		],
	}
}

/** Stops a background process and what it started, answering `missing` for an ID it does not know. */
export const stopProcess = async (
	run: MachineScript,
	id: string,
	signal: AbortSignal,
): Promise<Gone> => {
	const result = await run(PROCESS_STOP_SCRIPT, [id], { cwd: "/", seconds: SCRIPT_SECONDS }, signal)
	const gone = goneOf(result.output)
	if (!result.ok || gone === undefined) {
		throw new Error(`Could not confirm whether ${id} stopped. Check the process list.`)
	}
	return gone
}

export const listProcesses = async (run: MachineScript, signal: AbortSignal) => {
	const { ok, output } = await run(LIST, [], { cwd: "/", seconds: SCRIPT_SECONDS }, signal)
	if (!ok) {
		throw new Error("Could not list background processes. Try again.")
	}
	return output
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const [id = "", state = "", startedBy = "", command = ""] = line.split("\t")
			return { id, state, startedBy, command }
		})
}

export const readProcess = async (
	run: MachineScript,
	id: string,
	offset: number,
	signal: AbortSignal,
): Promise<
	| { readonly _tag: "Gone"; readonly gone: Gone }
	| {
			readonly _tag: "Read"
			readonly state: string
			readonly size: number
			readonly next: number
			readonly text: string
	  }
> => {
	const result = await run(
		READ,
		[id, String(offset)],
		{ cwd: "/", seconds: SCRIPT_SECONDS },
		signal,
	)
	const [head = "", ...rest] = result.output.split("\n")
	const gone = goneOf(head)
	if (result.ok && gone !== undefined) {
		return { _tag: "Gone", gone }
	}
	const parsed = /^(running|ended|exited \d+) (\d+) (\d+)$/u.exec(head)
	if (!result.ok || parsed === null) {
		throw new Error(`Could not read background process ${id}. Try again.`)
	}
	return {
		_tag: "Read",
		state: parsed[1] ?? "",
		size: Number(parsed[2]),
		next: Number(parsed[3]),
		text: rest.join("\n"),
	}
}

const decoders = {
	process_start: Schema.decodeUnknownOption(ProcessToolArguments.process_start),
	process_read: Schema.decodeUnknownOption(ProcessToolArguments.process_read),
	process_write: Schema.decodeUnknownOption(ProcessToolArguments.process_write),
	process_stop: Schema.decodeUnknownOption(ProcessToolArguments.process_stop),
	process_list: Schema.decodeUnknownOption(ProcessToolArguments.process_list),
	process_watch: Schema.decodeUnknownOption(ProcessToolArguments.process_watch),
}

const badArguments = (name: string) => failed(`The arguments of ${name} do not fit its parameters.`)

/** Runs one background process tool call. */
export const runProcessTool = async (
	name: ProcessToolName,
	args: unknown,
	run: MachineScript,
	options: {
		readonly workingDirectory: string
		readonly newId: () => string
		readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
		/** Holds a turn for a process's end. */
		readonly wake: (id: string, command: string) => Promise<WakeHold>
		/** The agent has seen that a process ended, so nothing need tell it. */
		readonly sawEnd: (id: string) => void
	},
	signal: AbortSignal,
): Promise<WorkspaceToolResult> => {
	switch (name) {
		case "process_start": {
			const decoded = Option.getOrUndefined(decoders.process_start(args))
			if (decoded === undefined) {
				return badArguments(name)
			}
			const id = options.newId()
			const wakes = decoded.wake_on_exit === true
			const hold = wakes ? await options.wake(id, decoded.command) : "held"
			if (hold !== "held") {
				return failed(NOT_WOKEN[hold])
			}
			const refused = await startProcess(
				run,
				{
					id,
					cwd: decoded.cwd ?? options.workingDirectory,
					command: decoded.command,
					startedBy: "agent",
					maxSeconds: 0,
				},
				signal,
			)
			if (refused !== undefined) {
				options.sawEnd(id)
				return failed(refused)
			}
			return answered(
				`Started background process ${id}. Its output goes to ${PROCESS_DIRECTORY}/${id}.log; read it with process_read, wait for a line with process_watch.${wakes ? " A message will tell you when it ends, so you may end your turn." : ""}`,
			)
		}
		case "process_read": {
			const decoded = Option.getOrUndefined(decoders.process_read(args))
			if (decoded === undefined) {
				return badArguments(name)
			}
			const offset = decoded.offset ?? 0
			const read = await readProcess(run, decoded.process_id, offset, signal)
			if (read._tag === "Gone") {
				return goneAnswer(decoded.process_id, read.gone)
			}
			if (read.state !== "running") {
				options.sawEnd(decoded.process_id)
			}
			return answered(
				[
					`${decoded.process_id}: ${read.state}. Output ${offset} to ${read.next} of ${read.size} bytes; read from offset ${read.next} next.`,
					read.text,
				].join("\n"),
			)
		}
		case "process_write": {
			const decoded = Option.getOrUndefined(decoders.process_write(args))
			if (decoded === undefined) {
				return badArguments(name)
			}
			const written = await run(
				WRITE,
				[decoded.process_id, decoded.input],
				{ cwd: "/", seconds: SCRIPT_SECONDS },
				signal,
			)
			if (!written.ok) {
				return failed(
					`Could not confirm whether ${decoded.process_id} received the input. Read its output before writing again.`,
				)
			}
			const outcome = written.output.trim()
			const gone = goneOf(outcome)
			if (outcome === "written") {
				return answered(`Wrote ${decoded.input.length} characters to ${decoded.process_id}.`)
			}
			if (outcome === "no input") {
				return failed(
					`${decoded.process_id} was started by bash and reads no input. Start it with process_start to write to it.`,
				)
			}
			return gone === undefined
				? failed(`${decoded.process_id} is not running.`)
				: goneAnswer(decoded.process_id, gone)
		}
		case "process_stop": {
			const decoded = Option.getOrUndefined(decoders.process_stop(args))
			if (decoded === undefined) {
				return badArguments(name)
			}
			if ((await stopProcess(run, decoded.process_id, signal)) === "missing") {
				return goneAnswer(decoded.process_id, "missing")
			}
			options.sawEnd(decoded.process_id)
			return answered(`Stopped ${decoded.process_id}.`)
		}
		case "process_list": {
			if (Option.isNone(decoders.process_list(args))) {
				return badArguments(name)
			}
			const processes = await listProcesses(run, signal)
			return answered(
				processes.length === 0
					? "No background processes were started in this machine."
					: processes
							.map(({ id, state, startedBy, command }) =>
								[id, state, ...(startedBy === "api" ? ["started by the user"] : []), command].join(
									" | ",
								),
							)
							.join("\n"),
			)
		}
		case "process_watch": {
			const decoded = Option.getOrUndefined(decoders.process_watch(args))
			if (decoded === undefined) {
				return badArguments(name)
			}
			let pattern: RegExp
			try {
				pattern = new RegExp(decoded.pattern, "u")
			} catch {
				return failed(
					`The pattern ${decoded.pattern} is not a valid JavaScript regular expression. Escape only characters with a meaning in one, and write \\d or [0-9] for a digit.`,
				)
			}
			const from = decoded.offset ?? 0
			let offset = from
			let seen = ""
			let lastLine = ""
			const deadline =
				Date.now() + (decoded.timeout_seconds ?? DEFAULT_PROCESS_WATCH_SECONDS) * 1000
			for (;;) {
				const read = await readProcess(run, decoded.process_id, offset, signal)
				if (read._tag === "Gone") {
					return goneAnswer(decoded.process_id, read.gone)
				}
				const allRead = read.next >= read.size
				const ended = allRead && read.state !== "running"
				const resumeBefore = (suffix: string) => read.next - new TextEncoder().encode(suffix).length
				let start = 0
				while (start < read.text.length || (ended && lastLine !== "")) {
					const newline = read.text.indexOf("\n", start)
					if (newline < 0 && !ended) {
						break
					}
					const line = lastLine + read.text.slice(start, newline < 0 ? undefined : newline)
					lastLine = ""
					start = newline < 0 ? read.text.length : newline + 1
					if (pattern.test(line)) {
						const next = resumeBefore(read.text.slice(start))
						const throughMatch = (seen + read.text.slice(0, start)).slice(-READ_BYTES)
						return answered(
							`${decoded.process_id} printed a matching line: ${line}\nRead or watch on from offset ${next}.\nOutput since the watch began (from offset ${from}):\n${throughMatch}`,
						)
					}
				}
				lastLine += read.text.slice(start)
				offset = read.next
				seen = (seen + read.text).slice(-READ_BYTES)
				if (ended) {
					options.sawEnd(decoded.process_id)
					return answered(
						`${decoded.process_id} ${read.state} before printing a matching line.\nOutput since the watch began (from offset ${from}):\n${seen}`,
					)
				}
				if (Date.now() >= deadline || signal.aborted) {
					return answered(
						`No matching line yet; ${decoded.process_id} ${read.state === "running" ? "still runs" : read.state}. Read on from offset ${resumeBefore(lastLine)}.\nOutput since the watch began (from offset ${from}):\n${seen}`,
					)
				}
				if (allRead) {
					await options.sleep(WATCH_POLL_MS, signal)
				}
			}
		}
	}
}
