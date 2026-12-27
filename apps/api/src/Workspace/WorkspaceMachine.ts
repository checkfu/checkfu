import {
	MachineLifecycle,
	initialMachine,
	machineNoticeRead,
	machineSlept,
	machineStartFailed,
	machineStartRequested,
	machineStarted,
} from "@checkfu/domain/Workspace"
import { DEFAULT_VERIFY_SECONDS, verifyOutputExcerpt } from "@checkfu/pi/session-protocol"
import type { RunVerification, RunVerifyStep } from "@checkfu/pi/session-protocol"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { startServices, readServices } from "./MachineServices.ts"
import type { EnvironmentConfig, AgentGitIdentity } from "@checkfu/sdk/Schemas"
import { AGENT_UNIX_USER } from "../Sandbox/Sandboxes.ts"
import type { Sandbox, Sandboxes } from "../Sandbox/Sandboxes.ts"
import { asMachineSetup, currentTurnSignal, noteMachineSetup } from "./CallSignal.ts"
import {
	COMMAND_MARK,
	commandReport,
	commandTimeoutMs,
	runMachineCommand,
} from "./MachineCommand.ts"
import {
	AGENT_PACKAGE_ENV,
	hasSetup,
	runSetup,
	setupNotice,
	setupPlanDigest,
} from "./MachineSetup.ts"
import type { MachineSetupPlan, SetupOutcome } from "./MachineSetup.ts"
import type { ProcessRan } from "./ProcessTools.ts"
import type { InSandbox, SandboxCallOptions } from "./SandboxMount.ts"
import { inPieces } from "./RepoWorkspaceDisk.ts"
import type { Archive, WorkspaceCheckpointStore } from "./RepoWorkspaceDisk.ts"
import { failedDepRestore, tooLargeToSave } from "./WorkspaceAgentBridge.ts"
import type { WorkspaceAgentClient } from "./WorkspaceAgentBridge.ts"
import { DEFAULT_GIT_IDENTITY, gitEnvironment } from "./WorkspacePolicy.ts"
import { COMMAND_HEAD_BYTES, COMMAND_OUTPUT_LINES, COMMAND_TAIL_BYTES } from "./WorkspaceTools.ts"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"

const run = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> =>
	Effect.runPromise(effect, signal === undefined ? undefined : { signal })

export interface StoredFiles {
	readonly readdir: (path: string) => Promise<
		ReadonlyArray<{
			readonly name: string
			readonly isDirectory: boolean
			readonly isSymbolicLink: boolean
		}>
	>
	readonly lstat: (path: string) => Promise<{
		readonly mode: number
		readonly size: number
		readonly mtime: number
		readonly isDirectory: boolean
		readonly isSymbolicLink: boolean
	}>
	readonly readlink: (path: string) => Promise<string>
	readonly readFile: (path: string) => Promise<ReadableStream<Uint8Array>>
}

export async function* packDirectories(
	files: StoredFiles,
	directories: ReadonlyArray<string>,
): AsyncGenerator<Uint8Array> {
	const { createTarPacker } = await import("modern-tar")
	const { readable, controller } = createTarPacker()
	const producer = new AbortController()
	const { signal } = producer
	const entry = async (
		at: string,
		name: string,
		directory: boolean,
		link: boolean,
	): Promise<void> => {
		signal.throwIfAborted()
		const stat = await files.lstat(at)
		signal.throwIfAborted()
		const header = { name, mode: stat.mode & 0o7777, mtime: new Date(stat.mtime) }
		if (link) {
			const linkname = await files.readlink(at)
			signal.throwIfAborted()
			await controller.add({ ...header, type: "symlink", size: 0, linkname }).close()
		} else if (directory) {
			await controller.add({ ...header, type: "directory", size: 0 }).close()
			await add(at, `${name}/`)
		} else {
			const body = await files.readFile(at)
			if (signal.aborted) {
				await body.cancel(signal.reason)
				return
			}
			await body.pipeTo(controller.add({ ...header, type: "file", size: stat.size }))
		}
	}
	const add = async (path: string, prefix: string): Promise<void> => {
		signal.throwIfAborted()
		for (const item of await files.readdir(path)) {
			signal.throwIfAborted()
			await entry(
				`${path}/${item.name}`,
				`${prefix}${item.name}`,
				item.isDirectory,
				item.isSymbolicLink,
			)
		}
	}
	const pack = async () => {
		for (const directory of directories) {
			signal.throwIfAborted()
			const stat = await files.lstat(directory).catch((error: unknown) => {
				if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
					return undefined
				}
				throw error
			})
			if (stat !== undefined) {
				await entry(
					directory,
					directory.slice(1),
					stat.isDirectory === true,
					stat.isSymbolicLink === true,
				)
			}
		}
		if (!signal.aborted) {
			controller.finalize()
		}
	}
	void pack().catch((error: unknown) => {
		if (!signal.aborted) {
			controller.error(error)
		}
	})
	const reader = readable.getReader()
	try {
		for (;;) {
			const chunk = await reader.read()
			if (chunk.done) {
				return
			}
			yield chunk.value
		}
	} finally {
		producer.abort()
		await reader.cancel().catch(() => undefined)
		reader.releaseLock()
	}
}

const PART_BYTES = 2 * 1024 * 1024
const AGENT_HOME = "/home/agent"
// Restored directories belong to the agent's user, as the files it made did.
const HAND_OVER = `for directory; do
 [ -e "$directory" ] || [ -L "$directory" ] || mkdir -p -- "$directory" || exit 1
 if [ -d "$directory" ] && [ ! -L "$directory" ] && id -u ${AGENT_UNIX_USER} >/dev/null 2>&1; then
  chown -hR ${AGENT_UNIX_USER}:${AGENT_UNIX_USER} -- "$directory" || exit 1
  chmod 2775 -- "$directory" || exit 1
 fi
done`
const UNPACK = `cat "$1"/* | if [ "$2" = zstd ]; then zstd -dc; else cat; fi | tar -x -C /
for code in "\${PIPESTATUS[@]}"; do [ "$code" -eq 0 ] || exit 1; done
shift 2
${HAND_OVER}`
const STOP_COMMANDS = `agent_uid=$(id -u ${AGENT_UNIX_USER} 2>/dev/null || true)
marked() {
	for proc in /proc/[0-9]*; do
		pid=\${proc#/proc/}
		if [ -n "$agent_uid" ] && awk -v uid="$agent_uid" '$1=="Uid:"{found=($2==uid)} END{exit !found}' "$proc/status" 2>/dev/null; then
			echo "$pid"
		elif tr '\\0' '\\n' <"$proc/environ" 2>/dev/null | grep -qx ${COMMAND_MARK}; then
			echo "$pid"
		fi
	done
}
for signal in STOP STOP KILL; do for pid in $(marked); do kill -"$signal" "$pid" 2>/dev/null; done; done
sleep 0.2`
// Processes go on writing during a checkpoint. GNU tar then exits 1, also for a file cut short, which it
// fills with zeros: only a file that grew, was rewritten or is gone leaves an archive worth keeping.
const SAVE = `directory=$1; staging=$2; bytes=$3
mkdir -p -- "$directory" "$staging" || exit 1
paths=("\${directory#/}"); shift 3
for extra; do
	[ -e "$extra" ] || [ -L "$extra" ] || mkdir -p -- "$extra" || exit 1
	paths+=("\${extra#/}")
done
LC_ALL=C tar -c -C / -- "\${paths[@]}" 2>"$staging/.tar" | zstd -q -1 | split -b "$bytes" -a 6 -d - "$staging/"
codes=("\${PIPESTATUS[@]}")
cat "$staging/.tar" >&2
if [ "\${codes[0]}" -eq 1 ] && [ "$running" = 1 ] && [ -s "$staging/.tar" ] && ! grep -qvE '(: file changed as we read it|: File removed before we read it|: socket ignored)$' "$staging/.tar"; then codes[0]=0; fi
[ "\${#codes[@]}" -eq 3 ] && [ "\${codes[0]}" -eq 0 ] && [ "\${codes[1]}" -eq 0 ] && [ "\${codes[2]}" -eq 0 ] || exit 1
ls "$staging" | wc -l`
const ARCHIVE_MS = 15 * 60 * 1000
const CHECKPOINT_ARCHIVE_MS = 5000

