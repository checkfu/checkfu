import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	MACHINE_AGENT_DIRECTORY_SCRIPT,
	MACHINE_ENTRYPOINT_SCRIPT,
	MACHINE_TOKEN_PATH,
	WORKSPACE_AGENT_BINARY,
	WORKSPACE_AGENT_DIRECTORY,
} from "@checkfu/pi/machine-entrypoint"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import { sandboxContainerImage } from "@checkfu/pi/container-image"
import { placedStub, placement } from "../Placement.ts"
import { WORKSPACE_STORAGE_ORIGIN } from "../Workspace/MachineEgress.ts"
import { requireMachineToken } from "../Workspace/WorkspaceStorageProxy.ts"
import {
	SANDBOX_TURN_TIMEOUT_MS,
	SandboxError,
	Sandboxes,
	TIMED_OUT,
	machineIdle,
	machineSizeOf,
	sandboxCommand,
	sandboxFailure,
} from "./Sandboxes.ts"
import { WRITE_FILE } from "./WriteFile.ts"
import type { MachineSize, Sandbox, SandboxExecOptions, MachineBoot } from "./Sandboxes.ts"

export const sandboxMachineProps = Effect.gen(function* () {
	const managed = yield* Config.Boolean("CHECKFU_MANAGED_DEPLOYMENT").pipe(
		Config.withDefault(false),
	)
	const published = Config.NonEmptyString("CHECKFU_SANDBOX_IMAGE")
	if (managed || Option.isSome(yield* Config.option(published))) {
		const image = yield* published
		return { schedulingPolicy: "durable_object" as const, image }
	}
	const { context, dockerfile } = sandboxContainerImage()
	return { schedulingPolicy: "durable_object" as const, context, dockerfile }
})

class SandboxMachine extends Cloudflare.Container<SandboxMachine>()(
	"SandboxMachine",
	sandboxMachineProps,
) {}

const MACHINE = "machine"
const STARTS = "starts"
interface Started {
	readonly template?: true
	readonly incarnation: string
	readonly idleMs: number
}

export const TRUST_EGRESS_SCRIPT = [
	"set -eu",
	'src="${CHECKFU_EGRESS_CA_SRC:-/etc/cloudflare/certs/cloudflare-containers-ca.crt}"',
	'local_dir="${CHECKFU_LOCAL_CA_DIR:-/usr/local/share/ca-certificates}"',
	'certs_dir="${CHECKFU_SSL_CERTS_DIR:-/etc/ssl/certs}"',
	'bundle="${CHECKFU_CA_BUNDLE:-$certs_dir/ca-certificates.crt}"',
	'[ -s "$src" ] || { echo "missing egress CA cert: $src" >&2; exit 1; }',
	'mkdir -p "$local_dir" "$certs_dir"',
	'if ! cmp -s "$src" "$certs_dir/cloudflare-containers-ca.pem" 2>/dev/null; then',
	'	cp "$src" "$local_dir/cloudflare-containers-ca.crt"',
	'	cp "$src" "$certs_dir/cloudflare-containers-ca.pem"',
	String.raw`	printf "\n" >> "$bundle"`,
	'	cat "$src" >> "$bundle"',
	"	if command -v openssl >/dev/null 2>&1; then",
	'		hash=$(openssl x509 -hash -noout -in "$src")',
	'		ln -sf cloudflare-containers-ca.pem "$certs_dir/$hash.0"',
	"	fi",
	"fi",
].join("\n")

export {
	MACHINE_ENTRYPOINT_SCRIPT,
	MACHINE_TOKEN_PATH,
	WORKSPACE_AGENT_BINARY,
	WORKSPACE_AGENT_DIRECTORY,
}

/**
 * Run as root with the token on stdin: stores it where only root and the workspace agent's UID can
 * read it. `mktemp` and `mv` never follow a link planted in the agent's directory. An image without
 * the agent has nowhere to keep it, and the token is dropped; an image with the agent whose
 * directory cannot be made fails, so a machine that cannot save never looks set up.
 */
