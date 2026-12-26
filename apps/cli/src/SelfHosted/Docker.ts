import { MAX_WORK_BODY_BYTES } from "@checkfu/sdk/Limits"
import { randomUUID } from "node:crypto"
import { MACHINE_ENTRYPOINT_SCRIPT, MACHINE_ID_ENV } from "@checkfu/pi/machine-entrypoint"
import { MachineFailed } from "./Machines.ts"
import type { Machines, Ran, MachineCommand } from "./Machines.ts"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { DOCKER_WAITING, waitForDocker } from "./DockerWait.ts"
import type { DockerWaiting } from "./DockerWait.ts"
import { WORKSPACE_RELAY_ORIGIN } from "./EgressProxy.ts"
import { hostMountArgs, hostMountsDigest, WRITE_AS_SCRIPT } from "./HostMounts.ts"
import type { HostMount } from "./HostMounts.ts"

const DEFAULT_MAX_STDOUT_BYTES = MAX_WORK_BODY_BYTES + 1
const DEFAULT_MAX_STDERR_BYTES = 256 * 1024

const text = new TextDecoder()
const empty = new Uint8Array()

/** What a start that was given up may take to clean up; what is left is removed by the next start. */
const CLEANUP_TIMEOUT = "15 seconds"

interface CollectedOutput {
	readonly bytes: Uint8Array
	readonly truncated: boolean
}

const collectHead = <E>(
	stream: Stream.Stream<Uint8Array, E>,
	maxBytes: number,
): Effect.Effect<CollectedOutput, E> => {
	const cap = Math.max(0, maxBytes)
	return Stream.runFold(
		stream,
		() => ({ chunks: [] as Array<Uint8Array>, size: 0, truncated: false }),
		(state, chunk) => {
			if (chunk.byteLength === 0) {
				return state
			}
			const remaining = cap - state.size
			if (remaining <= 0) {
				state.truncated = true
				return state
			}
			if (chunk.byteLength > remaining) {
				state.chunks.push(chunk.slice(0, remaining))
				state.size = cap
				state.truncated = true
				return state
			}
			state.chunks.push(chunk)
			state.size += chunk.byteLength
			return state
		},
	).pipe(
		Effect.map(({ chunks, size, truncated }) => {
			const bytes = new Uint8Array(size)
			let at = 0
			for (const chunk of chunks) {
				bytes.set(chunk, at)
				at += chunk.byteLength
			}
			return { bytes, truncated }
		}),
	)
}

const collectTail = <E>(
	stream: Stream.Stream<Uint8Array, E>,
	maxBytes: number,
): Effect.Effect<CollectedOutput, E> => {
	const cap = Math.max(0, maxBytes)
	return Stream.runFold(
		stream,
		() => ({
			chunks: [] as Array<Uint8Array>,
			size: 0,
			ring: null as Uint8Array | null,
			writePos: 0,
			truncated: false,
		}),
		(state, chunk) => {
			if (chunk.byteLength === 0) {
				return state
			}
			if (cap === 0) {
				state.truncated = true
				return state
			}
			if (state.ring === null && state.size + chunk.byteLength <= cap) {
				state.chunks.push(chunk)
				state.size += chunk.byteLength
				return state
			}
			state.truncated = true
			if (state.ring === null) {
				const ring = new Uint8Array(cap)
				let pos = 0
				for (const prev of state.chunks) {
					ring.set(prev, pos)
					pos += prev.byteLength
				}
				state.chunks = []
				state.ring = ring
				state.writePos = pos % cap
			}
			const ring = state.ring
			if (chunk.byteLength >= cap) {
				ring.set(chunk.subarray(chunk.byteLength - cap), 0)
				state.writePos = 0
				state.size = cap
				return state
			}
			const firstLen = Math.min(chunk.byteLength, cap - state.writePos)
			ring.set(chunk.subarray(0, firstLen), state.writePos)
			const secondLen = chunk.byteLength - firstLen
			if (secondLen > 0) {
				ring.set(chunk.subarray(firstLen), 0)
			}
			state.writePos = (state.writePos + chunk.byteLength) % cap
			state.size = cap
			return state
		},
	).pipe(
		Effect.map(({ chunks, size, ring, writePos, truncated }) => {
			if (ring === null) {
				const bytes = new Uint8Array(size)
				let at = 0
				for (const chunk of chunks) {
					bytes.set(chunk, at)
					at += chunk.byteLength
				}
				return { bytes, truncated }
			}
			const bytes = new Uint8Array(cap)
			const tailLen = cap - writePos
			bytes.set(ring.subarray(writePos), 0)
			if (writePos > 0) {
				bytes.set(ring.subarray(0, writePos), tailLen)
			}
			return { bytes, truncated }
		}),
	)
}

