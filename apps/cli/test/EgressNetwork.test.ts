import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import { spawn } from "node:child_process"
import { createServer, connect } from "node:net"
import type { Server } from "node:net"
import {
	EGRESS_ALIAS,
	FORWARD_SCRIPT,
	scopedEgressNetwork,
} from "../src/SelfHosted/EgressNetwork.ts"

const utf8 = new TextEncoder()

const handle = (exitCode: number, stderr = "") => {
	const code = ChildProcessSpawner.ExitCode(exitCode)
	return ChildProcessSpawner.makeHandle({
		pid: ChildProcessSpawner.ProcessId(1),
		exitCode: Effect.succeed(code),
		exitStatus: Effect.succeed({ _tag: "Exited", code }),
		isRunning: Effect.succeed(false),
		kill: () => Effect.void,
		stdin: Sink.drain,
		stdout: Stream.empty,
		stderr: stderr === "" ? Stream.empty : Stream.make(utf8.encode(stderr)),
		all: Stream.empty,
		getInputFd: () => Sink.drain,
		getOutputFd: () => Stream.empty,
		unref: Effect.succeed(Effect.void),
	})
}

const fakeDocker = (refuse?: (args: ReadonlyArray<string>) => string | undefined) => {
	const calls: Array<ReadonlyArray<string>> = []
	const spawner = ChildProcessSpawner.make((command) => {
		if (command._tag !== "StandardCommand") {
			return Effect.die(new Error("Expected StandardCommand"))
		}
		const args = command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg)))
		calls.push(args)
		const refused = refuse?.(args)
		return Effect.succeed(refused === undefined ? handle(0) : handle(1, refused))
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
	image: "ghcr.io/checkfu/sandbox:test",
	platform: "linux/amd64",
	proxyHost: "host.docker.internal",
	proxyPort: 41_234,
}

describe("the runner's internal network", () => {
	it.effect(
		"puts sessions on an internal network whose only way out is a forwarder to the proxy, and removes both at the end",
		() =>
			Effect.gen(function* () {
				const { calls, spawner } = fakeDocker()
				const scope = yield* Scope.make()
				const names = yield* scopedEgressNetwork(options).pipe(
					Scope.provide(scope),
					Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
				)
				expect(names).toEqual({
					network: "checkfu-runner-build-host",
					forwarder: "checkfu-runner-build-host-egress",
				})
				expect(calls.slice(2, 3)).toEqual([
					[
						"network",
						"create",
						"--internal",
						"--label",
						"checkfu.runner-egress=build host",
						"checkfu-runner-build-host",
					],
				])
				const run = calls[3] ?? []
				expect(run.slice(0, 4)).toEqual(["run", "-d", "--name", "checkfu-runner-build-host-egress"])
				expect(run).toContain("--cap-drop=ALL")
				expect(run.slice(-7)).toEqual([
					"node",
					options.image,
					"-e",
					FORWARD_SCRIPT,
					"host.docker.internal",
					"41234",
					"41234",
				])
				expect(calls[4]).toEqual([
					"network",
					"connect",
					"--alias",
					EGRESS_ALIAS,
					"checkfu-runner-build-host",
					"checkfu-runner-build-host-egress",
				])
				expect(calls).toHaveLength(5)
				yield* Scope.close(scope, Exit.void)
				expect(calls.slice(5)).toEqual([
					["rm", "-f", "checkfu-runner-build-host-egress"],
					["network", "rm", "checkfu-runner-build-host"],
				])
			}),
	)

	it.effect("fails, and leaves nothing behind, when Docker cannot make the network", () =>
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
				["rm", "-f", "checkfu-runner-build-host-egress"],
				["network", "rm", "checkfu-runner-build-host"],
			])
		}),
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
