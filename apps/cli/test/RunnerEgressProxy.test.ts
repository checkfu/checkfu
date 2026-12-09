import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Sink from "effect/Sink"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { request as httpRequest } from "node:http"
import { connect as netConnect, createServer as createNetServer } from "node:net"
import type { Socket } from "node:net"
import { dockerMachines } from "../src/SelfHosted/Docker.ts"
import {
	checkEgressDestination,
	NATIVE_RELAY_CONVERSATION_HEADER,
	NATIVE_RELAY_ORIGIN,
	RUNNER_ENVIRONMENT_HEADER,
	RUNNER_KEY_HEADER,
	RUNNER_RELAY_PATH_PREFIX,
	startRunnerEgressProxy,
} from "../src/SelfHosted/EgressProxy.ts"

const proxyHttp = (
	proxyPort: number,
	targetUrl: string,
	options: {
		readonly method?: string
		readonly headers?: Readonly<Record<string, string>>
		readonly body?: string
	} = {},
) =>
	new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port: proxyPort,
				method: options.method ?? "GET",
				path: targetUrl,
				headers: options.headers,
			},
			(res) => {
				const chunks: Array<Buffer> = []
				res.on("data", (chunk: Buffer) => chunks.push(chunk))
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						body: Buffer.concat(chunks).toString("utf8"),
					}),
				)
			},
		)
		req.on("error", reject)
		if (options.body !== undefined) {
			req.write(options.body)
		}
		req.end()
	})

const proxyConnect = (proxyPort: number, authority: string, payload?: string) =>
	new Promise<{ readonly status: number; readonly data: string }>((resolve, reject) => {
		const req = httpRequest({
			host: "127.0.0.1",
			port: proxyPort,
			method: "CONNECT",
			path: authority,
		})
		req.on("connect", (res, socket: Socket) => {
			const status = res.statusCode ?? 0
			if (status !== 200 || payload === undefined) {
				socket.destroy()
				resolve({ status, data: "" })
				return
			}
			const chunks: Array<Buffer> = []
			socket.on("data", (chunk: Buffer) => chunks.push(chunk))
			socket.on("end", () => resolve({ status, data: Buffer.concat(chunks).toString("utf8") }))
			socket.end(payload)
		})
		req.on("error", reject)
		req.end()
	})