const MISSING =
	/^Error response from daemon: (?:No such container|Container [0-9a-f]+ is not running)/mu

const missing = (ran: Ran) => ran.exitCode !== 0 && MISSING.test(text.decode(ran.stderr))

const GONE = /^Error response from daemon: No such container/u
const LEAVING = /^Error response from daemon: removal of container \S+ is already in progress/u

/** What a refused `docker rm` says of its containers: all gone or on their way out, or anything else. */
const removalOf = (ran: Ran) => {
	const lines = text
		.decode(ran.stderr)
		.trim()
		.split("\n")
		.filter((line) => !line.startsWith("WARNING"))
	return ran.exitCode === 0 ||
		lines.length === 0 ||
		!lines.every((line) => GONE.test(line) || LEAVING.test(line))
		? "answered"
		: lines.some((line) => LEAVING.test(line))
			? "leaving"
			: "gone"
}

/** What the docker command says when it cannot reach Docker. */
const UNREACHABLE =
	/^(?:Cannot connect to the Docker daemon|failed to connect to the docker API|error during connect).*/mu

const MAY_HAVE_RUN = new TextEncoder().encode("\nThe command may or may not have run.\n")

/**
 * Runs the command under a shell that leads the process group Docker starts it in, and keeps the
 * group's id in a file, so the command can be stopped: ending `docker exec` leaves it running.
 */
const TRACKED_COMMAND = 'echo $$ >"$0"; "$@"; code=$?; rm -f "$0"; exit $code'
const STOP_COMMAND = '[ ! -s "$0" ] || { kill -9 "-$(cat "$0")"; rm -f "$0"; }'

const safeName = (value: string) => value.replaceAll(/[^a-zA-Z0-9_.-]/gu, "-")

/** The Docker network a session's container joins: one the operator named, or one made for that session. */
export type ContainerNetwork =
	| { readonly type: "shared"; readonly name: string }
	| {
			readonly type: "per_session"
			readonly join: (session: string) => Effect.Effect<string, MachineFailed>
			readonly rejoin: (session: string) => Effect.Effect<void, MachineFailed>
			readonly leave: (session: string) => Effect.Effect<void>
	  }

export interface DockerProxyConfig {
	readonly url: string
	readonly urlForSession?: (session: string) => string
	/** Told the proxy URL of a container an earlier run of this runner started and that still runs. */
	readonly onSessionFound?: (session: string, url: string) => void
	readonly onSessionRemoved?: (session: string) => void
	readonly onRemoveAll?: () => void
	readonly noProxy?: string
	readonly addHost?: string
	readonly network?: ContainerNetwork
}

/** Bounds a session's container runs under. */
export interface ContainerLimits {
	/** Docker memory size, such as `4g`; swap is held to the same size. */
	readonly memory: string
	readonly pids: number
	/** Mounts the image's root read-only, with `/tmp` and `/run` as tmpfs. */
	readonly readOnlyRoot: boolean
}

export const DEFAULT_CONTAINER_LIMITS: ContainerLimits = {
	memory: "4g",
	pids: 4096,
	readOnlyRoot: false,
}

/**
 * The capabilities the machine's root keeps: setting mount ownership and the egress CA
 * (CHOWN, DAC_OVERRIDE, FOWNER, FSETID), dropping to the agent's user with setpriv (SETUID,
 * SETGID), and stopping the agent's processes (KILL).
 */
const CONTAINER_CAPABILITIES = [
	"CHOWN",
	"DAC_OVERRIDE",
	"FOWNER",
	"FSETID",
	"KILL",
	"SETGID",
	"SETUID",
] as const

