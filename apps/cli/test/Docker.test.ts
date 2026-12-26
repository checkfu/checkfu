import { MACHINE_ENTRYPOINT_SCRIPT } from "@checkfu/pi/machine-entrypoint"
import type { RunnerWorkItem, RunnerWorkResult } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Redacted from "effect/Redacted"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import { readFileSync } from "node:fs"
import { get } from "node:http"
import {
	describePlatform,
	dockerMachines,
	machinePlatform,
	SANDBOX_IMAGE_PLATFORM,
} from "../src/SelfHosted/Docker.ts"
import { MachineFailed } from "../src/SelfHosted/Machines.ts"
import type { Machines } from "../src/SelfHosted/Machines.ts"
import type { ContainerLimits } from "../src/SelfHosted/Docker.ts"
import { EGRESS_ALIAS, EGRESS_PORT, scopedEgressNetwork } from "../src/SelfHosted/EgressNetwork.ts"
import { scopedRunnerEgressProxy, startRunnerEgressProxy } from "../src/SelfHosted/EgressProxy.ts"
import type { RunnerEgressProxyOptions } from "../src/SelfHosted/EgressProxy.ts"
import { machineFailure, serve } from "../src/SelfHosted/Serve.ts"
import { sessionAllowlists } from "../src/SelfHosted/SessionAllowlists.ts"
import type { WorkClient } from "../src/SelfHosted/Work.ts"

const utf8 = new TextEncoder()

const makeFakeHandle = (options: {
	readonly exitCode: number
	readonly stdoutChunks?: ReadonlyArray<Uint8Array>
	readonly stderrChunks?: ReadonlyArray<Uint8Array>
}) => {
	const code = ChildProcessSpawner.ExitCode(options.exitCode)
	return ChildProcessSpawner.makeHandle({
		pid: ChildProcessSpawner.ProcessId(1),
		exitCode: Effect.succeed(code),
		exitStatus: Effect.succeed({ _tag: "Exited", code }),
		isRunning: Effect.succeed(false),
		kill: () => Effect.void,
		stdin: Sink.drain,
		stdout:
			options.stdoutChunks === undefined ? Stream.empty : Stream.fromIterable(options.stdoutChunks),
		stderr:
			options.stderrChunks === undefined ? Stream.empty : Stream.fromIterable(options.stderrChunks),
		all: Stream.empty,
		getInputFd: () => Sink.drain,
		getOutputFd: () => Stream.empty,
		unref: Effect.succeed(Effect.void),
	})
}

const newSessionHandle = (args: ReadonlyArray<string>) =>
	makeFakeHandle(
		args[0] === "inspect"
			? {
					exitCode: 1,
					stderrChunks: [
						utf8.encode(`Error response from daemon: No such container: ${args.at(-1)}`),
					],
				}
			: { exitCode: 0 },
	)

describe("machine lifecycle", () => {
	const lifecycle = (exitCode: number, stdout: string, stderr: string) =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			let revoked = false
			const fake = ChildProcessSpawner.make((command) => {
				if (command._tag !== "StandardCommand") {
					return Effect.die(new Error("expected command"))
				}
				const op = String(command.args[0])
				calls.push(op)
				return Effect.succeed(
					makeFakeHandle({
						exitCode: op === "inspect" ? exitCode : op === "rm" && stderr === "busy" ? 1 : 0,
						stdoutChunks: [utf8.encode(op === "ps" ? "abc" : stdout)],
						stderrChunks: [utf8.encode(stderr)],
					}),
				)
			})
			const machines = yield* dockerMachines({
				image: "sandbox:test",
				environmentId: "env_1",
				runnerId: "r1",
				proxy: {
					url: "http://localhost:1234",
					onRemoveAll: () => {
						revoked = true
					},
				},
			}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake))
			return { machines, calls, revoked: () => revoked }
		})
	it.effect("leaves unknown states untouched", () =>
		Effect.gen(function* () {
			for (const [exitCode, stdout, stderr] of [
				[1, "", "permission denied"],
				[1, "", "error: no such container: other"],
				[0, "invalid", ""],
				[1, "", ""],
			] as const) {
				const { machines, calls } = yield* lifecycle(exitCode, stdout, stderr)
				const failure = yield* Effect.flip(machines.start("ses"))
				expect(failure.message).toContain("inspect")
				expect(calls).toEqual(["inspect"])
			}
		}),
	)
	it.effect("reuses running machines and replaces stopped machines", () =>
		Effect.gen(function* () {
			for (const state of ["true", "false"]) {
				const { machines, calls } = yield* lifecycle(0, state, "")
				yield* machines.start("ses")
				expect(calls).toEqual(state === "true" ? ["inspect"] : ["inspect", "rm", "run"])
			}
		}),
	)
	it.effect("reports failed bulk removal while revoking credentials", () =>
		Effect.gen(function* () {
			const { machines, revoked } = yield* lifecycle(0, "", "busy")
			const failure = yield* Effect.flip(machines.removeAll)
			expect(failure.message).toContain("busy")
			expect(revoked()).toBe(true)
		}),
	)
})

