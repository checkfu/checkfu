import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Scope from "effect/Scope"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import { spawn } from "node:child_process"
import { createServer as createHttpServer } from "node:http"
import { createServer, connect } from "node:net"
import type { Server } from "node:net"
import { EnvironmentId } from "@checkfu/sdk/Schemas"
import { scopedRunnerEgressProxy } from "../src/SelfHosted/EgressProxy.ts"
import {
	EGRESS_ALIAS,
	EGRESS_PORT,
	FORWARD_SCRIPT,
	scopedEgressNetwork,
} from "../src/SelfHosted/EgressNetwork.ts"

const utf8 = new TextEncoder()

const handle = (exitCode: number, stderr = "", stdout = "") => {
	const code = ChildProcessSpawner.ExitCode(exitCode)
	return ChildProcessSpawner.makeHandle({
		pid: ChildProcessSpawner.ProcessId(1),
		exitCode: Effect.succeed(code),
		exitStatus: Effect.succeed({ _tag: "Exited", code }),
		isRunning: Effect.succeed(false),
		kill: () => Effect.void,
		stdin: Sink.drain,
		stdout: stdout === "" ? Stream.empty : Stream.make(utf8.encode(stdout)),
		stderr: stderr === "" ? Stream.empty : Stream.make(utf8.encode(stderr)),
		all: Stream.empty,
		getInputFd: () => Sink.drain,
		getOutputFd: () => Stream.empty,
		unref: Effect.succeed(Effect.void),
	})
}

const fakeDocker = (
	refuse?: (args: ReadonlyArray<string>) => string | undefined,
	say?: (args: ReadonlyArray<string>) => string | undefined,
) => {
	const calls: Array<ReadonlyArray<string>> = []
	const spawner = ChildProcessSpawner.make((command) => {
		if (command._tag !== "StandardCommand") {
			return Effect.die(new Error("Expected StandardCommand"))
		}
		const args = command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg)))
		calls.push(args)
		const refused = refuse?.(args)
		return Effect.succeed(refused === undefined ? handle(0, "", say?.(args)) : handle(1, refused))
	})
	return { calls, spawner }
}

const portOf = (server: Server): number => {
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("The server has no port.")
	}
	return address.port
}

const options = {
	runnerId: "build host",
	environmentId: "env_1",
	image: "ghcr.io/checkfu/sandbox:test",
	platform: "linux/amd64",
	proxyHost: "host.docker.internal",
	proxyPort: 41_234,
}

