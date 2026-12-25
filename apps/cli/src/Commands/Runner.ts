import { execFile } from "node:child_process"
import { arch, hostname } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Config from "effect/Config"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stdio from "effect/Stdio"
import { EnvironmentId } from "@checkfu/sdk/Schemas"
import { isSendableApiKey, resolveBaseUrl } from "../Client.ts"
import { configError } from "../Errors.ts"
import { COMMAND } from "../Invocation.ts"
import { RootCommand } from "../RootCommand.ts"
import { readSavedConnection } from "../SavedConnection.ts"
import {
	DEFAULT_CONTAINER_LIMITS,
	describePlatform,
	dockerMachines,
	machinePlatform,
} from "../SelfHosted/Docker.ts"
import { MachineFailed } from "../SelfHosted/Machines.ts"
import type { ContainerNetwork } from "../SelfHosted/Docker.ts"
import {
	describeEgress,
	operatorAllowlist,
	sessionAllowlists,
} from "../SelfHosted/SessionAllowlists.ts"
import { DOCKER_WAITING } from "../SelfHosted/DockerWait.ts"
import { EGRESS_ALIAS, EGRESS_PORT, scopedEgressNetwork } from "../SelfHosted/EgressNetwork.ts"
import { scopedRunnerEgressProxy } from "../SelfHosted/EgressProxy.ts"
import { MAX_HOST_MOUNTS, resolveHostMounts } from "../SelfHosted/HostMounts.ts"
import { serve } from "../SelfHosted/Serve.ts"
import { checkoutRoot } from "../Standalone.ts"
import { makeWorkClient } from "../SelfHosted/Work.ts"
import { withSigintHandler } from "../Signals.ts"
import { escapeTerminalControlCharacters, writeStderrLine } from "../TerminalOutput.ts"

const RUNNER_KEY_ENV = "CHECKFU_RUNNER_KEY"
const SANDBOX_IMAGE_REPOSITORY = "ghcr.io/checkfu/sandbox"

const MEMORY_SIZE = /^[1-9][0-9]*[mg]$/u

declare const CHECKFU_RUNNER_IMAGE_TAG: string | undefined

const runnerKey = Effect.gen(function* () {
	const key = yield* Config.option(Config.Redacted(RUNNER_KEY_ENV)).pipe(
		Effect.mapError((error) => configError(`Failed to read ${RUNNER_KEY_ENV}: ${error.message}`)),
	)
	const value = Option.getOrUndefined(Option.map(key, (secret) => Redacted.value(secret).trim()))
	if (value === undefined || value === "") {
		return yield* configError(
			`Missing ${RUNNER_KEY_ENV}. Create one with \`${COMMAND} environments create-runner-key --environment-id <id>\` and export it.`,
		)
	}
	if (!isSendableApiKey(value)) {
		return yield* configError(`${RUNNER_KEY_ENV} must be printable ASCII with no spaces.`)
	}
	return Redacted.make(value)
})

const runFile = promisify(execFile)

const defaultImage = Effect.tryPromise({
	try: async () => {
		if (typeof CHECKFU_RUNNER_IMAGE_TAG === "string") {
			return CHECKFU_RUNNER_IMAGE_TAG
		}
		const { stdout } = await runFile(
			"bun",
			["--no-env-file", join(checkoutRoot, "apps", "cli", "scripts", "Image.ts")],
			{ cwd: checkoutRoot, timeout: 60_000 },
		)
		return stdout.trim()
	},
	catch: () => configError("This build of the CLI cannot name the sandbox image; pass --image."),
}).pipe(Effect.map((tag) => `${SANDBOX_IMAGE_REPOSITORY}:${tag}`))