export const MACHINE_TOKEN_SCRIPT = [
	"set -eu",
	MACHINE_AGENT_DIRECTORY_SCRIPT,
	'token="$dir/storage-token"',
	'[ -x "$agent" ] || { cat >/dev/null; exit 0; }',
	"make_agent_dir",
	'staged=$(mktemp "$dir/.storage-token.XXXXXX")',
	'cat > "$staged"',
	'chown "$owner" "$staged"',
	'chmod 0400 "$staged"',
	'mv -f "$staged" "$token"',
].join("\n")

const TRUST_EGRESS = ["sh", "-c", TRUST_EGRESS_SCRIPT]
const CERTIFICATES = "/etc/ssl/certs/ca-certificates.crt"
const TRUSTED = {
	NODE_EXTRA_CA_CERTS: CERTIFICATES,
	SSL_CERT_FILE: CERTIFICATES,
	REQUESTS_CA_BUNDLE: CERTIFICATES,
}

const CONTAINER_DESTROY_DEADLINE_MS = 15_000
export const ORPHAN_DESTROY_RETRY_MS = 30_000
const ORPHAN_DESTROY = "orphan-destroy"

export interface BoundedDestroyTarget<E = never, R = never> {
	readonly running: Effect.Effect<boolean, E, R>
	readonly destroy: Effect.Effect<void, E, R>
	readonly isOrphan: () => boolean
	readonly markOrphan: () => void
	readonly clearOrphan: () => void
	readonly scheduleAlarm: (at: number) => Effect.Effect<void, E, R>
	readonly now?: () => number
	readonly deadlineMs?: number
	readonly retryDelayMs?: number
}

export type BoundedDestroyResult =
	| { readonly status: "destroyed" }
	| { readonly status: "timed_out" }
	| { readonly status: "failed"; readonly message: string }

export const makeBoundedDestroy = <E, R>(target: BoundedDestroyTarget<E, R>) => {
	const deadlineMs = target.deadlineMs ?? CONTAINER_DESTROY_DEADLINE_MS
	const retryDelayMs = target.retryDelayMs ?? ORPHAN_DESTROY_RETRY_MS
	const now = target.now ?? Date.now

	const scheduleOrphan = Effect.gen(function* () {
		target.markOrphan()
		yield* Effect.ignore(target.scheduleAlarm(now() + retryDelayMs))
	})

	const destroy = (): Effect.Effect<BoundedDestroyResult, never, R> =>
		Effect.matchEffect(Effect.timeoutOption(target.destroy, deadlineMs), {
			onFailure: (error): Effect.Effect<BoundedDestroyResult, never, R> =>
				Effect.as(scheduleOrphan, {
					status: "failed" as const,
					message: error instanceof Error ? error.message : String(error),
				}),
			onSuccess: (finished): Effect.Effect<BoundedDestroyResult, never, R> => {
				if (Option.isSome(finished)) {
					target.clearOrphan()
					return Effect.succeed({ status: "destroyed" as const })
				}
				return Effect.as(scheduleOrphan, { status: "timed_out" as const })
			},
		})

	const reapOrphan = (): Effect.Effect<
		BoundedDestroyResult | { readonly status: "idle" },
		never,
		R
	> =>
		Effect.gen(function* () {
			if (!target.isOrphan()) {
				return { status: "idle" as const }
			}
			const stillRunning = yield* Effect.match(Effect.timeoutOption(target.running, deadlineMs), {
				onFailure: () => true,
				onSuccess: (checked) => Option.getOrElse(checked, () => true),
			})
			if (!stillRunning) {
				target.clearOrphan()
				return { status: "destroyed" as const }
			}
			return yield* destroy()
		})

	return { destroy, reapOrphan }
}

const EVERY_PERMIT = Number.MAX_SAFE_INTEGER
const SAVE_HEADROOM_MS = 20 * 60 * 1000

// The platform tells a lost connection only by its text. A record kept by mistake costs one more
// failed restore; one dropped by mistake makes every start slower until the next build.
const NOT_THE_SNAPSHOT = /network|connection|disconnect|reset|time[d-]?\s?out|internal error/iu
const isSnapshotFailure = (error: unknown): boolean =>
	!Predicate.isTagged(error, "NoContainerInstanceError") &&
	!Predicate.isTagged(error, "ContainerRateLimitedError") &&
	error instanceof Error &&
	!NOT_THE_SNAPSHOT.test(error.message)