const containerSecurityArgs = (limits: ContainerLimits): ReadonlyArray<string> => [
	"--cap-drop=ALL",
	...CONTAINER_CAPABILITIES.map((capability) => `--cap-add=${capability}`),
	"--security-opt=no-new-privileges",
	`--pids-limit=${limits.pids}`,
	`--memory=${limits.memory}`,
	`--memory-swap=${limits.memory}`,
	...(limits.readOnlyRoot ? ["--read-only", "--tmpfs=/tmp", "--tmpfs=/run"] : []),
]

/** The only platform Checkfu's sandbox image is built for; another host runs it under emulation. */
export const SANDBOX_IMAGE_PLATFORM = "linux/amd64"

/**
 * The platform a runner asks Docker for: the one named, else the sandbox image's own when the
 * runner uses it, else the host's (undefined).
 */
export const machinePlatform = (flags: {
	readonly image: string | undefined
	readonly platform: string | undefined
}): string | undefined =>
	flags.platform ?? (flags.image === undefined ? SANDBOX_IMAGE_PLATFORM : undefined)

/** What the runner's start line says about the platform, naming emulation on another host. */
export const describePlatform = (platform: string | undefined, hostArch: string): string => {
	if (platform === undefined) {
		return "the host's platform"
	}
	const native = { x64: "linux/amd64", arm64: "linux/arm64" }[hostArch]
	return native === undefined || native === platform
		? platform
		: `${platform}, emulated on this ${hostArch} host`
}

/** What the runner's machines can do beyond running work. */
export interface DockerMachines extends Machines {
	/** Removes machines an earlier run of this runner left with other host folders than it has now. */
	readonly removeOutdated: Effect.Effect<void, MachineFailed>
}

const MOUNTS_LABEL = "checkfu.mounts"

const decodeContainerConfig = Schema.decodeUnknownEffect(
	Schema.fromJsonString(
		Schema.Struct({
			Env: Schema.Array(Schema.String),
			Labels: Schema.Record(Schema.String, Schema.String),
		}),
	),
)