const unstaged = (sandbox: Sandbox, staging: string, timeout?: number): Promise<void> =>
	run(
		sandbox.exec(["rm", "-rf", "--", staging], timeout === undefined ? undefined : { timeout }),
	).then(
		() => undefined,
		() => undefined,
	)

export const unpackInto = async (
	sandbox: Sandbox,
	directory: string,
	archive: Archive,
	extraDirectories: ReadonlyArray<string> = [],
): Promise<void> => {
	const staging = `/tmp/checkfu-unpack-${crypto.randomUUID()}`
	try {
		let part = 0
		for await (const bytes of inPieces(archive.chunks, PART_BYTES)) {
			await run(sandbox.writeFile(`${staging}/${String(part).padStart(8, "0")}`, bytes))
			part += 1
		}
		const unpacked = await run(
			sandbox.exec(
				[
					"bash",
					"-c",
					UNPACK,
					"bash",
					staging,
					archive.compressed ? "zstd" : "plain",
					directory,
					...extraDirectories,
				],
				{
					timeout: ARCHIVE_MS,
				},
			),
		)
		if (unpacked.exitCode !== 0) {
			throw new Error(`Could not unpack ${directory} in the machine: ${unpacked.stderr.trim()}`)
		}
	} finally {
		await unstaged(sandbox, staging)
	}
}

/** Gives the agent's user the files the workspace agent restored, with the permissions they were saved with. */
export const handOver = async (
	sandbox: Sandbox,
	directories: ReadonlyArray<string>,
): Promise<void> => {
	const handed = await run(
		sandbox.exec(["bash", "-c", HAND_OVER, "bash", ...directories], { timeout: ARCHIVE_MS }),
	)
	if (handed.exitCode !== 0) {
		throw new Error(`Could not hand ${directories.join(" ")} to the agent: ${handed.stderr.trim()}`)
	}
}

export async function* archiveOf(
	sandbox: Sandbox,
	directory: string,
	extraDirectories: ReadonlyArray<string> = [],
	mode: "sleep" | "checkpoint" = "sleep",
	signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
	const staging = `/tmp/checkfu-save-${crypto.randomUUID()}`
	const script =
		mode === "sleep"
			? `${STOP_COMMANDS}
running=0
${SAVE}`
			: `running=1
${SAVE}`
	try {
		signal?.throwIfAborted()
		const saved = await run(
			sandbox.exec(
				["bash", "-c", script, "bash", directory, staging, String(PART_BYTES), ...extraDirectories],
				{
					timeout: mode === "checkpoint" ? CHECKPOINT_ARCHIVE_MS : ARCHIVE_MS,
				},
			),
			signal,
		)
		const parts = Number.parseInt(saved.stdout, 10)
		if (saved.exitCode !== 0 || Number.isNaN(parts)) {
			throw new Error(`Could not pack ${directory} in the machine: ${saved.stderr.trim()}`)
		}
		for (let part = 0; part < parts; part += 1) {
			signal?.throwIfAborted()
			yield await run(sandbox.readFile(`${staging}/${String(part).padStart(6, "0")}`), signal)
		}
	} finally {
		await unstaged(sandbox, staging, signal?.aborted === true ? 2000 : undefined)
	}
}

/** The record of the session's machine. */
export const MACHINE = "machine"
const SETUP = "machine-setup"
const SAVE_STATE = "machine-save"
const COMMANDS = "machine-active-commands"
const UNKNOWN_PROBE = "machine-unknown-probe"
const PROBE_MS = 30_000
/** The same, for a caller that waits to read the session. */
const LOOK_MS = 2000
/** How long a machine that does not say what runs in it is kept. It is asked again each minute. */
const UNANSWERED_MS = 3 * 60_000
interface ActiveCommand {
	readonly id: string
	readonly incarnation: string
	readonly deadline: number
}
const SLEEP_FAILURES = "machine-sleep-failures"
/** The commit the workspace agent last saved: once there is one, the machine starts from it. */
export const AGENT_COMMIT = "machine-agent-commit"
const ARCHIVE_BASE = "machine-archive-base"
const AGENT_COMMIT_FAILURES = "machine-agent-commit-failures"
/** The machine, by incarnation, whose image runs no workspace agent: it saves archives. */
const AGENT_ABSENT = "machine-agent-absent"
/** Why a start could not restore the dependency folders, until the agent is told or a later start restored them. */
const DEPENDENCIES_LOST = "machine-dependencies-lost"
/** Set while the workspace lacks dependency folders that its archive may still hold, so no save replaces it. */
const DEPENDENCIES_KEPT = "machine-dependencies-kept"
/** After this many agent commits fail in a row, saves are known to miss the workspace's history. */
const AGENT_COMMIT_FAILURE_LIMIT = 3
const SLEEP_SAVE_ATTEMPTS = 4
const SLEEP_RETRY_MS = 60_000
const SLEEP_RETRY_MAX_MS = 6 * 60 * 60_000

interface StoredSetup {
	readonly incarnation: string
	readonly outcome: SetupOutcome | null
	readonly shown: boolean
	/** The digest of the setup plan that ran; a record kept before it existed matches any plan. */
	readonly plan?: string
}

interface StoredAgentCommitFailures {
	readonly count: number
	readonly told: boolean
}

interface StoredSaveState {
	readonly lastSavedAt: number | null
	readonly failedCount: number
	readonly noticePending: boolean
	readonly lastFailure: string | null
	readonly advice?: string
}

export interface WorkspaceMachineEvent {
	readonly level: "info" | "warning" | "error"
	readonly event:
		| "workspace.machine.started"
		| "workspace.machine.restored"
		| "workspace.machine.replaced"
		| "workspace.machine.gone"
		| "workspace.machine.set_up"
		| "workspace.machine.dependencies_lost"
		| "workspace.save.succeeded"
		| "workspace.save.failed"
		| "workspace.save.abandoned"
		| "workspace.save.history_failing"
		| "workspace.machine.unreachable"
	readonly fields: Readonly<Record<string, string | number | boolean | null>>
}

async function* counted(
	chunks: AsyncIterable<Uint8Array>,
	add: (bytes: number) => void,
): AsyncGenerator<Uint8Array> {
	for await (const chunk of chunks) {
		add(chunk.byteLength)
		yield chunk
	}
}

const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error)

const decodeMachine = Schema.decodeUnknownSync(MachineLifecycle)
/** Whether the machine's last save before it was replaced had failed. */
type Restored = "from_last_save" | "from_earlier_save"
/** What became of the call that learns the machine was replaced: found before it ran, or while it ran. */
type ReplacedCall = "not_run" | "stopped"

const RESTORED: Record<Restored, string> = {
	from_last_save:
		"The session's machine was replaced. The workspace and outputs were restored from the last save, or from before the first command. Later changes, running processes and other files are gone.",
	from_earlier_save:
		"The session's machine was replaced after its last save failed. The workspace and outputs were restored from an earlier save, or from before the first command, so recent changes, running processes and other files were lost.",
}
const REPLACED_CALL: Record<ReplacedCall, string> = {
	not_run: "This call was not run.",
	stopped: "This call may not have finished: the machine went away while it ran.",
}

