import { request } from "node:http"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { DOCKER_WAITING, waitForDocker } from "./DockerWait.ts"
import type { DockerWaiting } from "./DockerWait.ts"
import { PROXY_CHALLENGE } from "./EgressProxy.ts"

/** The name session containers reach the runner's egress proxy by, on each session's own network. */
export const EGRESS_ALIAS = "checkfu-egress"

/**
 * The port the forwarder listens on. It is the same for every run of the runner, so a container
 * that outlives one run finds the next run's proxy at the address it was started with.
 */
export const EGRESS_PORT = 3128

/**
 * Forwards each connection on a port to a host and port, the runner's host where the egress
 * proxy listens. It runs in a container on the default bridge and on each session's internal
 * network, and is the only way out of those networks.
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

class EgressNetworkFailed extends Data.TaggedError("EgressNetworkFailed")<{
	readonly message: string
}> {}

class RunnerNameTaken extends Data.TaggedError("RunnerNameTaken")<{
	readonly message: string
}> {}

const safeName = (value: string) => value.replaceAll(/[^a-zA-Z0-9_.-]/gu, "-")

const decodeCmd = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** Whether a runner's egress proxy answers on this machine's port. */
const isRunnerProxy = (port: string) =>
	Effect.callback<boolean>((resume) => {
		const asked = request({ host: "127.0.0.1", port, timeout: 2000 }, (response) => {
			response.resume()
			resume(Effect.succeed(response.headers["proxy-authenticate"] === PROXY_CHALLENGE))
		})
		asked.on("timeout", () => asked.destroy())
		asked.on("error", () => resume(Effect.succeed(false)))
		asked.end()
		return Effect.sync(() => asked.destroy())
	})

export interface EgressNetworkOptions {
	readonly runnerId: string
	readonly environmentId: string
	readonly image: string
	readonly platform?: string
	/** The host name the forwarder reaches the runner's host by. */
	readonly proxyHost: string
	readonly proxyPort: number
	readonly waiting?: DockerWaiting
}

/**
 * The forwarder that is the only way out of each session's network, and the networks
 * themselves: one for each session, so a session reaches no other session's container.
 */
interface EgressNetwork {
	readonly forwarder: string
	/** Makes the session's own internal network with the forwarder on it, and answers its name. */
	readonly join: (session: string) => Effect.Effect<string, EgressNetworkFailed>
	/** Puts the forwarder on the network the session's running container is already on. */
	readonly rejoin: (session: string) => Effect.Effect<void, EgressNetworkFailed>
	/** Removes the session's network once its container is gone. */
	readonly leave: (session: string) => Effect.Effect<void>
}

/**
 * Starts a forwarder to the runner's egress proxy, and makes each session an internal Docker
 * network, which has no route out, with that forwarder as the only other thing on it. A session's
 * process that ignores the proxy settings reaches nothing, another session's container included.
 * The forwarder and every network are removed when the scope closes.
 */
export const scopedEgressNetwork = (options: EgressNetworkOptions) =>
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
		const waiting = options.waiting ?? DOCKER_WAITING
		const docker = (args: ReadonlyArray<string>) =>
			waitForDocker(waiting, args, (heard) =>
				Effect.scoped(
					Effect.gen(function* () {
						const handle = yield* spawner.spawn(
							ChildProcess.make("docker", [...args], {
								extendEnv: true,
								env: { CHECKFU_RUNNER_KEY: undefined, CHECKFU_API_KEY: undefined },
								stdin: "ignore",
								stdout: "pipe",
								stderr: "pipe",
								forceKillAfter: waiting.stop,
							}),
						)
						const [stdout, stderr, exitCode] = yield* Effect.all(
							[
								Stream.mkString(Stream.decodeText(handle.stdout)),
								Stream.mkString(Stream.decodeText(Stream.tap(handle.stderr, heard))),
								handle.exitCode,
							],
							{ concurrency: "unbounded" },
						)
						return { exitCode: Number(exitCode), stdout, stderr: stderr.trim() }
					}),
				),
			).pipe(
				Effect.catch((error) =>
					Effect.succeed({ exitCode: -1, stdout: "", stderr: error.message }),
				),
			)
		const required = (step: string, args: ReadonlyArray<string>) =>
			Effect.flatMap(docker(args), (ran) =>
				ran.exitCode === 0
					? Effect.void
					: Effect.fail(new EgressNetworkFailed({ message: `${step}: ${ran.stderr}` })),
			)
		const prefix = `checkfu-runner-${safeName(options.runnerId)}-${safeName(options.environmentId)}`
		const forwarder = `${prefix}-egress`
		const label = `checkfu.runner-egress=${options.runnerId}/${options.environmentId}`
		const networkOf = (session: string) => `${prefix}-session-${safeName(session)}`
		const removeNetwork = (network: string) =>
			Effect.andThen(
				docker(["network", "disconnect", "-f", network, forwarder]),
				docker(["network", "rm", network]),
			)
		const removeAll = Effect.gen(function* () {
			yield* docker(["rm", "-f", forwarder])
			const listed = yield* docker(["network", "ls", "-q", "--filter", `label=${label}`])
			const ids = listed.stdout.split(/\s+/u).filter((id) => id !== "")
			if (listed.exitCode === 0 && ids.length > 0) {
				yield* docker(["network", "rm", ...ids])
			}
		})
		const named = yield* docker([
			"inspect",
			"--type",
			"container",
			"-f",
			"{{if .State.Running}}{{json .Config.Cmd}}{{end}}",
			forwarder,
		])
		const port = Option.getOrUndefined(decodeCmd(named.stdout))?.at(-2)
		// A killed runner leaves its forwarder too, and this one may have been given the same port.
		if (port !== undefined && port !== String(options.proxyPort) && (yield* isRunnerProxy(port))) {
			return yield* new RunnerNameTaken({
				message: `A runner named ${options.runnerId} already serves this environment on this machine. Stop it first, or give this one another name with --runner-id.`,
			})
		}
		yield* Effect.acquireRelease(
			Effect.gen(function* () {
				yield* removeAll
				yield* required("Could not start the runner's egress forwarder", [
					"run",
					"-d",
					"--name",
					forwarder,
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
					String(EGRESS_PORT),
				]).pipe(Effect.tapError(() => removeAll))
			}),
			() => removeAll,
		)
		const connect = (network: string) =>
			required("Could not join the egress forwarder to the session's network", [
				"network",
				"connect",
				"--alias",
				EGRESS_ALIAS,
				network,
				forwarder,
			])
		// Docker leaves it stopped after Docker itself restarted; starting one that runs changes nothing.
		const startForwarder = required(
			"The runner's egress forwarder stopped and could not start again, so restart the runner",
			["start", forwarder],
		)
		const join = (session: string) =>
			Effect.gen(function* () {
				yield* startForwarder
				const network = networkOf(session)
				yield* removeNetwork(network)
				yield* required("Could not make the session's internal Docker network", [
					"network",
					"create",
					"--internal",
					"--label",
					label,
					network,
				])
				yield* connect(network).pipe(Effect.tapError(() => docker(["network", "rm", network])))
				return network
			})
		return {
			forwarder,
			join,
			rejoin: (session) => Effect.andThen(startForwarder, connect(networkOf(session))),
			leave: (session) => Effect.asVoid(removeNetwork(networkOf(session))),
		} satisfies EgressNetwork
	})