export const dockerMachines = (options: {
	readonly image: string
	/** The image's platform, such as linux/amd64, which Docker emulates on another host; the host's own when left out. */
	readonly platform?: string
	readonly environmentId: string
	readonly runnerId: string
	readonly limits?: ContainerLimits
	readonly proxy?: DockerProxyConfig
	readonly hostMounts?: ReadonlyArray<HostMount>
	/** The user id sessions write mounted folders as; the image's own when left out. */
	readonly writeAs?: number
	readonly maxStdoutBytes?: number
	readonly maxStderrBytes?: number
	readonly waiting?: DockerWaiting
}): Effect.Effect<DockerMachines, never, ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
		const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
		const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES
		const waiting = options.waiting ?? DOCKER_WAITING
		const execute = (
			args: ReadonlyArray<string | Redacted.Redacted<string>>,
			heard: (stderr: Uint8Array) => Effect.Effect<void>,
			stdin?: Uint8Array,
		) =>
			Effect.scoped(
				Effect.gen(function* () {
					const handle = yield* spawner.spawn(
						ChildProcess.make("docker", [...args], {
							extendEnv: true,
							env: { CHECKFU_RUNNER_KEY: undefined, CHECKFU_API_KEY: undefined },
							stdin: stdin === undefined ? "ignore" : Stream.succeed(stdin),
							stdout: "pipe",
							stderr: "pipe",
							forceKillAfter: waiting.stop,
						}),
					)
					const [stdout, stderr, exitCode] = yield* Effect.all(
						[
							collectHead(handle.stdout, maxStdoutBytes),
							collectTail(Stream.tap(handle.stderr, heard), maxStderrBytes),
							handle.exitCode,
						],
						{ concurrency: "unbounded" },
					)
					return {
						exitCode: Number(exitCode),
						stdout: stdout.bytes,
						stderr: stderr.bytes,
						stdoutTruncated: stdout.truncated,
						stderrTruncated: stderr.truncated,
					} satisfies Ran
				}),
			).pipe(
				Effect.mapError(
					(error) => new MachineFailed({ message: `Docker could not run: ${error.message}` }),
				),
			)

		const docker = (args: ReadonlyArray<string | Redacted.Redacted<string>>) =>
			waitForDocker(waiting, args, (heard) => execute(args, heard))

		let execs = 0
		/** Sessions whose machine this run started, found or removed. */
		const settled = new Set<string>()
		/** Sessions whose last start was given up, so a container Docker made after all is replaced. */
		const abandoned = new Set<string>()
		let toldOfUnknown = false
		const starts = new Map<string, Semaphore.Semaphore>()
		const ownLabels = [
			`checkfu.runner=${options.runnerId}`,
			`checkfu.environment=${options.environmentId}`,
		]
		const hostMounts = options.hostMounts ?? []
		const mountsDigest = hostMountsDigest(hostMounts, options.writeAs)
		const name = (session: string) =>
			`checkfu-${safeName(options.environmentId)}-${safeName(session)}`

		const network = options.proxy?.network
		const leaveNetwork = (session: string) =>
			network?.type === "per_session" ? network.leave(session) : Effect.void
		const afterRemoval = (session: string) =>
			Effect.andThen(
				Effect.sync(() => options.proxy?.onSessionRemoved?.(session)),
				leaveNetwork(session),
			)

		/** Asks again while something else removes one of them, and is done once all are gone. */
		const removeNamed = (containers: ReadonlyArray<string>) => {
			const args = ["rm", "-f", ...containers]
			return waitForDocker(waiting, args, (heard) =>
				Effect.repeat(execute(args, heard), {
					while: (ran) => removalOf(ran) === "leaving",
					schedule: Schedule.spaced("200 millis"),
				}),
			).pipe(
				Effect.map((ran) =>
					removalOf(ran) === "gone" ? { exitCode: 0, stdout: empty, stderr: empty } : ran,
				),
			)
		}

		const remove = (session: string) =>
			Effect.suspend(() => {
				settled.add(session)
				return removeNamed([name(session)])
			}).pipe(Effect.ensuring(afterRemoval(session)))

		/**
		 * Gives a container that outlived the run that started it its way out again: the proxy takes
		 * back the token the container was started with, and the forwarder joins its network. Only
		 * after the session's allowlist is known, so not when the runner starts.
		 */
		const reconnect = (session: string) =>
			Effect.gen(function* () {
				const proxy = options.proxy
				if (proxy?.onSessionFound === undefined || settled.has(session)) {
					return
				}
				const inspected = yield* docker([
					"inspect",
					"--type",
					"container",
					"-f",
					"{{json .Config}}",
					name(session),
				])
				const { Env, Labels } = yield* decodeContainerConfig(text.decode(inspected.stdout))
				const own = [...ownLabels, `checkfu.session=${session}`]
				const labels = new Set(Object.entries(Labels).map(([key, value]) => `${key}=${value}`))
				const url = Env.find((entry) => entry.startsWith("HTTP_PROXY="))
				if (url === undefined || !own.every((label) => labels.has(label))) {
					settled.add(session)
					return
				}
				// The machine may have been removed, and its token revoked, while Docker answered.
				if (settled.has(session)) {
					return
				}
				proxy.onSessionFound(session, url.slice("HTTP_PROXY=".length))
				const joined = network?.type === "per_session" ? network.rejoin(session) : Effect.void
				yield* Effect.map(joined, () => settled.add(session))
			}).pipe(Effect.ignore)

		const writeAs = (container: string): Effect.Effect<Ran, MachineFailed> =>
			options.writeAs === undefined
				? Effect.succeed({ exitCode: 0, stdout: empty, stderr: empty })
				: docker([
						"exec",
						container,
						"sh",
						"-c",
						WRITE_AS_SCRIPT,
						"write-as",
						String(options.writeAs),
					]).pipe(
						Effect.onExit((exit) =>
							Exit.isFailure(exit) || exit.value.exitCode !== 0
								? Effect.ignore(docker(["rm", "-f", container]))
								: Effect.void,
						),
					)

		const start = (session: string) =>
			Effect.gen(function* () {
				const container = name(session)
				const state = yield* docker([
					"inspect",
					"--type",
					"container",
					"-f",
					"{{.State.Running}}",
					container,
				])
				const running = text.decode(state.stdout).trim()
				const diagnostic = text.decode(state.stderr).trim()
				if (state.exitCode !== 0) {
					if (
						state.stderrTruncated ||
						/^error(?: response from daemon)?: no such (?:container|object): (.+)$/iu.exec(
							diagnostic,
						)?.[1] !== container
					) {
						return yield* new MachineFailed({
							message: `docker inspect: ${diagnostic || "could not determine machine state"}`,
						})
					}
				} else if (state.stdoutTruncated || (running !== "true" && running !== "false")) {
					return yield* new MachineFailed({ message: "docker inspect: invalid machine state" })
				} else if (running === "true" && !abandoned.has(session)) {
					yield* reconnect(session)
					return { exitCode: 0, stdout: empty, stderr: empty }
				}
				if (state.exitCode === 0) {
					const removed = yield* remove(session)
					if (removed.exitCode !== 0) {
						return removed
					}
				}
				settled.add(session)
				const sessionNetwork =
					options.proxy === undefined || network === undefined
						? undefined
						: network.type === "shared"
							? network.name
							: yield* network.join(session)
				const proxyUrl =
					options.proxy === undefined
						? undefined
						: (options.proxy.urlForSession?.(session) ?? options.proxy.url)
				const proxyArgs =
					options.proxy === undefined || proxyUrl === undefined
						? []
						: [
								"--add-host",
								options.proxy.addHost ?? "host.docker.internal:host-gateway",
								...(sessionNetwork === undefined ? [] : ["--network", sessionNetwork]),
								"-e",
								Redacted.make(`HTTP_PROXY=${proxyUrl}`),
								"-e",
								Redacted.make(`HTTPS_PROXY=${proxyUrl}`),
								"-e",
								Redacted.make(`http_proxy=${proxyUrl}`),
								"-e",
								Redacted.make(`https_proxy=${proxyUrl}`),
								"-e",
								"NODE_USE_ENV_PROXY=1",
								// git reaches GitHub through Checkfu, which adds a mounted repository's token.
								"-e",
								"GIT_CONFIG_COUNT=1",
								"-e",
								`GIT_CONFIG_KEY_0=url.${WORKSPACE_RELAY_ORIGIN}/github.com/.insteadOf`,
								"-e",
								"GIT_CONFIG_VALUE_0=https://github.com/",
								...(options.proxy.noProxy === undefined
									? []
									: [
											"-e",
											`NO_PROXY=${options.proxy.noProxy}`,
											"-e",
											`no_proxy=${options.proxy.noProxy}`,
										]),
							]
				return yield* docker([
					"run",
					"-d",
					"--name",
					container,
					...ownLabels.flatMap((label) => ["--label", label]),
					"--label",
					`checkfu.session=${session}`,
					...(mountsDigest === "" ? [] : ["--label", `${MOUNTS_LABEL}=${mountsDigest}`]),
					...hostMountArgs(hostMounts),
					...containerSecurityArgs(options.limits ?? DEFAULT_CONTAINER_LIMITS),
					"-e",
					`${MACHINE_ID_ENV}=${randomUUID()}`,
					...proxyArgs,
					...(options.platform === undefined ? [] : ["--platform", options.platform]),
					options.image,
					"sh",
					"-c",
					MACHINE_ENTRYPOINT_SCRIPT,
				]).pipe(
					Effect.filterOrElse(
						(ran) => ran.exitCode !== 0,
						() => writeAs(container),
					),
					Effect.onExit((exit) => {
						if (Exit.isSuccess(exit)) {
							if (exit.value.exitCode !== 0) {
								return afterRemoval(session)
							}
							abandoned.delete(session)
							return Effect.void
						}
						abandoned.add(session)
						return docker(["rm", "-f", container]).pipe(
							Effect.timeout(CLEANUP_TIMEOUT),
							Effect.ignore,
							Effect.andThen(afterRemoval(session)),
						)
					}),
				)
			})

		const exec = (session: string, command: MachineCommand) =>
			Effect.suspend(() => {
				const group = `/run/checkfu-exec-${(execs += 1)}`
				return execute(
					[
						"exec",
						...(command.stdin === undefined ? [] : ["-i"]),
						...(command.cwd === null ? [] : ["-w", command.cwd]),
						...Object.entries(command.env).flatMap(([key, value]) => [
							"-e",
							Redacted.make(`${key}=${value}`),
						]),
						name(session),
						"sh",
						"-c",
						TRACKED_COMMAND,
						group,
						...command.argv.map((arg) => Redacted.make(arg)),
					],
					() => Effect.void,
					command.stdin,
				).pipe(
					Effect.onInterrupt(() =>
						docker(["exec", name(session), "sh", "-c", STOP_COMMAND, group]).pipe(
							Effect.timeout("10 seconds"),
							Effect.ignore,
						),
					),
				)
			}).pipe(
				(command) => Effect.andThen(reconnect(session), command),
				Effect.flatMap((ran) =>
					Effect.gen(function* () {
						// The command's own stderr can say the same, so Docker is asked.
						const unanswered = ran.exitCode !== 0 && UNREACHABLE.test(text.decode(ran.stderr))
						if (!missing(ran) && !unanswered) {
							return ran
						}
						const state = yield* docker(["inspect", "-f", "{{.State.Running}}", name(session)])
						if (text.decode(state.stdout).trim() === "true") {
							return unanswered
								? { ...ran, stderr: Buffer.concat([ran.stderr, MAY_HAVE_RUN]) }
								: ran
						}
						const reason = UNREACHABLE.exec(text.decode(state.stderr))?.[0]
						if (reason === undefined && !settled.has(session) && !toldOfUnknown) {
							toldOfUnknown = true
							yield* waiting.log(
								`This machine has no container for session ${session}. An earlier runner may have ended with it, or another machine runs a runner with the same name (${options.runnerId}): give each machine its own --runner-id.`,
							)
						}
						return yield* new MachineFailed({
							message:
								reason === undefined
									? "The session's machine is not running on this runner."
									: `Docker does not answer on the runner's machine: ${reason}`,
						})
					}),
				),
			)

		const listOwn = (args: ReadonlyArray<string>) =>
			Effect.gen(function* () {
				const listed = yield* docker([
					"ps",
					...args,
					"--no-trunc",
					...ownLabels.flatMap((label) => ["--filter", `label=${label}`]),
				])
				if (listed.stdoutTruncated) {
					return yield* new MachineFailed({ message: "docker ps: incomplete container list" })
				}
				if (listed.exitCode !== 0) {
					return yield* new MachineFailed({
						message: `docker ps: ${text.decode(listed.stderr).trim()}`,
					})
				}
				return text
					.decode(listed.stdout)
					.split("\n")
					.map((line) => line.trim())
					.filter((line) => line !== "")
			})

		const removeContainers = (ids: ReadonlyArray<string>) =>
			Effect.gen(function* () {
				if (ids.length === 0) {
					return
				}
				const removed = yield* removeNamed(ids)
				if (removed.exitCode !== 0) {
					return yield* new MachineFailed({
						message: `docker rm: ${text.decode(removed.stderr).trim() || "could not remove machines"}`,
					})
				}
			})

		const removeAll = Effect.flatMap(listOwn(["-aq"]), removeContainers).pipe(
			Effect.ensuring(Effect.sync(() => options.proxy?.onRemoveAll?.())),
		)

		const removeOutdated = Effect.flatMap(
			listOwn(["-a", "--format", `{{.ID}} {{.Label "${MOUNTS_LABEL}"}}`]),
			(lines) =>
				Effect.forEach(
					lines,
					(line) => {
						const [id = "", digest = ""] = line.split(" ")
						return digest === mountsDigest ? Effect.void : removeContainers([id])
					},
					{ discard: true },
				),
		)

		return {
			// One at a time for a session: a start that was given up still removes its container.
			start: (session) =>
				Effect.suspend(() => {
					const turn = starts.get(session) ?? Semaphore.makeUnsafe(1)
					starts.set(session, turn)
					return turn.withPermits(1)(start(session))
				}),
			exec,
			remove,
			removeAll,
			removeOutdated,
		} satisfies DockerMachines
	})