describe("each session's internal network", () => {
	it.effect(
		"gives each session its own internal network whose only other member is the forwarder, and removes them all at the end",
		() =>
			Effect.gen(function* () {
				const { calls, spawner } = fakeDocker()
				const scope = yield* Scope.make()
				const egress = yield* scopedEgressNetwork(options).pipe(
					Scope.provide(scope),
					Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				)
				expect(egress.forwarder).toBe("checkfu-runner-build-host-env_1-egress")
				expect(calls.slice(0, 3)).toEqual([
					[
						"inspect",
						"--type",
						"container",
						"-f",
						"{{if .State.Running}}{{json .Config.Cmd}}{{end}}",
						"checkfu-runner-build-host-env_1-egress",
					],
					["rm", "-f", "checkfu-runner-build-host-env_1-egress"],
					["network", "ls", "-q", "--filter", "label=checkfu.runner-egress=build host/env_1"],
				])
				const run = calls[3] ?? []
				expect(run.slice(0, 4)).toEqual([
					"run",
					"-d",
					"--name",
					"checkfu-runner-build-host-env_1-egress",
				])
				expect(run).toContain("--cap-drop=ALL")
				expect(run).not.toContain("--network")
				expect(run.slice(-7)).toEqual([
					"node",
					options.image,
					"-e",
					FORWARD_SCRIPT,
					"host.docker.internal",
					"41234",
					String(EGRESS_PORT),
				])
				expect(calls).toHaveLength(4)

				const joined = yield* Effect.provideService(
					Effect.all([egress.join("sesn_a"), egress.join("sesn/b")]),
					ChildProcessSpawner.ChildProcessSpawner,
					spawner,
				)
				expect(joined).toEqual([
					"checkfu-runner-build-host-env_1-session-sesn_a",
					"checkfu-runner-build-host-env_1-session-sesn-b",
				])
				const forA = calls.slice(4, 9)
				expect(forA).toEqual([
					["start", "checkfu-runner-build-host-env_1-egress"],
					[
						"network",
						"disconnect",
						"-f",
						"checkfu-runner-build-host-env_1-session-sesn_a",
						"checkfu-runner-build-host-env_1-egress",
					],
					["network", "rm", "checkfu-runner-build-host-env_1-session-sesn_a"],
					[
						"network",
						"create",
						"--internal",
						"--label",
						"checkfu.runner-egress=build host/env_1",
						"checkfu-runner-build-host-env_1-session-sesn_a",
					],
					[
						"network",
						"connect",
						"--alias",
						EGRESS_ALIAS,
						"checkfu-runner-build-host-env_1-session-sesn_a",
						"checkfu-runner-build-host-env_1-egress",
					],
				])
				calls.length = 0
				yield* Effect.provideService(
					egress.leave("sesn_a"),
					ChildProcessSpawner.ChildProcessSpawner,
					spawner,
				)
				expect(calls).toEqual([
					[
						"network",
						"disconnect",
						"-f",
						"checkfu-runner-build-host-env_1-session-sesn_a",
						"checkfu-runner-build-host-env_1-egress",
					],
					["network", "rm", "checkfu-runner-build-host-env_1-session-sesn_a"],
				])
				calls.length = 0
				yield* Scope.close(scope, Exit.void)
				expect(calls).toEqual([
					["rm", "-f", "checkfu-runner-build-host-env_1-egress"],
					["network", "ls", "-q", "--filter", "label=checkfu.runner-egress=build host/env_1"],
				])
			}),
	)

	it.effect("fails, and leaves nothing behind, when Docker cannot start the forwarder", () =>
		Effect.gen(function* () {
			const { calls, spawner } = fakeDocker((args) =>
				args[0] === "run" ? "Unable to find image" : undefined,
			)
			const failure = yield* scopedEgressNetwork(options).pipe(
				Effect.scoped,
				Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				Effect.flip,
			)
			expect(failure.message).toBe(
				"Could not start the runner's egress forwarder: Unable to find image",
			)
			expect(calls.slice(-2)).toEqual([
				["rm", "-f", "checkfu-runner-build-host-env_1-egress"],
				["network", "ls", "-q", "--filter", "label=checkfu.runner-egress=build host/env_1"],
			])
		}),
	)

	it.effect(
		"starts a forwarder that stopped again before a session joins it, or refuses the session",
		() =>
			Effect.gen(function* () {
				let running = true
				let removed = false
				const { calls, spawner } = fakeDocker((args) => {
					if (args[0] === "start") {
						if (removed) {
							return "Error response from daemon: No such container: egress"
						}
						running = true
					}
					return undefined
				})
				yield* Effect.gen(function* () {
					const egress = yield* scopedEgressNetwork(options)
					running = false
					yield* egress.join("sesn_a")
					expect(running).toBe(true)
					running = false
					yield* egress.rejoin("sesn_a")
					expect(running).toBe(true)
					removed = true
					calls.length = 0
					const refused = yield* Effect.flip(egress.join("sesn_b"))
					expect(refused.message).toBe(
						"The runner's egress forwarder stopped and could not start again, so restart the runner: Error response from daemon: No such container: egress",
					)
					expect(calls).toHaveLength(1)
				}).pipe(
					Effect.scoped,
					Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				)
			}),
	)

	it.effect("refuses a session, and removes its network, when the forwarder cannot join it", () =>
		Effect.gen(function* () {
			const { calls, spawner } = fakeDocker((args) =>
				args[1] === "connect" ? "endpoint with name already exists" : undefined,
			)
			const failure = yield* Effect.gen(function* () {
				const egress = yield* scopedEgressNetwork(options)
				return yield* egress.join("sesn_a")
			}).pipe(
				Effect.scoped,
				Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				Effect.flip,
			)
			expect(failure.message).toBe(
				"Could not join the egress forwarder to the session's network: endpoint with name already exists",
			)
			expect(calls).toContainEqual([
				"network",
				"rm",
				"checkfu-runner-build-host-env_1-session-sesn_a",
			])
		}),
	)

	const startedNextTo = (cmd: ReadonlyArray<string>, proxyPort = options.proxyPort) => {
		const { calls, spawner } = fakeDocker(undefined, (args) =>
			args[0] === "inspect" ? `${JSON.stringify(cmd)}\n` : undefined,
		)
		return scopedEgressNetwork({ ...options, proxyPort }).pipe(
			Effect.scoped,
			Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
			Effect.result,
			Effect.map((result) => ({ result, calls })),
		)
	}
	const forwarderOf = (port: number) => [
		"-e",
		FORWARD_SCRIPT,
		"host.docker.internal",
		String(port),
		String(EGRESS_PORT),
	]
	const otherRunner = scopedRunnerEgressProxy({
		baseUrl: "http://localhost:1337",
		environmentId: EnvironmentId.make("env_1"),
		runnerKey: Redacted.make("ckr_test"),
		allowedHosts: () => null,
		host: "127.0.0.1",
		port: 0,
		containerHost: EGRESS_ALIAS,
		requireSessionTokens: true,
	})

	it.live("leaves the forwarder of a runner with the same name that still runs", () =>
		Effect.gen(function* () {
			const other = yield* otherRunner
			const { result, calls } = yield* startedNextTo(forwarderOf(other.port))
			expect(Result.isFailure(result) && result.failure.message).toBe(
				"A runner named build host already serves this environment on this machine. Stop it first, or give this one another name with --runner-id.",
			)
			expect(calls.map(([command]) => command)).toEqual(["inspect"])
		}).pipe(Effect.scoped),
	)

	it.live("replaces the forwarder of a killed runner, whoever has its port now", () =>
		Effect.gen(function* () {
			const own = yield* otherRunner
			const killed = yield* startedNextTo(forwarderOf(own.port), own.port)
			expect(Result.isSuccess(killed.result)).toBe(true)
			const stranger = yield* Effect.acquireRelease(
				Effect.promise(async () => {
					const server = createHttpServer((_request, response) => response.end("hello"))
					await new Promise<void>((resolve) => {
						server.listen(0, "127.0.0.1", resolve)
					})
					return server
				}),
				(server) => Effect.sync(() => server.close()),
			)
			const reused = yield* startedNextTo(forwarderOf(portOf(stranger)))
			expect(Result.isSuccess(reused.result)).toBe(true)
		}).pipe(Effect.scoped),
	)

	it.live("forwards a connection to the proxy's host and port", () =>
		Effect.promise(async () => {
			const proxy = createServer((socket) => socket.end("proxied\n"))
			await new Promise<void>((resolve) => {
				proxy.listen(0, "127.0.0.1", resolve)
			})
			const target = portOf(proxy)
			const listener = createServer()
			await new Promise<void>((resolve) => {
				listener.listen(0, "127.0.0.1", resolve)
			})
			const listen = portOf(listener)
			await new Promise<void>((resolve) => {
				listener.close(() => resolve())
			})
			const forwarder = spawn(
				process.execPath.endsWith("bun") ? "node" : process.execPath,
				["-e", FORWARD_SCRIPT, "127.0.0.1", String(target), String(listen)],
				{ stdio: "ignore" },
			)
			try {
				const answer = await new Promise<string>((resolve, reject) => {
					const attempt = (left: number) => {
						const socket = connect(listen, "127.0.0.1")
						let data = ""
						socket.on("data", (chunk) => (data += chunk.toString()))
						socket.on("end", () => resolve(data))
						socket.on("error", (error) =>
							left > 0 ? setTimeout(() => attempt(left - 1), 100) : reject(error),
						)
					}
					attempt(50)
				})
				expect(answer).toBe("proxied\n")
			} finally {
				forwarder.kill()
				proxy.close()
			}
		}),
	)
})