const CALL_MS = 120_000

interface LayerStart {
	readonly restoredLayer?: string | undefined
	readonly failedSnapshot?: string
}

/**
 * Never try an old image or retry over a partially started container. A restore that failed while
 * the same start without it succeeded names its snapshot, so that no later start tries it again.
 */
export const startFromLayer = <E, R>(
	boot: MachineBoot | undefined,
	image: Effect.Effect<string, E, R>,
	start: (
		boot: MachineBoot | undefined,
		setupMs: number,
	) => Effect.Effect<string | undefined, E, R>,
	discard: () => Effect.Effect<void, E, R>,
): Effect.Effect<LayerStart, E, R> =>
	Effect.gen(function* () {
		if (boot?.type !== "restore") {
			return { restoredLayer: yield* start(boot, CALL_MS) }
		}
		if ((yield* Effect.orElseSucceed(image, () => undefined)) !== boot.image) {
			return { restoredLayer: yield* start(undefined, CALL_MS) }
		}
		// Two machines may be set up here, in the time one has.
		return yield* start(boot, CALL_MS / 2).pipe(
			Effect.map((restoredLayer): LayerStart => ({ restoredLayer })),
			Effect.catch((error) =>
				Effect.gen(function* () {
					yield* discard()
					yield* start(undefined, CALL_MS / 2)
					return isSnapshotFailure(error) ? { failedSnapshot: boot.id } : {}
				}),
			),
		)
	})

export const machineStartOptions = (size: MachineSize) => ({
	entrypoint: ["sh", "-c", MACHINE_ENTRYPOINT_SCRIPT],
	enableInternet: false,
	instance: size.instanceType,
})

export const machineInactivityMs = (size: Pick<MachineSize, "idleMs">): number =>
	size.idleMs + SAVE_HEADROOM_MS

interface MachineCommand {
	readonly cwd?: string
	readonly env?: Readonly<Record<string, string>>
	readonly timeout?: number
	readonly stdin?: Uint8Array
}

interface MachineOutput {
	readonly exitCode: number
	readonly stdout: Uint8Array
	readonly stderr: Uint8Array
}

const MAX_EXEC_MS = 15 * 60 * 1000
const clampTimeout = (timeout: number | undefined): number =>
	timeout === undefined
		? CALL_MS
		: Math.max(1000, Math.min(timeout, Math.max(SANDBOX_TURN_TIMEOUT_MS, MAX_EXEC_MS)))

const run = (
	machine: Cloudflare.ContainerClient,
	argv: ReadonlyArray<string>,
	command: MachineCommand = {},
) =>
	Effect.gen(function* () {
		const process = yield* machine.exec([...argv], {
			...(command.cwd === undefined ? {} : { cwd: command.cwd }),
			env: { ...TRUSTED, ...command.env },
			...(command.stdin === undefined ? {} : { stdin: "pipe" as const }),
		})
		if (command.stdin !== undefined && process.stdin !== undefined) {
			yield* Stream.run(Stream.succeed(command.stdin), process.stdin)
		}
		const output = yield* process.output()
		return {
			exitCode: output.exitCode,
			stdout: new Uint8Array(output.stdout),
			stderr: new Uint8Array(output.stderr),
		} satisfies MachineOutput
	}).pipe(Effect.scoped, (ran) => {
		const limit = clampTimeout(command.timeout)
		return Effect.map(Effect.timeoutOption(ran, limit), (finished) =>
			Option.getOrElse(finished, (): MachineOutput => ({
				exitCode: TIMED_OUT,
				stdout: new Uint8Array(),
				stderr: new TextEncoder().encode(`Timed out after ${limit} ms.`),
			})),
		)
	})