describe("self-hosted runner egress and relay proxy", () => {
	it("enforces C15 allowed_hosts and blocks private hosts under unrestricted mode", () => {
		expect(
			checkEgressDestination(["api.github.com"], "api.github.com", "api.github.com").allowed,
		).toBe(true)
		expect(checkEgressDestination(["api.github.com"], "evil.example", "evil.example").allowed).toBe(
			false,
		)
		expect(checkEgressDestination(null, "127.0.0.1:8080", "127.0.0.1").allowed).toBe(false)
		expect(checkEgressDestination(null, "api.github.com", "api.github.com").allowed).toBe(true)
	})

	it("forwards NATIVE_RELAY_ORIGIN with CHECKFU_RUNNER_KEY while gating HTTP egress by allowed_hosts", async () => {
		const upstreamSeen: Array<{
			readonly url: string
			readonly runnerKey: string | null
			readonly environmentId: string | null
			readonly auth: string | null
			readonly body: string
		}> = []
		let allowed: ReadonlyArray<string> | null = ["api.github.com"]

		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret_runner_key"),
			allowedHosts: () => allowed,
			fetch: async (input, init) => {
				const request = new Request(input, init)
				upstreamSeen.push({
					url: request.url,
					runnerKey: request.headers.get(RUNNER_KEY_HEADER),
					environmentId: request.headers.get(RUNNER_ENVIRONMENT_HEADER),
					auth: request.headers.get("authorization"),
					body: await request.text(),
				})
				return new Response("upstream-ok", { status: 200 })
			},
		})
		try {
			// Relay request bypasses allowed_hosts and authenticates with CHECKFU_RUNNER_KEY.
			const relayRes = await proxyHttp(proxy.port, `${NATIVE_RELAY_ORIGIN}/v1/messages?turn=1`, {
				method: "POST",
				headers: { authorization: "Bearer turn-lease-token", "content-type": "application/json" },
				body: '{"hello":"world"}',
			})
			expect(relayRes.status).toBe(200)
			expect(relayRes.body).toBe("upstream-ok")

			// Disallowed external host is blocked with 403.
			const blocked = await proxyHttp(proxy.port, "http://blocked.example/data")
			expect(blocked.status).toBe(403)

			// Allowed external host succeeds and NEVER receives CHECKFU_RUNNER_KEY.
			const allowedRes = await proxyHttp(proxy.port, "http://api.github.com/status", {
				headers: { [RUNNER_KEY_HEADER]: "spoofed" },
			})
			expect(allowedRes.status).toBe(200)

			// Unrestricted mode still blocks loopback/private hosts.
			allowed = null
			const privateBlocked = await proxyHttp(proxy.port, "http://127.0.0.1:9999/secret")
			expect(privateBlocked.status).toBe(403)

			expect(upstreamSeen).toEqual([
				{
					url: `https://api.checkfu.example${RUNNER_RELAY_PATH_PREFIX}/v1/messages?turn=1`,
					runnerKey: "ckr_secret_runner_key",
					environmentId: "env_self_1",
					auth: "Bearer turn-lease-token",
					body: '{"hello":"world"}',
				},
				{
					url: "http://api.github.com/status",
					runnerKey: null,
					environmentId: null,
					auth: null,
					body: "",
				},
			])
		} finally {
			await proxy.close()
		}
	})

	it("streams upstream relay chunks incrementally before EOF so model previews arrive live", async () => {
		let releaseSecond!: () => void
		const secondGate = new Promise<void>((resolve) => {
			releaseSecond = resolve
		})
		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret_runner_key"),
			allowedHosts: () => [],
			fetch: async () => {
				const encoder = new TextEncoder()
				const stream = new ReadableStream<Uint8Array>({
					async start(controller) {
						controller.enqueue(encoder.encode("data: chunk-1\n\n"))
						await secondGate
						controller.enqueue(encoder.encode("data: chunk-2\n\n"))
						controller.close()
					},
				})
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})
			},
		})
		try {
			const observed = await new Promise<{
				readonly status: number
				readonly firstBeforeEof: string
				readonly rest: string
			}>((resolve, reject) => {
				const req = httpRequest(
					{
						host: "127.0.0.1",
						port: proxy.port,
						method: "POST",
						path: `${NATIVE_RELAY_ORIGIN}/v1/messages`,
					},
					(res) => {
						let firstBeforeEof = ""
						let rest = ""
						let released = false
						res.on("data", (chunk: Buffer) => {
							const text = chunk.toString("utf8")
							if (!released) {
								firstBeforeEof += text
								if (firstBeforeEof.includes("chunk-1")) {
									released = true
									// Proves chunk-1 reached the client while the upstream stream is still open!
									releaseSecond()
								}
							} else {
								rest += text
							}
						})
						res.on("end", () => resolve({ status: res.statusCode ?? 0, firstBeforeEof, rest }))
						res.on("error", reject)
					},
				)
				req.on("error", reject)
				req.end('{"stream":true}')
			})
			expect(observed.status).toBe(200)
			expect(observed.firstBeforeEof).toContain("data: chunk-1")
			expect(observed.rest).toContain("data: chunk-2")
		} finally {
			releaseSecond()
			await proxy.close()
		}
	})

	it("tunnels allowed HTTPS CONNECT hosts and rejects disallowed CONNECT hosts with 403", async () => {
		const echoServer = createNetServer((socket) => {
			socket.on("data", (chunk) => socket.end(chunk))
		})
		await new Promise<void>((resolve) => {
			echoServer.listen(0, "127.0.0.1", resolve)
		})
		const echoAddress = echoServer.address()
		if (echoAddress === null || typeof echoAddress === "string") {
			throw new Error("Expected TCP address")
		}

		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => ["allowed.example:443"],
			connect: (_port, _host) => {
				// Route the allowed logical host to our local loopback echo server.
				return netConnect(echoAddress.port, "127.0.0.1")
			},
		})
		try {
			const denied = await proxyConnect(proxy.port, "blocked.example:443")
			expect(denied.status).toBe(403)

			const ok = await proxyConnect(proxy.port, "allowed.example:443", "ping-tunnel")
			expect(ok.status).toBe(200)
			expect(ok.data).toBe("ping-tunnel")
		} finally {
			await proxy.close()
			await new Promise<void>((resolve) => {
				echoServer.close(() => resolve())
			})
		}
	})

	it.effect(
		"configures Docker containers with proxy env, host-gateway, and network isolation",
		() =>
			Effect.gen(function* () {
				const invocations: Array<ReadonlyArray<string>> = []
				const fakeSpawner = ChildProcessSpawner.make((command) => {
					if (command._tag !== "StandardCommand") {
						return Effect.die(new Error("Expected StandardCommand"))
					}
					const args = command.args.map((arg) =>
						typeof arg === "string" ? arg : Redacted.value(arg),
					)
					invocations.push([command.command, ...args])
					const isInspect = args[0] === "inspect"
					const exitCode = ChildProcessSpawner.ExitCode(isInspect ? 1 : 0)
					return Effect.succeed(
						ChildProcessSpawner.makeHandle({
							pid: ChildProcessSpawner.ProcessId(1),
							exitCode: Effect.succeed(exitCode),
							exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
							isRunning: Effect.succeed(false),
							kill: () => Effect.void,
							stdin: Sink.drain,
							stdout: Stream.empty,
							stderr: Stream.empty,
							all: Stream.empty,
							getInputFd: () => Sink.drain,
							getOutputFd: () => Stream.empty,
							unref: Effect.succeed(Effect.void),
						}),
					)
				})
				const machines = yield* dockerMachines({
					image: "ghcr.io/checkfu/sandbox:test",
					environmentId: "env_1",
					runnerId: "runner_1",
					proxy: {
						url: "http://host.docker.internal:41234",
						noProxy: "localhost,127.0.0.1",
						network: "checkfu-isolated",
					},
				}).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner))

				const ran = yield* machines.start("ses_1")
				expect(ran.exitCode).toBe(0)
				const runCall = invocations.find((argv) => argv[1] === "run")
				expect(runCall).toBeDefined()
				expect(runCall).toContain("--add-host")
				expect(runCall).toContain("host.docker.internal:host-gateway")
				expect(runCall).toContain("--network")
				expect(runCall).toContain("checkfu-isolated")
				expect(runCall).toContain("HTTP_PROXY=http://host.docker.internal:41234")
				expect(runCall).toContain("HTTPS_PROXY=http://host.docker.internal:41234")
				expect(runCall).toContain("NODE_USE_ENV_PROXY=1")
				expect(runCall).toContain("NO_PROXY=localhost,127.0.0.1")
			}),
	)

	it("authenticates proxyToken and injects x-checkfu-conversation from Proxy-Authorization", async () => {
		expect(NATIVE_RELAY_CONVERSATION_HEADER).toBe("x-checkfu-conversation")
		let seenConversation: string | null = null
		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => null,
			proxyToken: "secret-proxy-token",
			fetch: async (input, init) => {
				const request = new Request(input, init)
				seenConversation = request.headers.get(NATIVE_RELAY_CONVERSATION_HEADER)
				return new Response("ok", { status: 200 })
			},
		})
		try {
			expect(proxy.sessionContainerUrl("ses_123")).toBe(
				`http://ses_123:secret-proxy-token@host.docker.internal:${proxy.port}`,
			)
			const unauth = await proxyHttp(proxy.port, `${NATIVE_RELAY_ORIGIN}/v1/responses`, {
				method: "POST",
				body: "{}",
			})
			expect(unauth.status).toBe(407)
			const authed = await proxyHttp(proxy.port, `${NATIVE_RELAY_ORIGIN}/v1/responses`, {
				method: "POST",
				headers: {
					"proxy-authorization": `Basic ${Buffer.from("ses_123:secret-proxy-token").toString("base64")}`,
				},
				body: "{}",
			})
			expect(authed.status).toBe(200)
			expect(seenConversation).toBe("ses_123")
		} finally {
			await proxy.close()
		}
	})
})