/** What a call is told when it finds the machine replaced: whether it ran, and what the workspace holds now. */
class MachineReplaced extends Data.TaggedError("MachineReplaced")<{
	readonly restored: Restored
	readonly call: ReplacedCall
}> {
	override get message(): string {
		return `${REPLACED_CALL[this.call]} ${RESTORED[this.restored]} Check the files, then run the call again if it is still needed.`
	}
}
export const isMachineReplaced = (error: unknown): error is MachineReplaced =>
	Predicate.isTagged(error, "MachineReplaced")
const SAVE_FAILED_NOTICE =
	"Note: the last automatic save of this workspace failed, so recent changes in /workspace and /mnt/session/outputs exist only on the running machine until a save succeeds. Check the files if the machine restarts."

/** What the agent can do about a failed save, for the causes it can remove itself. */
const saveAdvice = (error: unknown): string | undefined => {
	const tooLarge = tooLargeToSave(error)
	if (tooLarge !== undefined) {
		return `The reason: ${tooLarge}. Delete it or make it smaller, or move it to /tmp when it need not be kept. Until then only the save made when the machine sleeps can hold the changes, and that one needs free disk space for a packed copy of the workspace.`
	}
	return /no space left on device/iu.test(errorMessage(error))
		? "The reason: the machine's disk has too little free space to save the workspace. Delete files that are not needed, such as build output, caches or downloads."
		: undefined
}

const DEPENDENCIES_LOST_NOTICE =
	"Note: the dependency folders of this workspace, such as node_modules or .venv, were not restored completely. Delete the ones that are there and install the dependencies again. All other files were restored."

const DEPENDENCIES_KEPT_NOTICE =
	"What you install in them now stays on this machine only: the saved folders may still be good, so nothing replaces them, and the next machine tries to restore them again."

const DISK_FULL_NOTICE =
	"Note: the machine cannot write to /tmp, usually because its disk has no room left, and the workspace cannot be saved until it can. Delete files that are not needed, such as build output, caches or downloads."

const HISTORY_FAILING_NOTICE = (count: number): string =>
	`Note: the last ${count} saves of this workspace could not be committed to its history, so its files, restores and forks show an older save. Tell the user if their changes need to be kept.`

const INTERRUPTED = "[Stopped: the turn was interrupted.]"
const MACHINE_UNREACHABLE =
	"The session's machine stopped answering during this call and could not be reached again. The call may or may not have run: check the files before you run it again. The workspace is restored from its last save if the machine was replaced."
// How long a call whose machine went away waits before each new look for it, such as while its host restarts. The
// looks stop once the time spent looking reaches what these add up to, so a look that itself waits long is made once.
const REOPEN_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000]
/** How long a fresh machine's workspace agent is given to answer, since the machine starts it in the background. */
const AGENT_PROBE_DELAYS_MS = [250, 500, 1000, 2000]

/** A session's machine could not be started; the message is the platform's reason. */
export class MachineStartFailed extends Data.TaggedError("MachineStartFailed")<{
	readonly message: string
}> {}

export const isMachineStartFailed = (error: unknown): error is MachineStartFailed =>
	Predicate.isTagged(error, "MachineStartFailed")

/** The error a call gets when its machine may not start because the workspace is paused. */
const MACHINE_START_PAUSED =
	"workspace_paused: the workspace is paused and is not starting new work."

export const isMachineStartPaused = (error: unknown): boolean =>
	error instanceof Error && error.message === MACHINE_START_PAUSED

export interface MachineStore {
	readonly get: <A>(key: string) => A | undefined
	readonly put: (key: string, value: unknown) => void
	readonly delete: (key: string) => void
}

export interface WorkspaceAgentSyncConfig {
	/** The machine's workspace agent, reached through the given running machine. */
	readonly client: (sandbox: Sandbox) => WorkspaceAgentClient
	readonly refName: string
	readonly author?: string
	readonly depCache?: {
		readonly depDirs?: ReadonlyArray<string>
	}
	/**
	 * The machine's image may run no agent, as a self-hosted runner's own image may: each fresh machine
	 * is asked whether its agent answers, and one where it does not saves archives.
	 */
	readonly mayBeAbsent?: boolean
}