export const setUpMachine = <E, R>(
	exec: (
		argv: ReadonlyArray<string>,
		command: MachineCommand,
	) => Effect.Effect<MachineOutput, E, R>,
	token: string,
	timeout: number,
): Effect.Effect<void, E | SandboxError, R> =>
	Effect.gen(function* () {
		for (const [argv, command] of [
			[TRUST_EGRESS, { timeout }],
			[["sh", "-c", MACHINE_TOKEN_SCRIPT], { timeout, stdin: new TextEncoder().encode(token) }],
		] as const) {
			const set = yield* exec(argv, command)
			if (set.exitCode !== 0) {
				return yield* new SandboxError({
					message: `The machine could not be set up: ${new TextDecoder().decode(set.stderr)}`,
				})
			}
		}
	})

class SessionSandbox extends Cloudflare.DurableObject<SessionSandbox>()(
	"SessionSandbox",
	Effect.map(
		Effect.all({
			machine: SandboxMachine,
			state: Cloudflare.DurableObjectState,
			idle: Effect.orDie(machineIdle),
		}),
		({ machine, state, idle }) =>
			Effect.gen(function* () {
				const { storage } = state.raw
				const sandbox = state.raw.id.name
				if (sandbox === undefined) {
					return yield* Effect.die(new Error("SessionSandbox must be addressed by its session id."))
				}
				const commands = yield* Semaphore.make(EVERY_PERMIT)
				const alone = Semaphore.withPermits(commands, EVERY_PERMIT)
				const started = (): Started | undefined => storage.kv.get<Started>(MACHINE)
				const keepAlive = (idleMs: number) =>
					machine.setInactivityTimeout(machineInactivityMs({ idleMs }))
				if (yield* Effect.orElseSucceed(machine.running, () => false)) {
					yield* Effect.ignore(
						keepAlive(started()?.idleMs ?? machineSizeOf(undefined, idle).idleMs),
					)
				}

				const start = (size: MachineSize, boot: MachineBoot | undefined, setupMs: number) =>
					Effect.gen(function* () {
						if (boot?.type === "template") {
							yield* machine.start({
								...machineStartOptions(size),
								entrypoint: ["sleep", "infinity"],
							})
							return undefined
						}
						const entrypoint = state.exports.default
						if (entrypoint === undefined) {
							return yield* Effect.die(new Error("The Worker hosting a sandbox has no entrypoint."))
						}
						// A fresh token each boot: the egress admits storage requests that carry it.
						const token = Hex.encode(crypto.getRandomValues(new Uint8Array(32)))
						yield* machine.start({
							...machineStartOptions(size),
							...(boot?.type === "restore" ? { containerSnapshot: { id: boot.id } } : {}),
						})
						const egress = yield* entrypoint({ props: { sandbox, token } })
						yield* machine.interceptAllOutboundHttp(egress)
						yield* machine.interceptOutboundHttps("*", egress)
						yield* setUpMachine((argv, command) => run(machine, argv, command), token, setupMs)
						return boot?.type === "restore" ? boot.layer : undefined
					})

				const destroyer = makeBoundedDestroy({
					running: machine.running,
					destroy: Effect.suspend(() => machine.destroy()),
					isOrphan: () => storage.kv.get<boolean>(ORPHAN_DESTROY) === true,
					markOrphan: () => storage.kv.put(ORPHAN_DESTROY, true),
					clearOrphan: () => {
						storage.kv.delete(ORPHAN_DESTROY)
					},
					scheduleAlarm: (at) => Effect.promise(() => storage.setAlarm(at)),
				})

				const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
					Effect.gen(function* () {
						if (started() !== undefined) {
							storage.kv.delete(ORPHAN_DESTROY)
							return
						}
						const outcome = yield* destroyer.reapOrphan()
						if (outcome.status === "timed_out" || outcome.status === "failed") {
							yield* Effect.logWarning("Sandbox orphan container destroy deferred", {
								sandbox,
								status: outcome.status,
							})
						}
					}).pipe(alone, Effect.orDie)

				return {
					alarm,
					snapshot: (incarnation: string) =>
						Effect.gen(function* () {
							const current = started()
							if (
								current?.template !== true ||
								current.incarnation !== incarnation ||
								!(yield* machine.running)
							) {
								return yield* Effect.die(new Error("Only a live layer template can be captured."))
							}
							const image = yield* machine.image
							const { id } = yield* machine.snapshotContainer()
							return { id, image }
						}).pipe(alone, Effect.orDie),
					open: (requested?: MachineSize, boot?: MachineBoot) =>
						Effect.gen(function* () {
							const size = requested ?? machineSizeOf(undefined, idle)
							const running = yield* machine.running
							const now = started()
							if (
								running &&
								now !== undefined &&
								now.template !== true &&
								boot?.type !== "template"
							) {
								storage.kv.delete(ORPHAN_DESTROY)
								yield* keepAlive(size.idleMs)
								if (now.idleMs !== size.idleMs) {
									storage.kv.put(MACHINE, { ...now, idleMs: size.idleMs } satisfies Started)
								}
								return now.incarnation
							}
							storage.kv.delete(MACHINE)
							if (running) {
								const cleaned = yield* destroyer.destroy()
								if (cleaned.status !== "destroyed") {
									return yield* Effect.die(
										new Error(
											cleaned.status === "timed_out"
												? `Timed out destroying stale sandbox container after ${CONTAINER_DESTROY_DEADLINE_MS} ms; scheduled orphan cleanup.`
												: `Failed to destroy stale sandbox container: ${cleaned.message}`,
										),
									)
								}
							}
							const attempt = (candidate: MachineBoot | undefined, setupMs: number) =>
								Effect.tap(start(size, candidate, setupMs), () => keepAlive(size.idleMs))
							const { restoredLayer, failedSnapshot } = yield* Effect.onError(
								startFromLayer(boot, machine.image, attempt, () =>
									Effect.gen(function* () {
										if (yield* machine.running) {
											const cleanup = yield* destroyer.destroy()
											if (cleanup.status !== "destroyed") {
												return yield* Effect.die(
													new Error("Failed to discard a partial snapshot restore."),
												)
											}
										}
									}),
								),
								() => Effect.ignore(destroyer.destroy()),
							)
							storage.kv.delete(ORPHAN_DESTROY)
							const starts = (storage.kv.get<number>(STARTS) ?? 0) + 1
							const incarnation = String(starts)
							storage.kv.put(STARTS, starts)
							storage.kv.put(MACHINE, {
								incarnation,
								idleMs: size.idleMs,
								...(boot?.type === "template" ? { template: true as const } : {}),
							} satisfies Started)
							return {
								incarnation,
								...(restoredLayer === undefined ? {} : { restoredLayer }),
								...(failedSnapshot === undefined ? {} : { failedSnapshot }),
							}
						}).pipe(alone, Effect.orDie),
					exec: (incarnation: string, argv: ReadonlyArray<string>, command?: MachineCommand) =>
						Effect.gen(function* () {
							if (started()?.incarnation !== incarnation || !(yield* machine.running)) {
								return yield* Effect.die(new Error("The machine is not running."))
							}
							return yield* run(machine, argv, command)
						}).pipe(Semaphore.withPermits(commands, 1), Effect.orDie),
					gone: (incarnation: string) =>
						Effect.map(
							machine.running,
							(running) => !running || started()?.incarnation !== incarnation,
						).pipe(Semaphore.withPermits(commands, 1), Effect.orDie),
					remove: () =>
						Effect.gen(function* () {
							storage.kv.delete(MACHINE)
							if (yield* machine.running) {
								const outcome = yield* destroyer.destroy()
								if (outcome.status !== "destroyed") {
									yield* Effect.logWarning(
										"Sandbox container destroy timed out; orphan alarm armed",
										{
											sandbox,
											status: outcome.status,
										},
									)
								}
							} else {
								storage.kv.delete(ORPHAN_DESTROY)
							}
						}).pipe(alone, Effect.orDie),
				}
			}),
	),
) {}