export const runnerCommand = Command.make(
	"runner",
	{
		environment: Flag.String("environment").pipe(
			Flag.withMetavar("ID"),
			Flag.withDescription("ID of the self_hosted environment to run machines for"),
		),
		image: Flag.String("image").pipe(
			Flag.withMetavar("IMAGE"),
			Flag.withDescription(
				"Docker image for session machines (defaults to the Checkfu sandbox image)",
			),
			Flag.optional,
		),
		platform: Flag.String("platform").pipe(
			Flag.withMetavar("PLATFORM"),
			Flag.withDescription(
				"Platform to run the image for, such as linux/arm64 (defaults to linux/amd64 for the Checkfu sandbox image, the host's for --image)",
			),
			Flag.optional,
		),
		capacity: Flag.Int("capacity").pipe(
			Flag.withDefault(16),
			Flag.withDescription("Most work items to run at once (1-16)"),
		),
		runnerId: Flag.String("runner-id").pipe(
			Flag.withMetavar("ID"),
			Flag.withDescription("Name this runner reports (defaults to the host name)"),
			Flag.optional,
		),
		proxyHost: Flag.String("proxy-host").pipe(
			Flag.withDefault("0.0.0.0"),
			Flag.withDescription("Bind host for the local egress and Checkfu relay proxy"),
		),
		proxyPort: Flag.Int("proxy-port").pipe(
			Flag.withDefault(0),
			Flag.withDescription("Bind port for the local egress and relay proxy (0 for ephemeral)"),
		),
		containerProxyHost: Flag.String("container-proxy-host").pipe(
			Flag.withDefault("host.docker.internal"),
			Flag.withDescription(
				"Host name the runner's egress forwarder, or containers on your own --network, use to reach the egress proxy",
			),
		),
		network: Flag.String("network").pipe(
			Flag.withMetavar("NETWORK"),
			Flag.withDescription(
				"Docker network for session containers, which you isolate yourself; by default the runner makes each session an internal network whose only way out is its egress proxy",
			),
			Flag.optional,
		),
		allowedHosts: Flag.String("allowed-hosts").pipe(
			Flag.withMetavar("HOSTS"),
			Flag.withDescription(
				"Comma-separated hosts every session is narrowed to (empty blocks all egress); by default each environment's networking decides",
			),
			Flag.optional,
		),
		mount: Flag.String("mount").pipe(
			Flag.withMetavar("PATH:NAME[:rw]"),
			Flag.withDescription(
				`Folder of this machine every session sees at /mnt/host/NAME, read-only unless :rw follows (up to ${MAX_HOST_MOUNTS} times). An environment's setup packages install as root and can write to a :rw folder too`,
			),
			Flag.atMost(MAX_HOST_MOUNTS),
			Flag.withDefault([]),
		),
		memory: Flag.String("memory").pipe(
			Flag.withMetavar("SIZE"),
			Flag.withDefault(DEFAULT_CONTAINER_LIMITS.memory),
			Flag.withDescription("Memory each session container may use, swap included (e.g. 4g)"),
		),
		pidsLimit: Flag.Int("pids-limit").pipe(
			Flag.withDefault(DEFAULT_CONTAINER_LIMITS.pids),
			Flag.withDescription("Most processes each session container may run"),
		),
		readOnlyRoot: Flag.Boolean("read-only-root").pipe(
			Flag.withDefault(DEFAULT_CONTAINER_LIMITS.readOnlyRoot),
			Flag.withDescription(
				"Mount each container's image read-only, with /tmp and /run in memory (package setup cannot install then)",
			),
		),
	},
	(flags) =>
		Effect.scoped(
			Effect.gen(function* () {
				if (flags.capacity < 1 || flags.capacity > 16) {
					return yield* configError("--capacity must be between 1 and 16.")
				}
				if (!MEMORY_SIZE.test(flags.memory)) {
					return yield* configError("--memory must be a size such as 512m or 4g.")
				}
				if (flags.pidsLimit < 64) {
					return yield* configError("--pids-limit must be at least 64.")
				}
				if (flags.proxyPort < 0 || flags.proxyPort > 65_535) {
					return yield* configError("--proxy-port must be between 0 and 65535.")
				}
				const hostMounts = yield* resolveHostMounts(flags.mount)
				// Docker on a Mac or Windows already writes a mounted folder as the person running it.
				const writeAs =
					process.platform === "linux" && hostMounts.some(({ access }) => access === "read_write")
						? process.getuid?.()
						: undefined
				if (writeAs === 0) {
					return yield* configError(
						"--mount with :rw needs a runner that does not run as root, so sessions do not write as root.",
					)
				}
				if (writeAs !== undefined && flags.readOnlyRoot) {
					return yield* configError(
						"--mount with :rw cannot be used with --read-only-root: the container's user takes your user id.",
					)
				}
				const environmentId = yield* Schema.decodeEffect(EnvironmentId)(flags.environment).pipe(
					Effect.mapError(() => configError("--environment must be an environment ID.")),
				)
				const root = yield* RootCommand
				const key = yield* runnerKey
				const baseUrl = yield* resolveBaseUrl(root.baseUrl, readSavedConnection)
				const image = Option.isSome(flags.image) ? flags.image.value : yield* defaultImage
				const platform = machinePlatform({
					image: Option.getOrUndefined(flags.image),
					platform: Option.getOrUndefined(flags.platform),
				})
				const runnerId = Option.getOrElse(flags.runnerId, () => hostname()).slice(0, 128)
				const operator = operatorAllowlist(Option.getOrUndefined(flags.allowedHosts))
				const allowlists = sessionAllowlists(operator)
				const ownNetwork = Option.getOrUndefined(flags.network)
				const stdio = yield* Stdio.Stdio
				const log = (line: string) =>
					Effect.ignore(
						Effect.provideService(
							writeStderrLine(escapeTerminalControlCharacters(line)),
							Stdio.Stdio,
							stdio,
						),
					)
				const waiting = { ...DOCKER_WAITING, log }
				const proxy = yield* scopedRunnerEgressProxy({
					baseUrl,
					environmentId,
					runnerKey: key,
					allowedHosts: allowlists.of,
					host: flags.proxyHost,
					port: flags.proxyPort,
					...(ownNetwork === undefined
						? { containerHost: EGRESS_ALIAS, containerPort: EGRESS_PORT }
						: { containerHost: flags.containerProxyHost }),
					requireSessionTokens: true,
				}).pipe(Effect.mapError((error) => configError(error.message)))
				const network: ContainerNetwork =
					ownNetwork === undefined
						? yield* scopedEgressNetwork({
								runnerId,
								environmentId,
								image,
								...(platform === undefined ? {} : { platform }),
								proxyHost: flags.containerProxyHost,
								proxyPort: proxy.port,
								waiting,
							}).pipe(
								Effect.mapBoth({
									onSuccess: (egress): ContainerNetwork => ({
										type: "per_session",
										join: (session) =>
											Effect.mapError(
												egress.join(session),
												(error) => new MachineFailed({ message: error.message }),
											),
										rejoin: (session) =>
											Effect.mapError(
												egress.rejoin(session),
												(error) => new MachineFailed({ message: error.message }),
											),
										leave: egress.leave,
									}),
									onFailure: (error) =>
										configError(
											error._tag === "RunnerNameTaken"
												? error.message
												: `${error.message}. Without it a session's processes could reach the network around the egress proxy, so the runner did not start. Pass --network to name a Docker network you isolate yourself.`,
										),
								}),
							)
						: { type: "shared", name: ownNetwork }
				const work = yield* makeWorkClient({
					baseUrl,
					environmentId,
					runnerId,
					key,
					mounts: hostMounts.map(({ name, access }) => ({ name, access })),
				})
				const machines = yield* dockerMachines({
					waiting,
					image,
					...(platform === undefined ? {} : { platform }),
					environmentId,
					runnerId,
					hostMounts,
					...(writeAs === undefined ? {} : { writeAs }),
					limits: {
						memory: flags.memory,
						pids: flags.pidsLimit,
						readOnlyRoot: flags.readOnlyRoot,
					},
					proxy: {
						url: proxy.containerUrl,
						urlForSession: proxy.sessionContainerUrl,
						onSessionFound: proxy.restoreSessionToken,
						onSessionRemoved: proxy.revokeSession,
						onRemoveAll: proxy.clearSessionTokens,
						noProxy: "localhost,127.0.0.1",
						network,
					},
				})
				const stop = yield* Deferred.make<void>()
				const start = Effect.gen(function* () {
					yield* machines.removeOutdated.pipe(
						Effect.mapError((error) =>
							configError(
								`Could not remove the machines an earlier runner left with other folders: ${error.message}`,
							),
						),
					)
					yield* log(
						`Runner ${runnerId} is serving environment ${flags.environment} at ${baseUrl} with ${image} for ${describePlatform(platform, arch())} (egress proxy ${proxy.url}, ${describeEgress(operator)}, ${ownNetwork === undefined ? "each session's container on its own internal network, whose only way out is the proxy" : `containers on your network ${ownNetwork}`}). Press Ctrl-C to stop.`,
					)
					yield* Effect.forEach(hostMounts, ({ name, source, access }) =>
						log(
							`Every session sees ${source} at /mnt/host/${name}, ${access === "read_only" ? "read-only" : "and can write to it"}.`,
						),
					)
				})
				yield* withSigintHandler(
					() => {
						Deferred.doneUnsafe(stop, Effect.void)
						return true
					},
					Effect.raceFirst(Effect.as(start, true), Effect.as(Deferred.await(stop), false)).pipe(
						Effect.flatMap((started) =>
							started
								? serve({
										work,
										machines,
										capacity: flags.capacity,
										heartbeatEvery: "10 seconds",
										retryAfter: "2 seconds",
										stop: Deferred.await(stop),
										log,
										allowlists,
									})
								: machines.removeAll.pipe(
										Effect.mapError((error) =>
											configError(`Could not remove this runner's machines: ${error.message}`),
										),
									),
						),
					),
				)
				yield* log("Runner stopped; its machines were removed.")
			}),
		),
).pipe(
	Command.withDescription(
		`Run the machines of a self_hosted environment's sessions in Docker on this host. Reads the runner key from ${RUNNER_KEY_ENV}.`,
	),
	Command.withExamples([
		{
			command: `${RUNNER_KEY_ENV}=ckr_... checkfu runner --environment env_...`,
			description: "Serve a self_hosted environment until Ctrl-C",
		},
	]),
)