export const makeWorkspaceMachine = (options: {
	readonly sandboxes: (typeof Sandboxes)["Service"]
	readonly key: string
	readonly store: MachineStore
	readonly disk: WorkspaceCheckpointStore
	/** When it answers a config, the workspace saves through the machine's workspace agent. */
	readonly workspaceAgent?: () => WorkspaceAgentSyncConfig | undefined
	/** Whether `stored` holds files newer than the agent's last commit, so a machine starts from them. */
	readonly localAhead?: () => boolean
	readonly directory: string
	readonly extraDirectories?: ReadonlyArray<string>
	readonly stored: StoredFiles
	readonly settled: () => Promise<void>
	/** Called as work in the machine begins and ends, which puts off its sleep. */
	readonly touched: () => void
	/** Called with when each background process ran, whenever the machine was asked. */
	readonly processes?: (ran: ReadonlyArray<ProcessRan>) => void
	/** Runs after the last save and before the machine stops, with nothing else running in it. */
	readonly stopping?: (inMachine: InSandbox) => Promise<void>
	readonly serviceConfig?: () => EnvironmentConfig | null
	readonly setup?: () => MachineSetupPlan | null
	/** Sets a started machine up from its plan; without it, the machine runs the plan itself. */
	readonly provision?: (
		sandbox: Sandbox,
		plan: MachineSetupPlan,
		context: { readonly env: Readonly<Record<string, string>>; readonly signal?: AbortSignal },
	) => Promise<SetupOutcome | undefined>
	/** Told of each operation once it ends, however it ends: when it started in the ready machine and how long it ran. */
	readonly ran?: (startedAt: number, ms: number) => void
	/** Asked before a machine starts for a call. True, or a failed read, refuses the start. */
	readonly startPaused?: () => Promise<boolean>
	readonly now?: () => number
	readonly environment?: () => Readonly<Record<string, string>>
	/** The identity the agent's own commits carry; without one they carry Checkfu's. */
	readonly gitIdentity?: () => AgentGitIdentity | undefined
	readonly onEvent?: (event: WorkspaceMachineEvent) => void
	readonly reopenDelaysMs?: ReadonlyArray<number>
	readonly agentProbeDelaysMs?: ReadonlyArray<number>
}) => {
	// Publication can outlive the caller or be followed by a failed garbage collection.
	const reconcileArchive = () => {
		const base = options.store.get<string | null>(ARCHIVE_BASE)
		if (base === undefined) {
			return
		}
		if (options.disk.headCommitId() !== base) {
			options.store.delete(AGENT_COMMIT)
		}
		options.store.delete(ARCHIVE_BASE)
	}
	reconcileArchive()

	const saveArchive = async (archive: Archive) => {
		if (options.store.get<string>(AGENT_COMMIT) === undefined) {
			return options.disk.replace(archive)
		}
		options.store.put(ARCHIVE_BASE, options.disk.headCommitId())
		try {
			await options.disk.replace(archive)
		} finally {
			reconcileArchive()
		}
	}

	const extraDirectories = options.extraDirectories ?? []
	// The workspace agent saves the workspace and the extra directories, such as the session's
	// outputs, in one tree.
	const savedDirectories = [options.directory, ...extraDirectories]
	const clock = options.now ?? Date.now
	const emit = (event: WorkspaceMachineEvent): void => {
		options.onEvent?.(event)
	}
	const storedSave = (): StoredSaveState | undefined =>
		options.store.get<StoredSaveState>(SAVE_STATE)
	const agentFor = (sandbox: Sandbox): WorkspaceAgentSyncConfig | undefined => {
		const agent = options.workspaceAgent?.()
		return agent?.mayBeAbsent === true &&
			options.store.get<string>(AGENT_ABSENT) === sandbox.incarnation
			? undefined
			: agent
	}
	const agentAnswers = async (agent: WorkspaceAgentSyncConfig, sandbox: Sandbox) => {
		for (const delay of [0, ...(options.agentProbeDelaysMs ?? AGENT_PROBE_DELAYS_MS)]) {
			if (delay > 0) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, delay)
				})
			}
			if (
				await agent
					.client(sandbox)
					.health()
					.then(
						({ ok }) => ok,
						() => false,
					)
			) {
				return true
			}
		}
		return false
	}
	const record = (): MachineLifecycle => {
		const stored = options.store.get<unknown>(MACHINE)
		return stored === undefined ? initialMachine : decodeMachine(stored)
	}
	const write = (state: MachineLifecycle): void => {
		if (state.phase === "local") {
			options.store.delete(MACHINE)
		} else {
			options.store.put(MACHINE, state)
		}
	}
	let attached: Sandbox | undefined
	const calls = new Set<Promise<unknown>>()
	let active = 0
	let activity = 0
	let prewarming = false
	const liveCommands = (incarnation: string) => {
		const now = clock()
		return (options.store.get<ReadonlyArray<ActiveCommand>>(COMMANDS) ?? []).filter(
			(entry) => entry.incarnation === incarnation && entry.deadline > now,
		)
	}
	const busy = () => active > 0 || liveCommands(record().incarnation).length > 0
	const beginCommand = (incarnation: string, seconds: number) => {
		const id = crypto.randomUUID()
		options.store.put(COMMANDS, [
			...liveCommands(incarnation),
			{ id, incarnation, deadline: clock() + commandTimeoutMs(seconds) },
		])
		return () => {
			const entries = options.store.get<ReadonlyArray<ActiveCommand>>(COMMANDS)
			if (!entries?.some((entry) => entry.id === id)) {
				return
			}
			const other = entries.filter((entry) => entry.id !== id)
			if (other.length) {
				options.store.put(COMMANDS, other)
			} else {
				options.store.delete(COMMANDS)
			}
		}
	}
	let last: Promise<unknown> = Promise.resolve()
	const inTurn = <A>(work: () => Promise<A>): Promise<A> => {
		const next = last.then(work, work)
		last = next.catch(() => undefined)
		return next
	}

	const abandon = async (previousLost: boolean): Promise<void> => {
		await run(options.sandboxes.remove(options.key))
		const now = record()
		const hasSavedDisk = now.incarnation === "" && !now.notice && options.disk.read() !== undefined
		write(machineStartFailed(now, { hasSavedDisk, previousLost }))
	}

	const settle = async (
		signal?: AbortSignal,
		forCall = false,
	): Promise<{ readonly sandbox: Sandbox; readonly fresh: boolean }> => {
		const before = record()
		let pending = before
		let previousLost = before.phase === "starting" && before.incarnation !== ""
		const starting = (): void => {
			pending = machineStartRequested(before)
			write(pending)
		}
		const refuseWhenPaused = async (): Promise<void> => {
			if (forCall && (await options.startPaused?.()) === true) {
				throw new Error(MACHINE_START_PAUSED)
			}
		}
		if (before.incarnation === "") {
			await refuseWhenPaused()
			starting()
		}
		const openedAt = clock()
		try {
			const sandbox = await run(options.sandboxes.open(options.key), signal).catch(
				(error: unknown) => {
					throw signal?.aborted === true
						? error
						: new MachineStartFailed({ message: errorMessage(error) })
				},
			)
			const fresh = sandbox.incarnation !== before.incarnation
			if (fresh) {
				previousLost = before.incarnation !== ""
				starting()
				if (previousLost) {
					await refuseWhenPaused()
				}
				const startedAt = clock()
				let bytes = 0
				const saved = options.disk.read()
				const configured = options.workspaceAgent?.()
				if (configured?.mayBeAbsent === true) {
					if (await agentAnswers(configured, sandbox)) {
						options.store.delete(AGENT_ABSENT)
					} else {
						options.store.put(AGENT_ABSENT, sandbox.incarnation)
					}
				}
				const agent = agentFor(sandbox)
				// A workspace saved before the agent saved it starts from that save; the agent saves it next.
				const fromAgent =
					options.store.get<string>(AGENT_COMMIT) !== undefined && options.localAhead?.() !== true
				if (fromAgent) {
					if (agent === undefined) {
						throw new Error(
							"The workspace agent is required to restore the last save. Retry with an agent-enabled image.",
						)
					}
					const client = agent.client(sandbox)
					const hydrated = await client.hydrate({ ref: agent.refName, roots: savedDirectories })
					bytes = hydrated.bytes_downloaded
					if (agent.depCache !== undefined) {
						const archive = await client.restoreDepCache({ targetDir: options.directory }).then(
							() => "restored" as const,
							(error: unknown) => {
								const failed = failedDepRestore(error)
								if (failed === undefined) {
									throw error
								}
								if (failed === "unusable" || options.store.get(DEPENDENCIES_LOST) === undefined) {
									options.store.put(DEPENDENCIES_LOST, failed)
								}
								emit({
									level: "warning",
									event: "workspace.machine.dependencies_lost",
									fields: {
										session_id: options.key,
										incarnation: sandbox.incarnation,
										archive: failed,
										cause: errorMessage(error),
									},
								})
								return failed
							},
						)
						if (archive === "unknown") {
							options.store.put(DEPENDENCIES_KEPT, true)
						} else {
							options.store.delete(DEPENDENCIES_KEPT)
							if (
								archive === "restored" &&
								options.store.get<string>(DEPENDENCIES_LOST) === "unknown"
							) {
								options.store.delete(DEPENDENCIES_LOST)
							}
						}
					}
					await handOver(sandbox, savedDirectories)
				} else if (saved === undefined) {
					await options.settled()
					await unpackInto(
						sandbox,
						options.directory,
						{
							chunks: counted(
								packDirectories(options.stored, [options.directory, ...extraDirectories]),
								(n) => {
									bytes += n
								},
							),
							compressed: false,
						},
						extraDirectories,
					)
				} else {
					await unpackInto(
						sandbox,
						options.directory,
						{
							chunks: counted(saved.chunks, (n) => {
								bytes += n
							}),
							compressed: saved.compressed,
						},
						extraDirectories,
					)
				}
				const finishedAt = clock()
				const durationMs = Math.max(0, finishedAt - startedAt)
				if (previousLost) {
					const save = storedSave()
					emit({
						level: "warning",
						event: "workspace.machine.replaced",
						fields: {
							session_id: options.key,
							incarnation: sandbox.incarnation,
							previous_incarnation: before.incarnation,
							ms_since_last_save:
								save?.lastSavedAt === null || save?.lastSavedAt === undefined
									? null
									: Math.max(0, finishedAt - save.lastSavedAt),
							previous_save_failed: (save?.failedCount ?? 0) > 0,
							failed_save_count: save?.failedCount ?? 0,
						},
					})
				}
				if (saved === undefined && !fromAgent) {
					emit({
						level: "info",
						event: "workspace.machine.started",
						fields: {
							session_id: options.key,
							incarnation: sandbox.incarnation,
							bytes,
							open_ms: Math.max(0, startedAt - openedAt),
							duration_ms: durationMs,
						},
					})
				} else {
					emit({
						level: "info",
						event: "workspace.machine.restored",
						fields: {
							session_id: options.key,
							incarnation: sandbox.incarnation,
							bytes,
							open_ms: Math.max(0, startedAt - openedAt),
							duration_ms: durationMs,
							previous_incarnation: before.incarnation === "" ? null : before.incarnation,
						},
					})
				}
			}
			write(machineStarted(pending, sandbox.incarnation))
			if (fresh) {
				noteMachineSetup(openedAt, Math.max(0, clock() - openedAt))
			}
			return { sandbox, fresh }
		} catch (error) {
			if (record().phase === "starting") {
				await abandon(previousLost).catch(() => undefined)
			}
			throw error
		}
	}

	const commitThroughAgent = async (
		agent: WorkspaceAgentSyncConfig,
		sandbox: Sandbox,
		message: string,
	): Promise<number> => {
		const committed = await agent
			.client(sandbox)
			.commit({ ref: agent.refName, roots: savedDirectories, message })
			.catch((error: unknown) => {
				agentCommitFailed(error)
				throw error
			})
		options.store.put(AGENT_COMMIT, committed.commit_id)
		options.store.delete(AGENT_COMMIT_FAILURES)
		return committed.uploaded_blobs
	}

	const agentCommitFailures = (): StoredAgentCommitFailures =>
		options.store.get<StoredAgentCommitFailures>(AGENT_COMMIT_FAILURES) ?? {
			count: 0,
			told: false,
		}

	// A save that falls back to an archive succeeds, so failed commits are counted apart from it.
	const agentCommitFailed = (error: unknown): void => {
		const previous = agentCommitFailures()
		const count = previous.count + 1
		options.store.put(AGENT_COMMIT_FAILURES, {
			...previous,
			count,
		} satisfies StoredAgentCommitFailures)
		if (count >= AGENT_COMMIT_FAILURE_LIMIT) {
			emit({
				level: "error",
				event: "workspace.save.history_failing",
				fields: {
					session_id: options.key,
					agent_commit_failures: count,
					cause: errorMessage(error),
				},
			})
		}
	}

	const saveSucceeded = (
		mode: "sleep" | "checkpoint" | "command",
		startedAt: number,
		bytes: number,
	) => {
		const finishedAt = clock()
		options.store.put(SAVE_STATE, {
			lastSavedAt: finishedAt,
			failedCount: 0,
			noticePending: false,
			lastFailure: null,
		} satisfies StoredSaveState)
		options.store.delete(SLEEP_FAILURES)
		emit({
			level: "info",
			event: "workspace.save.succeeded",
			fields: {
				session_id: options.key,
				mode,
				bytes,
				duration_ms: Math.max(0, finishedAt - startedAt),
				agent_commit_failures: agentCommitFailures().count,
			},
		})
	}

	// Each command's changes are committed when it ends, so a machine lost before it sleeps loses
	// nothing a command finished. A commit that fails is told to the model with the command's answer,
	// once for as long as it keeps failing the same way, and the next save covers it.
	const commitCommand = async (sandbox: Sandbox): Promise<void> => {
		const agent = agentFor(sandbox)
		if (agent === undefined) {
			return
		}
		const startedAt = clock()
		try {
			saveSucceeded(
				"command",
				startedAt,
				await commitThroughAgent(agent, sandbox, "workspace command"),
			)
		} catch (error) {
			const previous = storedSave()
			const repeated =
				previous !== undefined &&
				previous.failedCount > 0 &&
				previous.lastFailure === errorMessage(error)
			saveFailed("command", startedAt, error, repeated ? previous.noticePending : true)
		}
	}

	const saveFailed = (
		mode: "sleep" | "checkpoint" | "command",
		startedAt: number,
		error: unknown,
		noticePending = true,
	): void => {
		const finishedAt = clock()
		const previous = storedSave()
		const failedCount = (previous?.failedCount ?? 0) + 1
		const cause = errorMessage(error)
		const advice = saveAdvice(error)
		options.store.put(SAVE_STATE, {
			lastSavedAt: previous?.lastSavedAt ?? null,
			failedCount,
			noticePending,
			lastFailure: cause,
			...(advice === undefined ? {} : { advice }),
		} satisfies StoredSaveState)
		emit({
			level: "warning",
			event: "workspace.save.failed",
			fields: {
				session_id: options.key,
				mode,
				attempt: failedCount,
				duration_ms: Math.max(0, finishedAt - startedAt),
				cause,
			},
		})
	}

	const saveWorkspace = async (
		mode: "sleep" | "checkpoint",
		signal?: AbortSignal,
		message = `workspace ${mode}`,
	): Promise<Sandbox> => {
		attached = undefined
		const enteredAt = clock()
		await Promise.allSettled(calls)
		// A save that ran out of time left the changes unsaved, just as one that failed did.
		const { sandbox, fresh } = await (async () => {
			signal?.throwIfAborted()
			return settle(signal)
		})().catch((error: unknown) => {
			if (signal?.aborted === true) {
				saveFailed(mode, enteredAt, signal.reason)
			}
			throw error
		})
		if (!fresh) {
			const startedAt = clock()
			let bytes = 0
			try {
				const agent = agentFor(sandbox)
				// A workspace the agent cannot commit, such as one holding a file too large to upload, is
				// saved as an archive, and the next machine starts from that archive.
				const committed =
					agent === undefined
						? undefined
						: await commitThroughAgent(agent, sandbox, message).catch((error: unknown) => {
								signal?.throwIfAborted()
								emit({
									level: "warning",
									event: "workspace.save.failed",
									fields: { session_id: options.key, mode, cause: errorMessage(error) },
								})
								return undefined
							})
				if (agent !== undefined && committed !== undefined) {
					bytes = committed
					if (
						agent.depCache !== undefined &&
						options.store.get<boolean>(DEPENDENCIES_KEPT) !== true
					) {
						const saveInput: Parameters<WorkspaceAgentClient["saveDepCache"]>[0] =
							agent.depCache.depDirs === undefined
								? { targetDir: options.directory }
								: { targetDir: options.directory, dirs: agent.depCache.depDirs }
						// Dependencies can be installed again; a workspace whose files were committed is saved.
						await agent
							.client(sandbox)
							.saveDepCache(saveInput)
							.catch((error: unknown) => {
								emit({
									level: "warning",
									event: "workspace.save.failed",
									fields: {
										session_id: options.key,
										mode: "dependencies",
										cause: errorMessage(error),
									},
								})
							})
					}
				} else {
					await saveArchive({
						chunks: counted(
							archiveOf(sandbox, options.directory, extraDirectories, mode, signal),
							(n) => {
								bytes += n
							},
						),
						compressed: true,
					})
				}
				saveSucceeded(mode, startedAt, bytes)
			} catch (error) {
				saveFailed(mode, startedAt, signal?.aborted === true ? signal.reason : error)
				throw error
			}
		}
		return sandbox
	}

	/** Whether the machine stopped by itself. One that cannot be asked is taken to run. */
	const gone = async (): Promise<boolean> => {
		const { phase, incarnation } = record()
		return (
			phase === "awake" &&
			options.sandboxes.gone !== undefined &&
			(await run(
				options.sandboxes.gone(options.key, incarnation).pipe(Effect.timeout(PROBE_MS)),
			).catch(() => false))
		)
	}

	const rest = async (lost: boolean): Promise<void> => {
		const now = record()
		if (now.phase === "starting") {
			await abandon(now.incarnation !== "")
			return
		}
		if (now.incarnation === "") {
			return
		}
		if (lost) {
			attached = undefined
			// One that still lives would be the next machine, with its files under the restored ones.
			const removed = await run(options.sandboxes.remove(options.key)).then(
				() => true,
				() => false,
			)
			options.store.delete(SLEEP_FAILURES)
			write({ ...machineSlept(now), notice: true })
			emit({
				level: "warning",
				event: "workspace.machine.gone",
				fields: {
					session_id: options.key,
					incarnation: now.incarnation,
					last_saved_at: storedSave()?.lastSavedAt ?? null,
					removed,
				},
			})
			return
		}
		let sandbox: Sandbox
		try {
			sandbox = await saveWorkspace("sleep")
		} catch (error) {
			// A machine whose save keeps failing is not kept running for ever: it is let go, and
			// the next call is told that it works from the last save that succeeded.
			const attempts = (options.store.get<number>(SLEEP_FAILURES) ?? 0) + 1
			options.store.put(SLEEP_FAILURES, attempts)
			if (attempts < SLEEP_SAVE_ATTEMPTS) {
				throw error
			}
			await run(options.sandboxes.remove(options.key))
			options.store.delete(SLEEP_FAILURES)
			write({ ...machineSlept(record()), notice: true })
			emit({
				level: "error",
				event: "workspace.save.abandoned",
				fields: {
					session_id: options.key,
					attempts,
					last_saved_at: storedSave()?.lastSavedAt ?? null,
					cause: errorMessage(error),
					message:
						"The machine was stopped because its workspace could not be saved. Changes since the last successful save were not saved.",
				},
			})
			return
		}
		await options.stopping?.((call) => run(call(sandbox)))
		await run(options.sandboxes.remove(options.key))
		write(machineSlept(record()))
	}

	const attach = (signal?: AbortSignal): Promise<Sandbox> =>
		attached === undefined
			? inTurn(async () => {
					signal?.throwIfAborted()
					attached ??= (await settle(undefined, true)).sandbox
					return attached
				})
			: Promise.resolve(attached)

	const forCall = async (signal?: AbortSignal): Promise<Sandbox> => {
		const sandbox = await attach(signal)
		signal?.throwIfAborted()
		const now = record()
		if (now.notice) {
			write(machineNoticeRead(now))
			const save = storedSave()
			if (save !== undefined && save.failedCount > 0) {
				options.store.put(SAVE_STATE, {
					lastSavedAt: save.lastSavedAt,
					failedCount: 0,
					noticePending: false,
					lastFailure: null,
				} satisfies StoredSaveState)
				throw new MachineReplaced({ restored: "from_earlier_save", call: "not_run" })
			}
			throw new MachineReplaced({ restored: "from_last_save", call: "not_run" })
		}
		return sandbox
	}

	// Finds the machine again after a call failed: a replaced one answers with its notice, and one that cannot be
	// reached for a while answers with a plain line rather than the transport's error.
	const reenter = async (enter: () => Promise<Sandbox>, signal?: AbortSignal): Promise<void> => {
		let failure: unknown
		const delays = options.reopenDelaysMs ?? REOPEN_DELAYS_MS
		const lookingBudget = delays.reduce((total, delay) => total + delay, 0)
		let looking = 0
		for (const delay of [0, ...delays]) {
			if (looking >= lookingBudget) {
				break
			}
			if (delay > 0) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, delay)
				})
			}
			signal?.throwIfAborted()
			const lookedAt = Date.now()
			try {
				await enter()
				return
			} catch (error) {
				if (isMachineReplaced(error)) {
					throw new MachineReplaced({ restored: error.restored, call: "stopped" })
				}
				if (isMachineStartPaused(error)) {
					throw new Error(`${REPLACED_CALL.stopped} ${MACHINE_START_PAUSED}`, { cause: error })
				}
				failure = error
			}
			looking += Date.now() - lookedAt
		}
		emit({
			level: "warning",
			event: "workspace.machine.unreachable",
			fields: { session_id: options.key, cause: errorMessage(failure) },
		})
		throw new Error(MACHINE_UNREACHABLE)
	}

	const inMachine = async <A, E>(
		call: (sandbox: Sandbox) => Effect.Effect<A, E>,
		signal?: AbortSignal,
		access?: SandboxCallOptions & {
			readonly seconds?: number
			readonly owner?: string
			readonly onEnter?: (incarnation: string) => void
		},
	): Promise<A> => {
		signal?.throwIfAborted()
		const enter = () => (access?.internal === true ? attach(signal) : forCall(signal))
		const touched = access?.passive === true ? () => undefined : options.touched
		active += 1
		if (access?.passive !== true) {
			activity += 1
		}
		touched()
		try {
			const sandbox = await enter()
			signal?.throwIfAborted()
			if (access?.owner !== undefined && sandbox.incarnation !== access.owner) {
				throw new Error("The process belonged to a previous machine.")
			}
			access?.onEnter?.(sandbox.incarnation)
			const startedAt = clock()
			const finish =
				access?.seconds === undefined
					? undefined
					: beginCommand(sandbox.incarnation, access.seconds)
			const running = run(call(sandbox), access?.retainOutcome === true ? undefined : signal)
			calls.add(running)
			try {
				const answer = await running.finally(() => {
					options.ran?.(startedAt, Math.max(0, clock() - startedAt))
				})
				// A lost reply leaves the command protected until its sandbox deadline.
				finish?.()
				return answer
			} catch (error) {
				calls.delete(running)
				if (signal?.aborted !== true) {
					attached = undefined
					if (access?.owner === undefined) {
						await reenter(enter, signal)
					}
				}
				throw error
			} finally {
				calls.delete(running)
			}
		} finally {
			active -= 1
			touched()
		}
	}

	const agentEnvironment = () => ({
		HOME: AGENT_HOME,
		...AGENT_PACKAGE_ENV,
		USER: AGENT_UNIX_USER,
		LOGNAME: AGENT_UNIX_USER,
		...options.environment?.(),
	})

	const storedSetup = (): StoredSetup | undefined => options.store.get<StoredSetup>(SETUP)
	let setupTurn: Promise<unknown> = Promise.resolve()
	const setUp = (signal?: AbortSignal): Promise<void> => {
		const read = options.setup
		if (read === undefined || signal?.aborted === true) {
			return Promise.resolve()
		}
		const lifetime = currentTurnSignal() ?? signal
		const next = setupTurn.then(() =>
			asMachineSetup(() =>
				inMachine(
					(sandbox) =>
						Effect.gen(function* () {
							const setup = read()
							const plan = yield* Effect.promise(() => setupPlanDigest(setup))
							const services = () =>
								startServices(sandbox, options.store, options.serviceConfig?.() ?? null, plan)
							const stored = storedSetup()
							if (
								stored?.incarnation === sandbox.incarnation &&
								(stored.plan === undefined || stored.plan === plan)
							) {
								return yield* services()
							}
							const env = options.environment?.() ?? {}
							const provision = options.provision
							const startedAt = clock()
							const outcome = !hasSetup(setup)
								? null
								: provision === undefined
									? yield* runSetup(sandbox, setup, {
											now: clock,
											env,
											...(lifetime === undefined ? {} : { signal: lifetime }),
										})
									: yield* Effect.promise(() =>
											provision(sandbox, setup, {
												env,
												...(lifetime === undefined ? {} : { signal: lifetime }),
											}),
										)
							if (outcome === undefined) {
								return
							}
							if (outcome !== null) {
								emit({
									level: outcome.ok ? "info" : "warning",
									event: "workspace.machine.set_up",
									fields: {
										session_id: options.key,
										incarnation: sandbox.incarnation,
										duration_ms: Math.max(0, clock() - startedAt),
										ok: outcome.ok,
									},
								})
							}
							options.store.put(SETUP, {
								incarnation: sandbox.incarnation,
								outcome,
								shown: outcome === null,
								plan,
							} satisfies StoredSetup)
							yield* services()
						}),
					lifetime,
					{ internal: true, retainOutcome: true },
				),
			),
		)
		setupTurn = next.catch(() => undefined)
		const waiting =
			signal === undefined || signal === lifetime
				? next
				: run(
						Effect.promise(() => next),
						signal,
					)
		return waiting.catch((error: unknown) => {
			if (signal?.aborted !== true) {
				throw error
			}
		})
	}
	const takeSetupNotice = (): ReadonlyArray<string> => {
		const setup = storedSetup()
		if (setup === undefined || setup.shown || setup.outcome === null) {
			return []
		}
		options.store.put(SETUP, { ...setup, shown: true } satisfies StoredSetup)
		return [setupNotice(setup.outcome)]
	}
	const takeDependenciesLostNotice = (): ReadonlyArray<string> => {
		if (options.store.get<string>(DEPENDENCIES_LOST) === undefined) {
			return []
		}
		options.store.delete(DEPENDENCIES_LOST)
		return [
			options.store.get<boolean>(DEPENDENCIES_KEPT) === true
				? `${DEPENDENCIES_LOST_NOTICE} ${DEPENDENCIES_KEPT_NOTICE}`
				: DEPENDENCIES_LOST_NOTICE,
		]
	}
	const takeHistoryFailingNotice = (): ReadonlyArray<string> => {
		const failures = agentCommitFailures()
		if (failures.told || failures.count < AGENT_COMMIT_FAILURE_LIMIT) {
			return []
		}
		options.store.put(AGENT_COMMIT_FAILURES, {
			...failures,
			told: true,
		} satisfies StoredAgentCommitFailures)
		return [HISTORY_FAILING_NOTICE(failures.count)]
	}
	const takeSaveFailedNotice = (): ReadonlyArray<string> => {
		const save = storedSave()
		if (save === undefined || !save.noticePending) {
			return []
		}
		options.store.put(SAVE_STATE, { ...save, noticePending: false } satisfies StoredSaveState)
		return [save.advice === undefined ? SAVE_FAILED_NOTICE : `${SAVE_FAILED_NOTICE} ${save.advice}`]
	}

	return {
		serviceStatus: () => readServices(attached, options.store),
		/** Whether a background process runs, asked only of a machine this object already holds. */
		processesRun: async (): Promise<boolean | "unanswered"> => {
			const sandbox = attached
			if (sandbox === undefined || sandbox.incarnation !== record().incarnation) {
				return "unanswered"
			}
			const { PROCESS_TIMES_SCRIPT, readProcessTimes } = await import("./ProcessTools.ts")
			return run(
				sandbox
					.exec(["bash", "-c", PROCESS_TIMES_SCRIPT], { timeout: LOOK_MS, user: AGENT_UNIX_USER })
					.pipe(
						Effect.timeout(LOOK_MS),
						Effect.map(({ exitCode, stdout }) =>
							exitCode === 0
								? (readProcessTimes(stdout, clock())?.some(({ running }) => running) ??
									("unanswered" as const))
								: ("unanswered" as const),
						),
						Effect.catchCause(() => Effect.succeed("unanswered" as const)),
					),
			)
		},
		prewarm: (signal: AbortSignal): Promise<boolean> =>
			inTurn(async () => {
				const phase = record().phase
				if (
					signal.aborted ||
					attached !== undefined ||
					active > 0 ||
					(phase !== "local" && phase !== "asleep")
				) {
					return false
				}
				prewarming = true
				try {
					attached = (await settle(signal, true)).sandbox
				} finally {
					prewarming = false
				}
				return active === 0
			}),
		inMachine: ((call, signal?: AbortSignal, access?: SandboxCallOptions) =>
			inMachine(call, signal, access)) satisfies InSandbox,
		shouldStayAwake: async (): Promise<boolean | "unanswered"> => {
			if (busy()) {
				return true
			}
			const before = record()
			if (before.phase !== "awake" || before.incarnation === "" || (await gone())) {
				return false
			}
			const { PROCESS_TIMES_SCRIPT, readProcessTimes } = await import("./ProcessTools.ts")
			const result = await inMachine<ReadonlyArray<ProcessRan> | "missing" | "unknown", never>(
				(sandbox) => {
					if (sandbox.incarnation !== before.incarnation) {
						return Effect.succeed("missing" as const)
					}
					return sandbox
						.exec(["bash", "-c", PROCESS_TIMES_SCRIPT], {
							timeout: PROBE_MS,
							user: AGENT_UNIX_USER,
						})
						.pipe(
							Effect.timeout(PROBE_MS),
							Effect.map(({ exitCode, stdout }) =>
								exitCode === 0
									? (readProcessTimes(stdout, clock()) ?? ("unknown" as const))
									: ("unknown" as const),
							),
							Effect.catchCause(() => Effect.succeed("unknown" as const)),
						)
				},
				undefined,
				{ internal: true, passive: true },
			).catch(() => "unknown" as const)
			if (busy() || record().incarnation !== before.incarnation) {
				return true
			}
			if (result !== "unknown") {
				options.store.delete(UNKNOWN_PROBE)
				if (result === "missing") {
					return false
				}
				options.processes?.(result)
				return result.some(({ running }) => running)
			}
			const prior = options.store.get<{ incarnation: string; until: number }>(UNKNOWN_PROBE)
			if (prior?.incarnation === before.incarnation) {
				return prior.until > clock() ? "unanswered" : false
			}
			options.store.put(UNKNOWN_PROBE, {
				incarnation: before.incarnation,
				until: clock() + UNANSWERED_MS,
			})
			return "unanswered"
		},
		setUp,
		settledSetup: async (): Promise<void> => {
			await setupTurn
		},
		engaged: (): boolean => record().phase !== "local",
		asleep: (): boolean => record().phase === "asleep",
		busy,
		idleGuard: () => {
			const at = activity
			const { incarnation } = record()
			return () => activity === at && record().incarnation === incarnation && !busy()
		},
		/** Whether it starts ahead of the first command. */
		prewarming: (): boolean => prewarming,
		gone,
		/** Share one non-starting probe across the processes checked in this alarm. */
		processOwners: () => {
			const { phase, incarnation } = record()
			let lost: Promise<boolean> | undefined
			return async (owner: string | undefined): Promise<string | undefined> => {
				if (
					phase !== "awake" ||
					incarnation === "" ||
					(owner !== undefined && owner !== incarnation)
				) {
					return undefined
				}
				if (options.sandboxes.gone !== undefined) {
					lost ??= run(
						options.sandboxes.gone(options.key, incarnation).pipe(Effect.timeout(PROBE_MS)),
					)
					if (await lost) {
						return undefined
					}
				}
				const current = record()
				return current.phase === "awake" && current.incarnation === incarnation
					? incarnation
					: undefined
			}
		},
		awake: (): boolean => record().phase === "awake" && record().incarnation !== "",
		command: async (
			argv: ReadonlyArray<string>,
			settings: {
				readonly cwd: string
				readonly seconds: number
				readonly onEnter?: (incarnation: string) => void
				readonly internal?: true
				readonly env?: Readonly<Record<string, string>>
				readonly stdin?: string
			},
			signal: AbortSignal | undefined,
		): Promise<WorkspaceToolResult> => {
			const interrupted = (): boolean => signal?.aborted === true
			if (interrupted()) {
				return { content: [{ type: "text", text: INTERRUPTED }], isError: true }
			}
			if (settings.internal !== true) {
				await setUp(signal)
				if (interrupted()) {
					return { content: [{ type: "text", text: INTERRUPTED }], isError: true }
				}
			}
			let ranIn: Sandbox | undefined
			const { exitCode, stdout, stderr } = await inMachine(
				(sandbox) => {
					ranIn = sandbox
					return runMachineCommand(
						sandbox,
						argv,
						{
							cwd: settings.cwd,
							seconds: settings.seconds,
							root: options.directory,
							headBytes: COMMAND_HEAD_BYTES,
							tailBytes: COMMAND_TAIL_BYTES,
							lines: COMMAND_OUTPUT_LINES,
							markStderr: true,
							env:
								settings.internal === true
									? { ...DEFAULT_GIT_IDENTITY, ...settings.env }
									: {
											...agentEnvironment(),
											...gitEnvironment(options.gitIdentity?.()),
											...settings.env,
										},
							...(settings.internal === true ? {} : { user: AGENT_UNIX_USER }),
							...(settings.stdin === undefined ? {} : { stdin: settings.stdin }),
						},
						signal,
					)
				},
				undefined,
				settings,
			)
			if (
				settings.internal !== true &&
				!interrupted() &&
				ranIn !== undefined &&
				record().incarnation === ranIn.incarnation
			) {
				await commitCommand(ranIn)
			}
			const { timedOut, cut, killed, diskFull, problem } = commandReport(exitCode, stderr)
			const text = [
				...(stdout.trimEnd() === "" ? [] : [stdout.trimEnd()]),
				...(interrupted()
					? [INTERRUPTED]
					: timedOut
						? [`[Stopped after ${settings.seconds} seconds.]`]
						: exitCode === 0
							? []
							: killed
								? [
										diskFull
											? "[Exit code 137: killed.]"
											: "[Exit code 137: killed, usually because the machine ran out of memory.]",
									]
								: [...(problem === "" ? [] : [problem]), `[Exit code ${exitCode}.]`]),
				...(settings.internal !== true &&
				!interrupted() &&
				exitCode === 1 &&
				/^stderr: error: externally-managed-environment$/mu.test(stdout)
					? [
							"Use a virtual environment. Run `python3 -m venv .venv`, then install packages with `.venv/bin/python -m pip install`.",
						]
					: []),
			].join("\n")
			const notice =
				settings.internal === true || interrupted()
					? []
					: [
							...(diskFull ? [DISK_FULL_NOTICE] : []),
							...takeSaveFailedNotice(),
							...takeHistoryFailingNotice(),
							...takeDependenciesLostNotice(),
							...takeSetupNotice(),
						]
			return {
				content: [{ type: "text", text: [...notice, text || "(no output)"].join("\n") }],
				isError: exitCode !== 0 || interrupted(),
				...(cut ? { truncated: true as const } : {}),
			}
		},
		/** Runs a verify step as the agent after a turn, without saving the workspace after it. */
		verify: async (
			step: RunVerifyStep,
			signal: AbortSignal | undefined,
		): Promise<RunVerification> => {
			const startedAt = Date.now()
			const seconds = step.timeout_seconds ?? DEFAULT_VERIFY_SECONDS
			try {
				await setUp(signal)
				const { exitCode, stdout, stderr } = await inMachine(
					(sandbox) =>
						runMachineCommand(
							sandbox,
							["bash", "-c", step.command],
							{
								cwd: step.cwd ?? options.directory,
								seconds,
								root: options.directory,
								headBytes: COMMAND_HEAD_BYTES,
								tailBytes: COMMAND_TAIL_BYTES,
								lines: COMMAND_OUTPUT_LINES,
								markStderr: true,
								env: {
									...agentEnvironment(),
									...DEFAULT_GIT_IDENTITY,
									...step.env,
								},
								user: AGENT_UNIX_USER,
							},
							signal,
						),
					signal,
					{ seconds },
				)
				const { timedOut } = commandReport(exitCode, stderr)
				return {
					status: timedOut ? "timed_out" : exitCode === 0 ? "passed" : "failed",
					exit_code: timedOut ? null : exitCode,
					duration_ms: Date.now() - startedAt,
					output_excerpt: verifyOutputExcerpt(stdout.trimEnd()),
				}
			} catch (error: unknown) {
				return {
					status: "error",
					exit_code: null,
					duration_ms: Date.now() - startedAt,
					output_excerpt: verifyOutputExcerpt(
						error instanceof Error ? error.message : String(error),
					),
				}
			}
		},
		/** Runs a short script as the agent and returns its standard output, without saving the workspace after it. */
		script: async (
			argv: ReadonlyArray<string>,
			settings: {
				readonly cwd: string
				readonly seconds: number
				readonly onEnter?: (incarnation: string) => void
				readonly internal?: true
				readonly passive?: true
				readonly owner?: string
			},
			signal: AbortSignal | undefined,
		): Promise<{ readonly ok: boolean; readonly output: string }> => {
			if (settings.internal !== true) {
				await setUp(signal)
			}
			const { exitCode, stdout } = await inMachine(
				(sandbox) =>
					sandbox.exec([...argv], {
						cwd: settings.cwd,
						timeout: settings.seconds * 1000,
						env: agentEnvironment(),
						user: AGENT_UNIX_USER,
					}),
				signal,
				settings,
			)
			return { ok: exitCode === 0, output: stdout }
		},
		checkpoint: (signal?: AbortSignal, message?: string): Promise<void> =>
			inTurn(async () => {
				if (record().phase === "awake") {
					await saveWorkspace("checkpoint", signal, message)
				}
			}),
		/** Whether the image of its last machine can save commits, and not only archives. */
		savesCommits: (): boolean => options.store.get<string>(AGENT_ABSENT) === undefined,
		/** Runs `then` before the next machine may start, so that machine starts from what `then` stored. */
		sleep: (
			then?: (slept: boolean) => Promise<void>,
			stillIdle?: () => boolean,
		): Promise<boolean> =>
			inTurn(async () => {
				const now = record()
				const awake = now.incarnation !== ""
				const lost = awake && now.phase !== "starting" && (await gone())
				// Once rest clears the attachment, a new command waits for this turn to finish.
				if (stillIdle !== undefined && !stillIdle()) {
					return false
				}
				await rest(lost)
				await then?.(awake)
				return awake
			}),
		/**
		 * How long to wait before the next try at sleep after one failed: at most the idle time, and longer
		 * each time once the machine could not even be let go, as when its runner stopped.
		 */
		sleepRetryMs: (idleMs: number): number => {
			const failures = options.store.get<number>(SLEEP_FAILURES) ?? 0
			if (failures === 0) {
				return idleMs
			}
			return failures < SLEEP_SAVE_ATTEMPTS
				? Math.min(idleMs, SLEEP_RETRY_MS * 2 ** (failures - 1))
				: Math.max(
						idleMs,
						Math.min(SLEEP_RETRY_MAX_MS, idleMs * 2 ** (failures - SLEEP_SAVE_ATTEMPTS)),
					)
		},
		/** Removes the machine, unless `before` says to leave it. No save is in progress while `before` runs. */
		remove: (before?: () => Promise<boolean>): Promise<boolean> =>
			inTurn(async () => {
				if (record().phase === "local" || (await before?.()) === false) {
					return false
				}
				attached = undefined
				await run(options.sandboxes.remove(options.key))
				options.store.delete(COMMANDS)
				options.store.delete(UNKNOWN_PROBE)
				return true
			}),
	}
}
