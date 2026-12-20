import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"

/** The name session containers reach the runner's egress proxy by, on the runner's own network. */
export const EGRESS_ALIAS = "checkfu-egress"

/**
 * Forwards each connection on a port to a host and port, the runner's host where the egress
 * proxy listens. It runs in a container on both the default bridge and the runner's internal
 * network, which is the only way out of that network.
 */
export const FORWARD_SCRIPT = `const net = require("node:net")
const [host, port, listen] = [process.argv[1], Number(process.argv[2]), Number(process.argv[3])]
net.createServer((client) => {
	const upstream = net.connect(port, host)
	const close = () => { client.destroy(); upstream.destroy() }
	client.on("error", close)
	upstream.on("error", close)
	client.pipe(upstream).pipe(client)
}).listen(listen, "0.0.0.0")`

export class EgressNetworkFailed extends Data.TaggedError("EgressNetworkFailed")<{
	readonly message: string
}> {}

const safeName = (value: string) => value.replaceAll(/[^a-zA-Z0-9_.-]/gu, "-")

export interface EgressNetworkOptions {
	readonly runnerId: string
	readonly image: string
	readonly platform?: string
	/** The host name the forwarder reaches the runner's host by. */
	readonly proxyHost: string
	readonly proxyPort: number
}

/** The Docker network session containers run on, and the forwarder that is its only way out. */
export interface EgressNetwork {
	readonly network: string
	readonly forwarder: string
}

const egressNetworkNames = (runnerId: string): EgressNetwork => ({
	network: `checkfu-runner-${safeName(runnerId)}`,
	forwarder: `checkfu-runner-${safeName(runnerId)}-egress`,
})

/**
 * Makes an internal Docker network, which has no route out, and a forwarder to the runner's
 * egress proxy on it, so a session's process that ignores the proxy settings reaches nothing.
 * Both are removed when the scope closes.
 */
export const scopedEgressNetwork = (options: EgressNetworkOptions) =>
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
		const docker = (args: ReadonlyArray<string>) =>
			Effect.scoped(
				Effect.gen(function* () {
					const handle = yield* spawner.spawn(
						ChildProcess.make("docker", [...args], {
							extendEnv: true,
							env: { CHECKFU_RUNNER_KEY: undefined, CHECKFU_API_KEY: undefined },
							stdin: "ignore",
							stdout: "ignore",
							stderr: "pipe",
						}),
					)
					const [stderr, exitCode] = yield* Effect.all(
						[Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
						{ concurrency: "unbounded" },
					)
					return { exitCode: Number(exitCode), stderr: stderr.trim() }
				}),
			).pipe(Effect.catch((error) => Effect.succeed({ exitCode: -1, stderr: error.message })))
		const required = (step: string, args: ReadonlyArray<string>) =>
			Effect.flatMap(docker(args), (ran) =>
				ran.exitCode === 0
					? Effect.void
					: Effect.fail(new EgressNetworkFailed({ message: `${step}: ${ran.stderr}` })),
			)
		const names = egressNetworkNames(options.runnerId)
		const label = `checkfu.runner-egress=${options.runnerId}`
		const removeBoth = Effect.andThen(
			docker(["rm", "-f", names.forwarder]),
			docker(["network", "rm", names.network]),
		)
		return yield* Effect.acquireRelease(
			Effect.gen(function* () {
				yield* removeBoth
				yield* required("Could not make the runner's internal Docker network", [
					"network",
					"create",
					"--internal",
					"--label",
					label,
					names.network,
				])
				yield* required("Could not start the runner's egress forwarder", [
					"run",
					"-d",
					"--name",
					names.forwarder,
					"--label",
					label,
					"--add-host",
					"host.docker.internal:host-gateway",
					"--cap-drop=ALL",
					"--security-opt=no-new-privileges",
					"--read-only",
					"--user=65534",
					"--memory=128m",
					"--pids-limit=64",
					...(options.platform === undefined ? [] : ["--platform", options.platform]),
					"--entrypoint",
					"node",
					options.image,
					"-e",
					FORWARD_SCRIPT,
					options.proxyHost,
					String(options.proxyPort),
					String(options.proxyPort),
				]).pipe(Effect.tapError(() => removeBoth))
				yield* required("Could not join the egress forwarder to the runner's network", [
					"network",
					"connect",
					"--alias",
					EGRESS_ALIAS,
					names.network,
					names.forwarder,
				]).pipe(Effect.tapError(() => removeBoth))
				return names
			}),
			() => Effect.asVoid(removeBoth),
		)
	})
