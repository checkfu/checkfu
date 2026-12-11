import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"

export class MachineFailed extends Data.TaggedError("MachineFailed")<{
	readonly message: string
}> {}

export interface Ran {
	readonly exitCode: number
	readonly stdout: Uint8Array
	readonly stderr: Uint8Array
}

export interface MachineCommand {
	readonly argv: ReadonlyArray<string>
	readonly cwd: string | null
	readonly env: Readonly<Record<string, string>>
	readonly stdin: Uint8Array | undefined
}

export interface Machines {
	readonly start: (session: string) => Effect.Effect<Ran, MachineFailed>
	readonly exec: (session: string, command: MachineCommand) => Effect.Effect<Ran, MachineFailed>
	readonly remove: (session: string) => Effect.Effect<Ran, MachineFailed>
	readonly removeAll: Effect.Effect<void, MachineFailed>
}

const text = new TextDecoder()
const empty = new Uint8Array()

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
	Stream.runFold(
		stream,
		() => [] as Array<Uint8Array>,
		(chunks, chunk) => {
			chunks.push(chunk)
			return chunks
		},
	).pipe(
		Effect.map((chunks) => {
			const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0))
			let at = 0
			for (const chunk of chunks) {
				bytes.set(chunk, at)
				at += chunk.byteLength
			}
			return bytes
		}),
	)

const MISSING =
	/^Error response from daemon: (?:No such container|Container [0-9a-f]+ is not running)/mu

const missing = (ran: Ran) => ran.exitCode !== 0 && MISSING.test(text.decode(ran.stderr))

const safeName = (value: string) => value.replaceAll(/[^a-zA-Z0-9_.-]/gu, "-")

export const WORKSPACE_AGENT_UID = 1002
export const WORKSPACE_AGENT_CONTROL_DIR = "/run/checkfu-workspace-agent"

export interface DockerProxyConfig {
	readonly url: string
	readonly urlForSession?: (session: string) => string
	readonly noProxy?: string
	readonly addHost?: string
	readonly network?: string
}

export const dockerMachines = (options: {
	readonly image: string
	readonly environmentId: string
	readonly runnerId: string
	readonly proxy?: DockerProxyConfig
}): Effect.Effect<Machines, never, ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
		const docker = (args: ReadonlyArray<string>, stdin?: Uint8Array) =>
			Effect.scoped(
				Effect.gen(function* () {
					const handle = yield* spawner.spawn(
						ChildProcess.make("docker", [...args], {
							extendEnv: true,
							env: { CHECKFU_RUNNER_KEY: undefined, CHECKFU_API_KEY: undefined },
							stdin: stdin === undefined ? "ignore" : Stream.succeed(stdin),
							stdout: "pipe",
							stderr: "pipe",
						}),
					)
					const [stdout, stderr, exitCode] = yield* Effect.all(
						[collect(handle.stdout), collect(handle.stderr), handle.exitCode],
						{ concurrency: "unbounded" },
					)
					return { exitCode: Number(exitCode), stdout, stderr } satisfies Ran
				}),
			).pipe(
				Effect.mapError(
					(error) => new MachineFailed({ message: `Docker could not run: ${error.message}` }),
				),
			)

		const runnerLabel = `checkfu.runner=${options.runnerId}`
		const name = (session: string) =>
			`checkfu-${safeName(options.environmentId)}-${safeName(session)}`

		const remove = (session: string) =>
			Effect.map(docker(["rm", "-f", name(session)]), (ran) =>
				missing(ran) ? { exitCode: 0, stdout: empty, stderr: empty } : ran,
			)

		const start = (session: string) =>
			Effect.gen(function* () {
				const container = name(session)
				const state = yield* docker(["inspect", "-f", "{{.State.Running}}", container])
				if (state.exitCode === 0 && text.decode(state.stdout).trim() === "true") {
					return { exitCode: 0, stdout: empty, stderr: empty }
				}
				if (state.exitCode === 0) {
					const removed = yield* remove(session)
					if (removed.exitCode !== 0) {
						return removed
					}
				}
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
								...(options.proxy.network === undefined
									? []
									: ["--network", options.proxy.network]),
								"-e",
								`HTTP_PROXY=${proxyUrl}`,
								"-e",
								`HTTPS_PROXY=${proxyUrl}`,
								"-e",
								`http_proxy=${proxyUrl}`,
								"-e",
								`https_proxy=${proxyUrl}`,
								"-e",
								"NODE_USE_ENV_PROXY=1",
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
					"--label",
					runnerLabel,
					"--label",
					`checkfu.environment=${options.environmentId}`,
					"--label",
					`checkfu.session=${session}`,
					...proxyArgs,
					options.image,
					"sleep",
					"infinity",
				])
			})

		const exec = (session: string, command: MachineCommand) =>
			docker(
				[
					"exec",
					...(command.stdin === undefined ? [] : ["-i"]),
					...(command.cwd === null ? [] : ["-w", command.cwd]),
					...Object.entries(command.env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
					name(session),
					...command.argv,
				],
				command.stdin,
			).pipe(
				Effect.filterOrFail(
					(ran) => !missing(ran),
					() =>
						new MachineFailed({ message: "The session's machine is not running on this runner." }),
				),
			)

		const removeAll = Effect.gen(function* () {
			const listed = yield* docker(["ps", "-aq", "--no-trunc", "--filter", `label=${runnerLabel}`])
			if (listed.exitCode !== 0) {
				return yield* new MachineFailed({
					message: `docker ps: ${text.decode(listed.stderr).trim()}`,
				})
			}
			const ids = text
				.decode(listed.stdout)
				.split(/\s+/u)
				.filter((id) => id !== "")
			if (ids.length > 0) {
				yield* docker(["rm", "-f", ...ids])
			}
		})

		return { start, exec, remove, removeAll } satisfies Machines
	})