describe("machines that something else removes at the same time", () => {
	const leaving = (id: string) =>
		`Error response from daemon: removal of container ${id} is already in progress`
	const gone = (id: string) => `Error response from daemon: No such container: ${id}`
	const denied = "Error response from daemon: permission denied"
	const warning = "WARNING: Error loading config file"

	/** Docker lists machines a and b, and refuses each `docker rm` with the next answer, the last one again and again. */
	const refusing = (...answers: ReadonlyArray<ReadonlyArray<string>>) =>
		Effect.gen(function* () {
			let removals = 0
			const fake = ChildProcessSpawner.make((command) => {
				if (command._tag !== "StandardCommand") {
					return Effect.die(new Error("expected command"))
				}
				if (command.args[0] !== "rm") {
					return Effect.succeed(
						makeFakeHandle({ exitCode: 0, stdoutChunks: [utf8.encode("a\nb\n")] }),
					)
				}
				const lines = answers[Math.min(removals, answers.length - 1)] ?? []
				removals += 1
				return Effect.succeed(
					makeFakeHandle({ exitCode: 1, stderrChunks: [utf8.encode(`${lines.join("\n")}\n`)] }),
				)
			})
			const machines = yield* dockerMachines({
				image: "sandbox:test",
				environmentId: "env_1",
				runnerId: "r1",
			}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake))
			return { machines, removals: () => removals }
		})

	it.effect("waits until they are gone when the runner stops", () =>
		Effect.gen(function* () {
			const { machines, removals } = yield* refusing(
				[leaving("a"), leaving("b")],
				[gone("a"), leaving("b")],
				[gone("a"), gone("b")],
			)
			const stopped = yield* Effect.forkChild(machines.removeAll)
			yield* TestClock.adjust("2 seconds")
			yield* Fiber.join(stopped)
			expect(removals()).toBe(3)
		}),
	)

	it.effect("waits until a session's machine is gone", () =>
		Effect.gen(function* () {
			const { machines, removals } = yield* refusing([leaving("a")], [gone("a")])
			const removed = yield* Effect.forkChild(machines.remove("ses"))
			yield* TestClock.adjust("2 seconds")
			expect((yield* Fiber.join(removed)).exitCode).toBe(0)
			expect(removals()).toBe(2)
		}),
	)

	it.effect("takes machines that went away after they were listed for removed", () =>
		Effect.gen(function* () {
			const { machines, removals } = yield* refusing([warning, gone("a"), gone("b")])
			yield* machines.removeAll
			expect(removals()).toBe(1)
		}),
	)

	it.effect("reports any other refusal at once, also beside one of these", () =>
		Effect.gen(function* () {
			for (const lines of [
				[leaving("a"), denied],
				[gone("a"), denied],
				[warning, denied],
				[warning],
			]) {
				const { machines, removals } = yield* refusing(lines)
				const failure = yield* Effect.flip(machines.removeAll)
				expect(failure.message).toContain(lines.at(-1))
				expect(removals()).toBe(1)
			}
		}),
	)

	it.effect("gives up on a machine that stays", () =>
		Effect.gen(function* () {
			const { machines } = yield* refusing([leaving("a")])
			const stopped = yield* Effect.forkChild(Effect.flip(machines.removeAll))
			yield* TestClock.adjust("3 minutes")
			expect((yield* Fiber.join(stopped)).message).toContain("did not finish docker rm within")
		}),
	)
})

describe("two runners with one id on one Docker host", () => {
	/** A Docker daemon that keeps containers and networks by name, with their labels. */
	const daemon = () => {
		const containers = new Map<string, ReadonlyArray<string>>()
		const networks = new Map<string, ReadonlyArray<string>>()
		const valuesOf = (args: ReadonlyArray<string>, flag: string) =>
			args.flatMap((arg, at) => (args[at - 1] === flag ? [arg] : []))
		const list = (things: Map<string, ReadonlyArray<string>>, args: ReadonlyArray<string>) =>
			Array.from(things)
				.filter(([, labels]) =>
					valuesOf(args, "--filter").every((filter) =>
						labels.includes(filter.slice("label=".length)),
					),
				)
				.map(([name]) => name)
				.join("\n")
		const spawner = ChildProcessSpawner.make((command) => {
			if (command._tag !== "StandardCommand") {
				return Effect.die(new Error("expected command"))
			}
			const args = command.args.map(String)
			const [things, op] =
				args[0] === "network" ? [networks, args[1]] : ([containers, args[0]] as const)
			if (op === "inspect") {
				return Effect.succeed(newSessionHandle(args))
			}
			if (op === "run") {
				things.set(valuesOf(args, "--name")[0] ?? "", valuesOf(args, "--label"))
			} else if (op === "create") {
				things.set(args.at(-1) ?? "", valuesOf(args, "--label"))
			} else if (op === "rm") {
				args.forEach((name) => things.delete(name))
			}
			const stdout = op === "ps" || op === "ls" ? list(things, args) : ""
			return Effect.succeed(makeFakeHandle({ exitCode: 0, stdoutChunks: [utf8.encode(stdout)] }))
		})
		return { containers, networks, spawner }
	}

	it.effect("keeps one environment's machines when the other environment's runner cleans up", () =>
		Effect.gen(function* () {
			const { containers, spawner } = daemon()
			const runner = (environmentId: string) =>
				dockerMachines({ image: "sandbox:test", environmentId, runnerId: "host" }).pipe(
					Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				)
			const first = yield* runner("env_1")
			const second = yield* runner("env_2")
			yield* first.start("ses_a")
			yield* second.start("ses_b")
			yield* second.removeAll
			expect(Array.from(containers.keys())).toEqual(["checkfu-env_1-ses_a"])
			yield* first.removeAll
			expect(containers.size).toBe(0)
		}),
	)

	it.effect("keeps one environment's way out when the other environment's runner starts", () =>
		Effect.gen(function* () {
			const { containers, networks, spawner } = daemon()
			const egress = (environmentId: string) =>
				scopedEgressNetwork({
					runnerId: "host",
					environmentId,
					image: "sandbox:test",
					proxyHost: "host.docker.internal",
					proxyPort: 1234,
				})
			yield* Effect.gen(function* () {
				const first = yield* egress("env_1")
				const network = yield* first.join("ses_a")
				yield* Effect.scoped(egress("env_2"))
				expect(Array.from(containers.keys())).toEqual([first.forwarder])
				expect(Array.from(networks.keys())).toEqual([network])
			}).pipe(
				Effect.scoped,
				Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
			)
			expect(containers.size + networks.size).toBe(0)
		}),
	)
})