export const SandboxesCloudflare = Layer.effect(
	Sandboxes,
	Effect.gen(function* () {
		const objectOf = placedStub(yield* SessionSandbox, yield* Effect.orDie(placement))
		const runtime = yield* Cloudflare.Worker
		const asked = <A, E>(
			call: Effect.Effect<A, E, RuntimeContext>,
		): Effect.Effect<A, SandboxError> =>
			Effect.catchCause(Effect.provideService(call, RuntimeContext, runtime), (cause) =>
				Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(sandboxFailure(cause)),
			)
		const text = new TextDecoder()

		const sandboxOf = (
			key: string,
			opened: string | ({ readonly incarnation: string } & LayerStart),
			boot?: MachineBoot,
		): Sandbox => {
			const incarnation = typeof opened === "string" ? opened : opened.incarnation
			const read = (path: string) =>
				Effect.flatMap(asked(objectOf(key).exec(incarnation, ["cat", "--", path])), (output) =>
					output.exitCode === 0
						? Effect.succeed(output.stdout)
						: Effect.fail(new SandboxError({ message: text.decode(output.stderr).trim() })),
				)
			return {
				incarnation,
				...(typeof opened === "string" || opened.restoredLayer === undefined
					? {}
					: { restoredLayer: opened.restoredLayer }),
				...(typeof opened === "string" || opened.failedSnapshot === undefined
					? {}
					: { failedSnapshot: opened.failedSnapshot }),
				...(boot?.type === "template"
					? { snapshot: () => asked(objectOf(key).snapshot(incarnation)) }
					: {}),
				exec: (command, options: SandboxExecOptions = {}) =>
					Effect.map(
						asked(
							objectOf(key).exec(incarnation, sandboxCommand(command, options), {
								...(options.cwd === undefined ? {} : { cwd: options.cwd }),
								...(options.env === undefined ? {} : { env: options.env }),
								...(options.timeout === undefined
									? {}
									: { timeout: Duration.toMillis(Duration.fromInputUnsafe(options.timeout)) }),
								...(options.stdin === undefined
									? {}
									: {
											stdin:
												typeof options.stdin === "string"
													? new TextEncoder().encode(options.stdin)
													: options.stdin,
										}),
							}),
						),
						(output) => ({
							exitCode: output.exitCode,
							stdout: text.decode(output.stdout),
							stderr: text.decode(output.stderr),
						}),
					),
				readFile: read,
				readTextFile: (path) => Effect.map(read(path), (bytes) => text.decode(bytes)),
				writeFile: (path, content) =>
					Effect.flatMap(
						asked(
							objectOf(key).exec(incarnation, ["sh", "-c", WRITE_FILE, "sh", path], {
								stdin: typeof content === "string" ? new TextEncoder().encode(content) : content,
							}),
						),
						(output) =>
							output.exitCode === 0
								? Effect.void
								: Effect.fail(new SandboxError({ message: text.decode(output.stderr).trim() })),
					),
			}
		}

		return {
			open: (key, size, boot) =>
				Effect.map(asked(objectOf(key).open(size, boot)), (opened) => sandboxOf(key, opened, boot)),
			remove: (key) => asked(objectOf(key).remove()),
			gone: (key, incarnation) => asked(objectOf(key).gone(incarnation)),
		}
	}),
)

export const sandboxEgress = <R>(
	egress: (
		key: string,
		request: HttpServerRequest.HttpServerRequest,
	) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, R>,
) =>
	Effect.map(Cloudflare.WorkerExecutionContext, (ctx) =>
		Effect.gen(function* () {
			const { sandbox, token } = yield* ctx.props
			if (typeof sandbox !== "string") {
				return HttpServerResponse.empty({ status: 404 })
			}
			const request = yield* HttpServerRequest.HttpServerRequest
			if (new URL(request.originalUrl).origin !== WORKSPACE_STORAGE_ORIGIN) {
				return yield* egress(sandbox, request)
			}
			const checked = requireMachineToken(
				yield* Effect.orDie(HttpServerRequest.toWeb(request)),
				typeof token === "string" ? token : undefined,
			)
			return "refused" in checked
				? HttpServerResponse.fromWeb(checked.refused)
				: yield* egress(sandbox, HttpServerRequest.fromWeb(checked.admitted))
		}),
	)