describe("a runner started again after it was killed", () => {
	interface Container {
		readonly args: ReadonlyArray<string>
		readonly networks: Map<string, string | undefined>
	}
	const valuesOf = (args: ReadonlyArray<string>, flag: string) =>
		args.flatMap((arg, at) => (args[at - 1] === flag ? [arg] : []))
	const plain = (arg: string | Redacted.Redacted<string>) =>
		typeof arg === "string" ? arg : Redacted.value(arg)

	/** A Docker daemon whose containers outlive the runner that started them. */
	const daemon = () => {
		const containers = new Map<string, Container>()
		const networks = new Set<string>()
		const answer = (args: ReadonlyArray<string>) => {
			const ok = (stdout = "") => ({ exitCode: 0, stdoutChunks: [utf8.encode(stdout)] })
			const refuse = (reason: string) => ({
				exitCode: 1,
				stderrChunks: [utf8.encode(`Error response from daemon: ${reason}`)],
			})
			const last = args.at(-1) ?? ""
			if (args[0] === "network") {
				const inUse = Array.from(containers.values()).some((one) => one.networks.has(last))
				switch (args[1]) {
					case "create":
						return networks.has(last)
							? refuse(`network with name ${last} already exists`)
							: (networks.add(last), ok())
					case "connect": {
						const joining = containers.get(last)
						const network = args.at(-2) ?? ""
						if (joining === undefined || !networks.has(network) || joining.networks.has(network)) {
							return refuse("cannot connect")
						}
						joining.networks.set(network, valuesOf(args, "--alias")[0])
						return ok()
					}
					case "disconnect":
						containers.get(last)?.networks.delete(args.at(-2) ?? "")
						return ok()
					case "rm":
						return inUse ? refuse("network has active endpoints") : (networks.delete(last), ok())
					default:
						return ok(Array.from(networks).join("\n"))
				}
			}
			const known = containers.get(last)
			switch (args[0]) {
				case "inspect":
					return known === undefined
						? refuse(`No such container: ${last}`)
						: ok(
								args.includes("{{.State.Running}}")
									? "true"
									: JSON.stringify({
											Env: valuesOf(known.args, "-e"),
											Labels: Object.fromEntries(
												valuesOf(known.args, "--label").map((label) => label.split("=")),
											),
										}),
							)
				case "run":
					containers.set(valuesOf(args, "--name")[0] ?? "", {
						args,
						networks: new Map(valuesOf(args, "--network").map((network) => [network, undefined])),
					})
					return ok()
				case "rm":
					args.forEach((name) => containers.delete(name))
					return ok()
				default:
					return ok()
			}
		}
		const spawner = ChildProcessSpawner.make((command) =>
			command._tag === "StandardCommand"
				? Effect.succeed(makeFakeHandle(answer(command.args.map(plain))))
				: Effect.die(new Error("expected command")),
		)
		return { containers, spawner }
	}

	/** A runner whose scope closes with the test: until then it is one that was killed. */
	const runner = (
		runnerId = "host",
		egressOptions: Partial<Pick<RunnerEgressProxyOptions, "allowedHosts" | "fetch">> = {},
	) =>
		Effect.gen(function* () {
			const proxy = yield* scopedRunnerEgressProxy({
				baseUrl: "https://api.checkfu.example",
				environmentId: "env_1",
				runnerKey: Redacted.make("ckr_secret"),
				allowedHosts: () => [],
				containerHost: EGRESS_ALIAS,
				containerPort: EGRESS_PORT,
				requireSessionTokens: true,
				...egressOptions,
			})
			const egress = yield* scopedEgressNetwork({
				runnerId,
				environmentId: "env_1",
				image: "sandbox:test",
				proxyHost: "host.docker.internal",
				proxyPort: proxy.port,
			})
			const machines = yield* dockerMachines({
				image: "sandbox:test",
				environmentId: "env_1",
				runnerId,
				proxy: {
					url: proxy.containerUrl,
					urlForSession: proxy.sessionContainerUrl,
					onSessionFound: proxy.restoreSessionToken,
					onSessionRemoved: proxy.revokeSession,
					onRemoveAll: proxy.clearSessionTokens,
					network: {
						type: "per_session",
						join: (session) =>
							Effect.mapError(
								egress.join(session),
								({ message }) => new MachineFailed({ message }),
							),
						rejoin: (session) =>
							Effect.mapError(
								egress.rejoin(session),
								({ message }) => new MachineFailed({ message }),
							),
						leave: egress.leave,
					},
				},
			})
			return { proxy, machines, forwarder: egress.forwarder }
		})

	const proxyOf = (container: Container | undefined) =>
		new URL(
			valuesOf(container?.args ?? [], "-e")
				.find((entry) => entry.startsWith("HTTP_PROXY="))
				?.slice("HTTP_PROXY=".length) ?? "http://none",
		)

	/** What the proxy answers a request with the container's own credentials: 403 is past the login. */
	const ask = (port: number, { username, password }: URL, host = "example.com") =>
		Effect.promise(
			() =>
				new Promise<number | undefined>((resolve, reject) => {
					get(
						{
							host: "127.0.0.1",
							port,
							path: `http://${host}/`,
							headers: {
								"proxy-authorization": `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
							},
						},
						(response) => {
							response.resume()
							resolve(response.statusCode)
						},
					).on("error", reject)
				}),
		)

	/** Serves the items one after another, and answers what the runner logged and reported. */
	const serveItems = (
		machines: Machines,
		items: ReadonlyArray<Pick<RunnerWorkItem, "session_id" | "op" | "allowed_hosts">>,
		allowlists = sessionAllowlists(null),
	) =>
		Effect.gen(function* () {
			const said: Array<string> = []
			const waiting = items.map((item, at): RunnerWorkItem => ({
				id: `work_${at}`,
				argv: item.op === "exec" ? ["true"] : [],
				cwd: null,
				env: {},
				stdin_base64: null,
				stdin_file: null,
				...item,
			}))
			const done = yield* Deferred.make<void>()
			let reported = 0
			yield* serve({
				work: {
					lease: () => {
						const next = waiting.shift()
						return next === undefined ? Effect.never : Effect.succeed([next])
					},
					heartbeat: () => Effect.succeed({ cancel: [], expired: [] }),
					report: (_id, result) =>
						Effect.suspend(() => {
							said.push(JSON.stringify(result))
							reported += 1
							return reported === items.length ? Deferred.succeed(done, undefined) : Effect.void
						}),
					input: () => Effect.succeed(new Uint8Array()),
					output: () => Effect.succeed("file_unused"),
				},
				machines,
				capacity: 1,
				heartbeatEvery: "1 hour",
				retryAfter: "5 millis",
				stop: Deferred.await(done),
				log: (line) => Effect.sync(() => void said.push(line)),
				allowlists,
			})
			return said
		})

	it.live.each(["start", "exec"] as const)(
		"holds a container it reconnects for a %s to the allowlist that work brings, from its first request on",
		(op) =>
			Effect.gen(function* () {
				const { containers, spawner } = daemon()
				yield* Effect.gen(function* () {
					const upstream = () => Promise.resolve(new Response("reached"))
					const before = sessionAllowlists(null)
					before.set("ses_a", ["old.example"])
					const killed = yield* runner("host", {
						allowedHosts: before.of,
						fetch: Object.assign(upstream, { preconnect: () => undefined }),
					})
					yield* killed.machines.start("ses_a")
					const url = proxyOf(containers.get("checkfu-env_1-ses_a"))
					expect(yield* ask(killed.proxy.port, url, "old.example")).toBe(200)

					const allowlists = sessionAllowlists(null)
					const answers: Array<number | undefined> = []
					let port = 0
					const asking = ChildProcessSpawner.make((command) =>
						Effect.tap(spawner.spawn(command), () =>
							port > 0 && command._tag === "StandardCommand" && command.args.includes("connect")
								? Effect.gen(function* () {
										answers.push(
											yield* ask(port, url, "old.example"),
											yield* ask(port, url, "new.example"),
										)
									})
								: Effect.void,
						),
					)
					const again = yield* runner("host", {
						allowedHosts: allowlists.of,
						fetch: Object.assign(upstream, { preconnect: () => undefined }),
					}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, asking))
					port = again.proxy.port
					expect(yield* ask(port, url, "old.example")).toBe(407)
					yield* serveItems(
						again.machines,
						[{ session_id: "ses_a", op, allowed_hosts: ["new.example"] }],
						allowlists,
					)
					expect(answers).toEqual([403, 200])
				}).pipe(
					Effect.scoped,
					Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				)
			}),
	)

	it.live("names no session's proxy token in what it logs and reports when Docker fails", () =>
		Effect.gen(function* () {
			const { containers, spawner } = daemon()
			const real = yield* ChildProcessSpawner.ChildProcessSpawner
			yield* Effect.gen(function* () {
				const killed = yield* runner()
				yield* killed.machines.start("ses_a")
				const tokens = [proxyOf(containers.get("checkfu-env_1-ses_a")).password]
				let failing = false
				const broken = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand" || !failing) {
						return spawner.spawn(command)
					}
					const args = command.args.map(plain)
					if (args[0] === "run") {
						tokens.push(proxyOf({ args, networks: new Map() }).password)
					}
					return args[0] === "run" ||
						args.at(-2)?.endsWith("-session-ses_a") === true ||
						args[0] === "exec"
						? real.spawn(ChildProcess.make("checkfu-test-no-such-docker", command.args))
						: spawner.spawn(command)
				})
				const again = yield* Effect.provideService(
					runner(),
					ChildProcessSpawner.ChildProcessSpawner,
					broken,
				)
				failing = true
				const said = yield* serveItems(again.machines, [
					{ session_id: "ses_a", op: "start", allowed_hosts: [] },
					{ session_id: "ses_a", op: "exec", allowed_hosts: [] },
					{ session_id: "ses_b", op: "start", allowed_hosts: [] },
				])
				expect(said.filter((line) => line.includes("Docker could not run"))).not.toEqual([])
				expect(tokens.filter((token) => token.length === 64)).toHaveLength(2)
				expect(tokens.filter((token) => said.some((line) => line.includes(token)))).toEqual([])
			}).pipe(
				Effect.scoped,
				Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
			)
		}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.effect.each(["start", "exec"] as const)(
		"gives a container that still runs its way out again before its next %s",
		(op) =>
			Effect.gen(function* () {
				const { containers, spawner } = daemon()
				yield* Effect.gen(function* () {
					const killed = yield* runner()
					yield* killed.machines.start("ses_a")
					const container = containers.get("checkfu-env_1-ses_a")
					const url = proxyOf(container)
					expect(yield* ask(killed.proxy.port, url)).toBe(403)

					const again = yield* runner()
					yield* op === "start"
						? again.machines.start("ses_a")
						: again.machines.exec("ses_a", {
								argv: ["true"],
								cwd: null,
								env: {},
								stdin: undefined,
							})
					expect(containers.get("checkfu-env_1-ses_a")).toBe(container)
					expect(yield* ask(again.proxy.port, url)).toBe(403)
					const forwarder = containers.get(again.forwarder)
					expect(forwarder?.args.slice(-2)).toEqual([String(again.proxy.port), url.port])
					const [network = ""] = container?.networks.keys() ?? []
					expect(forwarder?.networks.get(network)).toBe(url.hostname)
				}).pipe(
					Effect.scoped,
					Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				)
			}),
	)

	it.effect("refuses a removed container's login, and one another session or runner holds", () =>
		Effect.gen(function* () {
			const { containers, spawner } = daemon()
			yield* Effect.gen(function* () {
				const killed = yield* runner()
				yield* killed.machines.start("ses_a")
				yield* killed.machines.start("ses_b")
				const a = proxyOf(containers.get("checkfu-env_1-ses_a"))
				const b = proxyOf(containers.get("checkfu-env_1-ses_b"))

				const other = yield* runner("other-host")
				yield* other.machines.start("ses_a")
				expect(yield* ask(other.proxy.port, a)).toBe(407)

				const again = yield* runner()
				yield* again.machines.start("ses_a")
				expect(yield* ask(again.proxy.port, a)).toBe(403)
				expect(yield* ask(again.proxy.port, b)).toBe(407)

				yield* again.machines.remove("ses_a")
				yield* again.machines.start("ses_a")
				expect(yield* ask(again.proxy.port, a)).toBe(407)
				expect(yield* ask(again.proxy.port, proxyOf(containers.get("checkfu-env_1-ses_a")))).toBe(
					403,
				)
			}).pipe(
				Effect.scoped,
				Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
			)
		}),
	)

	it.effect("does not take a login back while its container is being removed", () =>
		Effect.gen(function* () {
			const { containers, spawner } = daemon()
			yield* Effect.gen(function* () {
				const killed = yield* runner()
				yield* killed.machines.start("ses_a")
				const url = proxyOf(containers.get("checkfu-env_1-ses_a"))
				const asked = yield* Deferred.make<void>()
				const answer = yield* Deferred.make<void>()
				const slow = ChildProcessSpawner.make((command) =>
					Effect.tap(spawner.spawn(command), () =>
						command._tag === "StandardCommand" && command.args.includes("{{json .Config}}")
							? Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answer))
							: Effect.void,
					),
				)
				const again = yield* Effect.provideService(
					runner(),
					ChildProcessSpawner.ChildProcessSpawner,
					slow,
				)
				const starting = yield* Effect.forkChild(again.machines.start("ses_a"))
				yield* Deferred.await(asked)
				yield* again.machines.remove("ses_a")
				yield* Deferred.succeed(answer, undefined)
				yield* Fiber.join(starting)
				expect(yield* ask(again.proxy.port, url)).toBe(407)
			}).pipe(
				Effect.scoped,
				Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
			)
		}),
	)
})

describe("dockerMachines bounded output and per-session proxy tokens", () => {
	it.effect(
		"caps stdout (head) and stderr (tail) buffering without retaining chunks beyond the cap",
		() =>
			Effect.gen(function* () {
				const stdoutPayload = new Uint8Array(2500)
				for (let i = 0; i < stdoutPayload.byteLength; i += 1) {
					stdoutPayload[i] = 65 + (i % 26)
				}
				const stderrPayload = new Uint8Array(2500)
				for (let i = 0; i < stderrPayload.byteLength; i += 1) {
					stderrPayload[i] = 97 + (i % 26)
				}

				const chunk = (data: Uint8Array, size: number): Array<Uint8Array> => {
					const out: Array<Uint8Array> = []
					for (let offset = 0; offset < data.byteLength; offset += size) {
						out.push(data.subarray(offset, Math.min(data.byteLength, offset + size)))
					}
					return out
				}

				const fakeSpawner = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand") {
						return Effect.die(new Error("Expected StandardCommand"))
					}
					return Effect.succeed(
						makeFakeHandle({
							exitCode: 0,
							stdoutChunks: chunk(stdoutPayload, 137),
							stderrChunks: chunk(stderrPayload, 149),
						}),
					)
				})

				const machines = yield* dockerMachines({
					image: "ghcr.io/checkfu/sandbox:test",
					environmentId: "env_1",
					runnerId: "runner_1",
					maxStdoutBytes: 1024,
					maxStderrBytes: 512,
				}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner))

				const ran = yield* machines.exec("ses_noisy", {
					argv: ["cat"],
					cwd: null,
					env: {},
					stdin: undefined,
				})

				expect(ran.exitCode).toBe(0)
				expect(ran.stdout.byteLength).toBe(1024)
				expect(ran.stdoutTruncated).toBe(true)
				expect(ran.stdout).toEqual(stdoutPayload.subarray(0, 1024))

				expect(ran.stderr.byteLength).toBe(512)
				expect(ran.stderrTruncated).toBe(true)
				expect(ran.stderr).toEqual(stderrPayload.subarray(stderrPayload.byteLength - 512))
			}),
	)

	it.effect("asks Docker before it calls a machine missing, and stops a cancelled command", () =>
		Effect.gen(function* () {
			let state = "true"
			const calls: Array<ReadonlyArray<string>> = []
			const spawner = ChildProcessSpawner.make((command) => {
				if (command._tag !== "StandardCommand") {
					return Effect.die(new Error("Expected StandardCommand"))
				}
				const args = command.args.map((arg) =>
					typeof arg === "string" ? arg : Redacted.value(arg),
				)
				calls.push(args)
				if (args.includes("sleep")) {
					return Effect.never
				}
				return Effect.succeed(
					makeFakeHandle(
						args[0] === "inspect"
							? { exitCode: 0, stdoutChunks: [utf8.encode(state)] }
							: args.includes("grep")
								? {
										exitCode: 7,
										stderrChunks: [
											utf8.encode("Error response from daemon: No such container: other"),
										],
									}
								: { exitCode: 0 },
					),
				)
			})
			const machines = yield* dockerMachines({
				image: "sandbox:test",
				environmentId: "env_1",
				runnerId: "r1",
			}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
			const run = (...argv: ReadonlyArray<string>) =>
				machines.exec("ses", { argv, cwd: null, env: {}, stdin: undefined })
			expect((yield* run("grep", "container", "docker.log")).exitCode).toBe(7)
			state = "false"
			expect((yield* Effect.flip(run("grep", "container", "docker.log"))).message).toContain(
				"not running on this runner",
			)

			const slow = yield* Effect.forkChild(run("sleep", "600"), { startImmediately: true })
			yield* Fiber.interrupt(slow)
			const [started, stopped] = calls.slice(-2)
			expect(started).toEqual(expect.arrayContaining(["sleep", "600"]))
			expect(stopped?.join(" ")).toContain("kill -9")
			// Both name the same command.
			expect(stopped?.at(-1)).toBe(started?.at(-3))
		}),
	)

	it.effect("names a container command that Docker could not run, not its values", () =>
		Effect.gen(function* () {
			const real = yield* ChildProcessSpawner.ChildProcessSpawner
			const spawner = ChildProcessSpawner.make((command) =>
				command._tag === "StandardCommand"
					? real.spawn(ChildProcess.make("checkfu-test-no-such-docker", command.args))
					: Effect.die(new Error("Expected StandardCommand")),
			)
			const machines = yield* dockerMachines({
				image: "sandbox:test",
				environmentId: "env_1",
				runnerId: "r1",
			}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
			const failure = yield* Effect.flip(
				machines.exec("ses_A", {
					argv: ["deploy", "--password=value-in-command"],
					cwd: null,
					env: { DEPLOY_KEY: "value-in-variable" },
					stdin: undefined,
				}),
			)
			expect(failure.message).toContain("Docker could not run")
			expect(failure.message).toContain("exec")
			expect(failure.message).toContain("checkfu-env_1-ses_A")
			expect(failure.message).not.toContain("value-in")
		}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.effect("assigns distinct per-session proxy tokens on start and revokes them on remove", () =>
		Effect.gen(function* () {
			const proxy = yield* Effect.promise(() =>
				startRunnerEgressProxy({
					baseUrl: "https://api.checkfu.example",
					environmentId: "env_1",
					runnerKey: Redacted.make("ckr_secret"),
					allowedHosts: () => [],
					requireSessionTokens: true,
				}),
			)
			try {
				const runCalls: Array<ReadonlyArray<string>> = []
				const fakeSpawner = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand") {
						return Effect.die(new Error("Expected StandardCommand"))
					}
					const args = command.args.map((arg) =>
						typeof arg === "string" ? arg : Redacted.value(arg),
					)
					if (args[0] === "run") {
						runCalls.push(args)
					}
					return Effect.succeed(newSessionHandle(args))
				})

				const machines = yield* dockerMachines({
					image: "ghcr.io/checkfu/sandbox:test",
					environmentId: "env_1",
					runnerId: "runner_1",
					proxy: {
						url: proxy.containerUrl,
						urlForSession: proxy.sessionContainerUrl,
						onSessionRemoved: proxy.revokeSession,
						onRemoveAll: proxy.clearSessionTokens,
					},
				}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner))

				yield* machines.start("ses_A")
				yield* machines.start("ses_B")

				const proxyEnvA = runCalls[0]?.find((arg) => arg.startsWith("HTTP_PROXY="))
				const proxyEnvB = runCalls[1]?.find((arg) => arg.startsWith("HTTP_PROXY="))
				expect(proxyEnvA).toBeDefined()
				expect(proxyEnvB).toBeDefined()

				const urlA = new URL(proxyEnvA!.slice("HTTP_PROXY=".length))
				const urlB = new URL(proxyEnvB!.slice("HTTP_PROXY=".length))
				expect(urlA.username).toBe("ses_A")
				expect(urlB.username).toBe("ses_B")
				expect(urlA.password.length).toBeGreaterThanOrEqual(32)
				expect(urlB.password.length).toBeGreaterThanOrEqual(32)
				expect(urlA.password).not.toBe(urlB.password)

				// Removing ses_A revokes its token so starting ses_A again mints a fresh token.
				yield* machines.remove("ses_A")
				yield* machines.start("ses_A")
				const proxyEnvA2 = runCalls[2]?.find((arg) => arg.startsWith("HTTP_PROXY="))
				const urlA2 = new URL(proxyEnvA2!.slice("HTTP_PROXY=".length))
				expect(urlA2.password).not.toBe(urlA.password)
			} finally {
				yield* Effect.promise(() => proxy.close())
			}
		}),
	)

	it.effect(
		"starts each container without capabilities beyond setup's, without new privileges and within the runner's limits",
		() =>
			Effect.gen(function* () {
				const runCalls: Array<ReadonlyArray<string>> = []
				const fakeSpawner = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand") {
						return Effect.die(new Error("Expected StandardCommand"))
					}
					const args = command.args.map((arg) =>
						typeof arg === "string" ? arg : Redacted.value(arg),
					)
					if (args[0] === "run") {
						runCalls.push(args)
					}
					return Effect.succeed(newSessionHandle(args))
				})
				const start = (limits?: ContainerLimits) =>
					dockerMachines({
						image: "ghcr.io/checkfu/sandbox:test",
						environmentId: "env_1",
						runnerId: "runner_1",
						...(limits === undefined ? {} : { limits }),
					}).pipe(
						Effect.flatMap((machines) => machines.start("ses_A")),
						Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner),
					)
				yield* start()
				yield* start({ memory: "512m", pids: 128, readOnlyRoot: true })
				const ids = runCalls.flatMap((args) =>
					args.filter((arg) => arg.startsWith("CHECKFU_MACHINE_ID=")),
				)
				expect(ids).toHaveLength(2)
				expect(new Set(ids).size).toBe(2)
				const [defaults, bounded] = runCalls
				expect(defaults).toEqual(
					expect.arrayContaining([
						"--cap-drop=ALL",
						"--cap-add=SETUID",
						"--cap-add=SETGID",
						"--cap-add=CHOWN",
						"--security-opt=no-new-privileges",
						"--pids-limit=4096",
						"--memory=4g",
						"--memory-swap=4g",
					]),
				)
				expect(defaults).not.toContain("--read-only")
				expect(defaults?.filter((arg) => arg.startsWith("--cap-add="))).toHaveLength(7)
				expect(defaults?.indexOf("--cap-drop=ALL")).toBeLessThan(
					defaults?.indexOf("ghcr.io/checkfu/sandbox:test") ?? 0,
				)
				// The container runs the image's workspace agent, as a Checkfu-hosted machine does.
				expect(defaults?.slice(-4)).toEqual([
					"ghcr.io/checkfu/sandbox:test",
					"sh",
					"-c",
					MACHINE_ENTRYPOINT_SCRIPT,
				])
				expect(bounded).toEqual(
					expect.arrayContaining([
						"--pids-limit=128",
						"--memory=512m",
						"--memory-swap=512m",
						"--read-only",
						"--tmpfs=/tmp",
						"--tmpfs=/run",
					]),
				)
			}),
	)

	const recording = (answer: (args: ReadonlyArray<string>) => string = () => "") => {
		const calls: Array<ReadonlyArray<string>> = []
		const spawner = ChildProcessSpawner.make((command) => {
			if (command._tag !== "StandardCommand") {
				return Effect.die(new Error("Expected StandardCommand"))
			}
			const args = command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg)))
			calls.push(args)
			return Effect.succeed(
				args[0] === "inspect"
					? newSessionHandle(args)
					: makeFakeHandle({ exitCode: 0, stdoutChunks: [utf8.encode(answer(args))] }),
			)
		})
		return { calls, spawner }
	}

	it.effect("mounts the operator's folders read-only unless marked writable, written as them", () =>
		Effect.gen(function* () {
			const { calls, spawner } = recording()
			const machines = yield* dockerMachines({
				image: "sandbox:test",
				environmentId: "env_1",
				runnerId: "r1",
				hostMounts: [
					{ name: "docs", source: "/home/me/docs", access: "read_only" },
					{ name: "out", source: "/home/me/out", access: "read_write" },
				],
				writeAs: 1000,
			}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
			yield* machines.start("ses_A")
			const run = calls.find((args) => args[0] === "run") ?? []
			expect(run.flatMap((arg, at) => (run[at - 1] === "--mount" ? [arg] : []))).toEqual([
				"type=bind,source=/home/me/docs,target=/mnt/host/docs,bind-propagation=rprivate,readonly,bind-recursive=readonly",
				"type=bind,source=/home/me/out,target=/mnt/host/out,bind-propagation=rprivate",
			])
			expect(run).toContain("--cap-drop=ALL")
			expect(run.lastIndexOf("--mount")).toBeLessThan(run.indexOf("sandbox:test"))
			expect(calls.at(-1)?.slice(0, 2)).toEqual(["exec", "checkfu-env_1-ses_A"])
			expect(calls.at(-1)?.at(-1)).toBe("1000")
		}),
	)

	it.effect("removes the machines an earlier runner left with other folders", () =>
		Effect.gen(function* () {
			const mount = { name: "docs", source: "/home/me/docs", access: "read_only" } as const
			const withMount = recording()
			const options = { image: "sandbox:test", environmentId: "env_1", runnerId: "r1" }
			const machines = yield* dockerMachines({ ...options, hostMounts: [mount] }).pipe(
				Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, withMount.spawner),
			)
			yield* machines.start("ses_A")
			const label = withMount.calls.flat().find((arg) => arg.startsWith("checkfu.mounts=")) ?? ""
			const digest = label.slice("checkfu.mounts=".length)
			expect(digest).not.toBe("")
			const removedBy = (hostMounts: ReadonlyArray<typeof mount>) =>
				Effect.gen(function* () {
					const { calls, spawner } = recording((args) =>
						args[0] === "ps" ? `mounted ${digest}\nplain \n` : "",
					)
					const restarted = yield* dockerMachines({ ...options, hostMounts }).pipe(
						Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
					)
					yield* restarted.removeOutdated
					return calls.filter((args) => args[0] === "rm")
				})
			expect(yield* removedBy([mount])).toEqual([["rm", "-f", "plain"]])
			expect(yield* removedBy([])).toEqual([["rm", "-f", "mounted"]])
		}),
	)

	it.effect(
		"runs the image for the platform it was built for, and the host's when none is named",
		() =>
			Effect.gen(function* () {
				const runCalls: Array<ReadonlyArray<string>> = []
				const fakeSpawner = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand") {
						return Effect.die(new Error("Expected StandardCommand"))
					}
					const args = command.args.map((arg) =>
						typeof arg === "string" ? arg : Redacted.value(arg),
					)
					if (args[0] === "run") {
						runCalls.push(args)
					}
					return Effect.succeed(newSessionHandle(args))
				})
				const start = (platform?: string) =>
					dockerMachines({
						image: "ghcr.io/checkfu/sandbox:test",
						environmentId: "env_1",
						runnerId: "runner_1",
						...(platform === undefined ? {} : { platform }),
					}).pipe(
						Effect.flatMap((machines) => machines.start("ses_A")),
						Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner),
					)
				yield* start("linux/amd64")
				yield* start()
				const [pinned, host] = runCalls
				const at = pinned?.indexOf("--platform") ?? -1
				expect(at).toBeGreaterThan(0)
				expect(pinned?.[at + 1]).toBe("linux/amd64")
				expect(at).toBeLessThan(pinned?.indexOf("ghcr.io/checkfu/sandbox:test") ?? 0)
				expect(host).not.toContain("--platform")
			}),
	)

	it("asks for the sandbox image's own platform, which its workflow builds, and names emulation", () => {
		const workflow = readFileSync(
			new URL("../../../.github/workflows/sandbox-image.yml", import.meta.url),
			"utf8",
		)
		expect(workflow).toContain(`docker build --platform ${SANDBOX_IMAGE_PLATFORM}`)
		expect(machinePlatform({ image: undefined, platform: undefined })).toBe("linux/amd64")
		expect(machinePlatform({ image: "my/image:1", platform: undefined })).toBeUndefined()
		expect(machinePlatform({ image: undefined, platform: "linux/arm64" })).toBe("linux/arm64")
		expect(describePlatform("linux/amd64", "arm64")).toBe(
			"linux/amd64, emulated on this arm64 host",
		)
		expect(describePlatform("linux/amd64", "x64")).toBe("linux/amd64")
		expect(describePlatform(undefined, "arm64")).toBe("the host's platform")
	})

	it.live("serve prints each machine it could not start with docker's reason", () =>
		Effect.gen(function* () {
			const logged: Array<string> = []
			const reports: Array<RunnerWorkResult> = []
			let leased = false
			const work: WorkClient = {
				lease: () => {
					if (leased) {
						return Effect.as(Effect.sleep("20 millis"), [])
					}
					leased = true
					return Effect.succeed([
						{
							id: "work_start",
							session_id: "ses_1",
							op: "start",
							argv: [],
							cwd: null,
							env: {},
							stdin_base64: null,
							stdin_file: null,
						} satisfies RunnerWorkItem,
					])
				},
				heartbeat: () => Effect.succeed({ cancel: [], expired: [] }),
				report: (_id, result) => Effect.sync(() => void reports.push(result)),
				input: () => Effect.succeed(new Uint8Array()),
				output: () => Effect.succeed("file_unused"),
			}
			const machines: Machines = {
				start: () =>
					Effect.succeed({
						exitCode: 125,
						stdout: new Uint8Array(),
						stderr: utf8.encode(
							"Unable to find image 'ghcr.io/checkfu/sandbox:abc' locally\ndocker: Error response from daemon: no matching manifest for linux/arm64/v8 in the manifest list entries\n\nRun 'docker run --help' for more information\n",
						),
					}),
				exec: () => Effect.die(new Error("unused")),
				remove: () => Effect.die(new Error("unused")),
				removeAll: Effect.void,
			}
			const stop = yield* Deferred.make<void>()
			const fiber = yield* Effect.forkChild(
				serve({
					work,
					machines,
					capacity: 1,
					heartbeatEvery: "1 hour",
					retryAfter: "5 millis",
					stop: Deferred.await(stop),
					log: (line) => Effect.sync(() => void logged.push(line)),
				}),
			)
			while (reports.length === 0) {
				yield* Effect.sleep("5 millis")
			}
			yield* Deferred.succeed(stop, undefined)
			yield* Fiber.join(fiber)

			expect(reports[0]).toMatchObject({ exit_code: 125 })
			expect(logged).toContain(
				"Could not start the machine of session ses_1: Unable to find image 'ghcr.io/checkfu/sandbox:abc' locally / docker: Error response from daemon: no matching manifest for linux/arm64/v8 in the manifest list entries",
			)
			expect(machineFailure({ error: "Docker is not running" })).toBe("Docker is not running")
			expect(machineFailure({ exit_code: 0, stdout: "", stderr: "" })).toBeUndefined()
		}),
	)

	it.live("serve reports an error instead of uploading truncated stdout", () =>
		Effect.gen(function* () {
			const reports: Array<{ readonly id: string; readonly result: RunnerWorkResult }> = []
			let uploads = 0
			let leased = false
			const work: WorkClient = {
				lease: () => {
					if (leased) {
						return Effect.as(Effect.sleep("20 millis"), [])
					}
					leased = true
					return Effect.succeed([
						{
							id: "work_trunc",
							session_id: "ses_1",
							op: "exec",
							argv: ["yes"],
							cwd: null,
							env: {},
							stdin_base64: null,
							stdin_file: null,
						} satisfies RunnerWorkItem,
					])
				},
				heartbeat: () => Effect.succeed({ cancel: [], expired: [] }),
				report: (id, result) => Effect.sync(() => void reports.push({ id, result })),
				input: () => Effect.succeed(new Uint8Array()),
				output: () =>
					Effect.sync(() => {
						uploads += 1
						return "file_should_not_upload"
					}),
			}
			const machines: Machines = {
				start: () =>
					Effect.succeed({ exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }),
				exec: () =>
					Effect.succeed({
						exitCode: 0,
						stdout: utf8.encode("truncated"),
						stderr: new Uint8Array(),
						stdoutTruncated: true,
					}),
				remove: () =>
					Effect.succeed({ exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }),
				removeAll: Effect.void,
			}

			const stop = yield* Deferred.make<void>()
			const fiber = yield* Effect.forkChild(
				serve({
					work,
					machines,
					capacity: 1,
					heartbeatEvery: "1 hour",
					retryAfter: "5 millis",
					stop: Deferred.await(stop),
					log: () => Effect.void,
				}),
			)
			while (reports.length === 0) {
				yield* Effect.sleep("5 millis")
			}
			yield* Deferred.succeed(stop, undefined)
			yield* Fiber.join(fiber)

			expect(uploads).toBe(0)
			expect(reports).toHaveLength(1)
			expect(reports[0]?.result).toEqual({
				error: expect.stringContaining("wrote more than"),
			})
		}),
	)

	it.live(
		"serve keeps the allowlist each work item carries for its session until the session is removed",
		() =>
			Effect.gen(function* () {
				const item = (
					id: string,
					op: RunnerWorkItem["op"],
					hosts?: ReadonlyArray<string> | null,
				): RunnerWorkItem => ({
					id,
					session_id: "ses_1",
					op,
					argv: op === "exec" ? ["true"] : [],
					cwd: null,
					env: {},
					stdin_base64: null,
					stdin_file: null,
					...(hosts === undefined ? {} : { allowed_hosts: hosts }),
				})
				const batches = [
					[item("w1", "start", ["github.com"])],
					[item("w2", "exec")],
					[item("w3", "exec", ["pypi.org"])],
					[item("w4", "remove", ["pypi.org"])],
				]
				const allowlists = sessionAllowlists(null)
				const seen: Array<ReadonlyArray<string> | null> = []
				const whileRemoving: Array<ReadonlyArray<string> | null> = []
				const reported: Array<string> = []
				const ok = { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }
				const work: WorkClient = {
					lease: () => {
						const next =
							batches.length > 0 && reported.length === 4 - batches.length
								? batches.shift()
								: undefined
						return next === undefined
							? Effect.as(Effect.sleep("5 millis"), [])
							: Effect.succeed(next)
					},
					heartbeat: () => Effect.succeed({ cancel: [], expired: [] }),
					report: (id) =>
						Effect.sync(() => {
							seen.push(allowlists.of("ses_1"))
							reported.push(id)
						}),
					input: () => Effect.succeed(new Uint8Array()),
					output: () => Effect.succeed("file_unused"),
				}
				const machines: Machines = {
					start: () => Effect.succeed(ok),
					exec: () => Effect.succeed(ok),
					remove: () =>
						Effect.sync(() => {
							whileRemoving.push(allowlists.of("ses_1"))
							return ok
						}),
					removeAll: Effect.void,
				}
				const stop = yield* Deferred.make<void>()
				const fiber = yield* Effect.forkChild(
					serve({
						work,
						machines,
						capacity: 1,
						heartbeatEvery: "1 hour",
						retryAfter: "5 millis",
						stop: Deferred.await(stop),
						log: () => Effect.void,
						allowlists,
					}),
				)
				while (reported.length < 4) {
					yield* Effect.sleep("5 millis")
				}
				yield* Deferred.succeed(stop, undefined)
				yield* Fiber.join(fiber)
				expect(seen).toEqual([["github.com"], ["github.com"], ["pypi.org"], null])
				expect(whileRemoving).toEqual([["pypi.org"]])
			}),
	)
})
