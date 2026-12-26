import { describe, expect, it } from "@effect/vitest"
import { WORKSPACE_STORAGE_ORIGIN } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Sink from "effect/Sink"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { createServer as createHttpServer, request as httpRequest } from "node:http"
import { connect as netConnect, createServer as createNetServer, Socket } from "node:net"
import { Readable } from "node:stream"
import { dockerMachines } from "../src/SelfHosted/Docker.ts"
import { sessionAllowlists } from "../src/SelfHosted/SessionAllowlists.ts"
import {
	checkEgressDestination,
	pinnedHttpFetch,
	startRunnerEgressProxy,
	WORKSPACE_RELAY_ORIGIN,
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
	new Promise<{
		readonly status: number
		readonly body: string
		readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>
	}>((resolve, reject) => {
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
						headers: res.headers,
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

const proxyConnect = (
	proxyPort: number,
	authority: string,
	payload?: string,
	headers?: Readonly<Record<string, string>>,
) =>
	new Promise<{ readonly status: number; readonly phrase: string; readonly data: string }>(
		(resolve, reject) => {
			const req = httpRequest({
				host: "127.0.0.1",
				port: proxyPort,
				method: "CONNECT",
				path: authority,
				headers,
			})
			req.on("connect", (res, socket: Socket, head: Buffer) => {
				const status = res.statusCode ?? 0
				const phrase = res.statusMessage ?? ""
				if (status === 200 && payload === undefined) {
					socket.destroy()
					resolve({ status, phrase, data: "" })
					return
				}
				const chunks = [head]
				socket.on("data", (chunk: Buffer) => chunks.push(chunk))
				socket.on("end", () =>
					resolve({ status, phrase, data: Buffer.concat(chunks).toString("utf8") }),
				)
				socket.end(payload ?? "")
			})
			req.on("error", reject)
			req.end()
		},
	)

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

	it("gates HTTP egress by allowed_hosts and drops the headers Checkfu reserves", async () => {
		const upstreamSeen: Array<{
			readonly url: string
			readonly headers: Readonly<Record<string, string>>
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
					headers: Object.fromEntries(request.headers),
				})
				return new Response("upstream-ok", { status: 200 })
			},
		})
		try {
			// Disallowed external host is blocked with 403.
			const blocked = await proxyHttp(proxy.port, "http://blocked.example/data")
			expect(blocked.status).toBe(403)
			expect(blocked.body).toContain("this runner's --allowed-hosts")

			// Allowed external host succeeds and NEVER receives CHECKFU_RUNNER_KEY.
			const allowedRes = await proxyHttp(proxy.port, "http://api.github.com/status", {
				headers: {
					accept: "text/plain",
					"x-checkfu-runner-key": "spoofed",
					"x-checkfu-environment-id": "spoofed",
					"x-checkfu-conversation": "spoofed",
				},
			})
			expect(allowedRes.status).toBe(200)

			// Unrestricted mode still blocks loopback/private hosts.
			allowed = null
			const privateBlocked = await proxyHttp(proxy.port, "http://127.0.0.1:9999/secret")
			expect(privateBlocked.status).toBe(403)

			expect(upstreamSeen).toEqual([
				{
					url: "http://api.github.com/status",
					headers: { accept: "text/plain" },
				},
			])
		} finally {
			await proxy.close()
		}
	})

	it("streams upstream chunks incrementally before EOF so model previews arrive live", async () => {
		let releaseSecond!: () => void
		const secondGate = new Promise<void>((resolve) => {
			releaseSecond = resolve
		})
		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret_runner_key"),
			allowedHosts: () => ["api.example.com"],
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
						path: "http://api.example.com/v1/messages",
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
			allowedHosts: () => ["allowed.example", "pinned.example:443", "other.example:8443"],
			connect: (_port, _host) => {
				// Route the allowed logical host to our local loopback echo server.
				return netConnect(echoAddress.port, "127.0.0.1")
			},
		})
		try {
			const denied = await proxyConnect(proxy.port, "blocked.example:443")
			expect(denied.status).toBe(403)
			for (const text of [denied.phrase, denied.data]) {
				expect(text).toContain("The workspace cannot reach blocked.example: add it to")
				expect(text).toContain("allowed_hosts")
				expect(text).toContain("--allowed-hosts")
			}
			expect((await proxyConnect(proxy.port, "allowed.example:8443")).status).toBe(403)
			expect((await proxyConnect(proxy.port, "other.example:443")).status).toBe(403)

			const ok = await proxyConnect(proxy.port, "allowed.example:443", "ping-tunnel")
			expect(ok.status).toBe(200)
			expect(ok.data).toBe("ping-tunnel")
			for (const authority of ["pinned.example:443", "other.example:8443"]) {
				const tunnel = await proxyConnect(proxy.port, authority, "ping")
				expect(tunnel.status, authority).toBe(200)
			}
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
							stderr: isInspect
								? Stream.make(new TextEncoder().encode(`error: no such container: ${args.at(-1)}`))
								: Stream.empty,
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
						network: { type: "shared", name: "checkfu-isolated" },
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
				expect(runCall).toContain(
					"GIT_CONFIG_KEY_0=url.http://checkfu-relay.internal/github.com/.insteadOf",
				)
				expect(runCall).toContain("GIT_CONFIG_VALUE_0=https://github.com/")
			}),
	)

	it("relays a request for the session its Proxy-Authorization names", async () => {
		let seen = ""
		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => null,
			proxyToken: "secret-proxy-token",
			fetch: async (input, init) => {
				seen = new Request(input, init).url
				return new Response("ok", { status: 200 })
			},
		})
		try {
			expect(proxy.sessionContainerUrl("ses_123")).toBe(
				`http://ses_123:secret-proxy-token@host.docker.internal:${proxy.port}`,
			)
			const unauth = await proxyHttp(proxy.port, `${WORKSPACE_RELAY_ORIGIN}/github.com/acme`, {
				method: "POST",
				body: "{}",
			})
			expect(unauth.status).toBe(407)
			const authed = await proxyHttp(proxy.port, `${WORKSPACE_RELAY_ORIGIN}/github.com/acme`, {
				method: "POST",
				headers: {
					"proxy-authorization": `Basic ${Buffer.from("ses_123:secret-proxy-token").toString("base64")}`,
				},
				body: "{}",
			})
			expect(authed.status).toBe(200)
			expect(seen).toBe(
				"https://api.checkfu.example/v1/environments/env_self_1/sessions/ses_123/egress",
			)
		} finally {
			await proxy.close()
		}
	})

	it("blocks DNS-rebinding hosts resolving to loopback, link-local, or private IPs under unrestricted egress", async () => {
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

		const fetchCalls: Array<string> = []
		const dialedHosts: Array<string> = []
		const dnsQueries: Array<string> = []
		const records = new Map<
			string,
			ReadonlyArray<{ readonly address: string; readonly family: number }>
		>([
			["rebind-loopback.example.com", [{ address: "127.0.0.1", family: 4 }]],
			["rebind-metadata.example.com", [{ address: "169.254.169.254", family: 4 }]],
			[
				"rebind-mixed.example.com",
				[
					{ address: "93.184.216.34", family: 4 },
					{ address: "10.0.0.42", family: 4 },
				],
			],
			["rebind-v4mapped.example.com", [{ address: "::ffff:127.0.0.1", family: 6 }]],
			["public.example.com", [{ address: "93.184.216.34", family: 4 }]],
		])

		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => null,
			resolveDns: async (hostname) => {
				dnsQueries.push(hostname)
				return records.get(hostname) ?? []
			},
			fetch: async (input, init) => {
				fetchCalls.push(new Request(input, init).url)
				return new Response("public-ok", { status: 200 })
			},
			connect: (_port, host) => {
				dialedHosts.push(host)
				return netConnect(echoAddress.port, "127.0.0.1")
			},
		})
		try {
			for (const host of [
				"rebind-loopback.example.com",
				"rebind-metadata.example.com",
				"rebind-mixed.example.com",
				"rebind-v4mapped.example.com",
			]) {
				const httpRes = await proxyHttp(proxy.port, `http://${host}/latest/meta-data/`)
				expect(httpRes.status, `HTTP ${host}`).toBe(403)
				const connectRes = await proxyConnect(proxy.port, `${host}:443`)
				expect(connectRes.status, `CONNECT ${host}`).toBe(403)
				expect(connectRes.data).toBe(httpRes.body)
			}
			expect(fetchCalls).toEqual([])
			expect(dialedHosts).toEqual([])

			// Public resolution succeeds on both HTTP and CONNECT, and CONNECT dials the validated IP directly.
			const publicHttp = await proxyHttp(proxy.port, "http://public.example.com/ok")
			expect(publicHttp.status).toBe(200)
			expect(fetchCalls).toEqual(["http://public.example.com/ok"])

			const publicConnect = await proxyConnect(proxy.port, "public.example.com:443", "pinned-ip")
			expect(publicConnect.status).toBe(200)
			expect(publicConnect.data).toBe("pinned-ip")
			expect(dialedHosts).toEqual(["93.184.216.34"])
			expect(dnsQueries.filter((h) => h === "public.example.com")).toHaveLength(2)
		} finally {
			await proxy.close()
			await new Promise<void>((resolve) => {
				echoServer.close(() => resolve())
			})
		}
	})

	it("binds per-session proxy tokens to their session, prevents cross-session impersonation, and supports revocation", async () => {
		const seen: Array<string> = []
		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => ["github.com"],
			requireSessionTokens: true,
			fetch: async (input, init) => {
				seen.push(new Request(input, init).url.split("/").at(-2) ?? "")
				return new Response("ok", { status: 200 })
			},
		})
		try {
			const tokenA = proxy.registerSessionToken("ses_A")
			const tokenB = proxy.registerSessionToken("ses_B")
			expect(tokenA).not.toBe(tokenB)

			// Unauthenticated request is rejected with 407.
			const unauth = await proxyHttp(proxy.port, `${WORKSPACE_RELAY_ORIGIN}/github.com/acme`, {
				method: "POST",
				body: "{}",
			})
			expect(unauth.status).toBe(407)

			// Session A naming another session in a header is still relayed as ses_A.
			const forgedHeader = await proxyHttp(
				proxy.port,
				`${WORKSPACE_RELAY_ORIGIN}/github.com/acme`,
				{
					method: "POST",
					headers: {
						"proxy-authorization": `Basic ${Buffer.from(`ses_A:${tokenA}`).toString("base64")}`,
						"x-checkfu-conversation": "ses_victim",
					},
					body: "{}",
				},
			)
			expect(forgedHeader.status).toBe(200)
			expect(seen).toEqual(["ses_A"])

			// Session A presenting Basic username ses_victim with session A's token is rejected!
			const forgedUserHttp = await proxyHttp(
				proxy.port,
				`${WORKSPACE_RELAY_ORIGIN}/github.com/acme`,
				{
					method: "POST",
					headers: {
						"proxy-authorization": `Basic ${Buffer.from(`ses_victim:${tokenA}`).toString("base64")}`,
					},
					body: "{}",
				},
			)
			expect(forgedUserHttp.status).toBe(403)
			expect(seen).toEqual(["ses_A"])

			const forgedUserConnect = await proxyConnect(proxy.port, "api.github.com:443", undefined, {
				"proxy-authorization": `Basic ${Buffer.from(`ses_victim:${tokenA}`).toString("base64")}`,
			})
			expect(forgedUserConnect.status).toBe(403)

			// Revoking session A's token rejects A while keeping session B active.
			proxy.revokeSessionToken(tokenA)
			const revokedA = await proxyHttp(proxy.port, `${WORKSPACE_RELAY_ORIGIN}/github.com/acme`, {
				method: "POST",
				headers: {
					"proxy-authorization": `Basic ${Buffer.from(`ses_A:${tokenA}`).toString("base64")}`,
				},
				body: "{}",
			})
			expect(revokedA.status).toBe(407)

			const validB = await proxyHttp(proxy.port, `${WORKSPACE_RELAY_ORIGIN}/github.com/acme`, {
				method: "POST",
				headers: {
					"proxy-authorization": `Basic ${Buffer.from(`ses_B:${tokenB}`).toString("base64")}`,
					"x-checkfu-conversation": "ses_A",
				},
				body: "{}",
			})
			expect(validB.status).toBe(200)
			expect(seen).toEqual(["ses_A", "ses_B"])
		} finally {
			await proxy.close()
		}
	})

	it.each([
		{ what: "an empty list", allowed: [], github: 403, api: 403 },
		{ what: "github.com listed", allowed: ["github.com"], github: 200, api: 403 },
		{ what: "api.github.com listed", allowed: ["api.github.com"], github: 403, api: 200 },
		{ what: "no list", allowed: null, github: 200, api: 200 },
	])(
		"holds relayed requests to the allowed hosts with $what, and always reaches storage",
		async ({ allowed, github, api }) => {
			const proxy = await startRunnerEgressProxy({
				baseUrl: "https://api.checkfu.example",
				environmentId: "env_self_1",
				runnerKey: Redacted.make("ckr_secret"),
				allowedHosts: () => allowed,
				requireSessionTokens: true,
				fetch: async () => new Response("ok"),
			})
			try {
				const token = proxy.registerSessionToken("sesn_A")
				const headers = {
					"proxy-authorization": `Basic ${Buffer.from(`sesn_A:${token}`).toString("base64")}`,
				}
				for (const [url, status] of [
					[`${WORKSPACE_RELAY_ORIGIN}/github.com/acme/api/info/refs`, github],
					[`${WORKSPACE_RELAY_ORIGIN}/api.github.com/user`, api],
					["http://checkfu-storage.internal/repo/tree", 200],
				] as const) {
					expect((await proxyHttp(proxy.port, url, { headers })).status, url).toBe(status)
				}
			} finally {
				await proxy.close()
			}
		},
	)

	it("relays a session's request for a host through that session's Checkfu workspace, with no credential of its own", async () => {
		const seen: Array<{
			readonly url: string
			readonly method: string
			readonly headers: Readonly<Record<string, string>>
			readonly body: string
		}> = []
		let direct = 0
		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example/",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => ["github.com:443"],
			requireSessionTokens: true,
			fetch: async (input, init) => {
				const request = new Request(input, init)
				if (!request.url.startsWith("https://api.checkfu.example/")) {
					direct += 1
				}
				seen.push({
					url: request.url,
					method: request.method,
					headers: Object.fromEntries(request.headers),
					body: await request.text(),
				})
				return new Response("0008NAK\n", {
					status: 200,
					headers: { "content-type": "application/x-git-upload-pack-result" },
				})
			},
		})
		try {
			const token = proxy.registerSessionToken("sesn_A")
			const auth = {
				"proxy-authorization": `Basic ${Buffer.from(`sesn_A:${token}`).toString("base64")}`,
			}
			const refs = `${WORKSPACE_RELAY_ORIGIN}/github.com/acme/private.git/info/refs?service=git-upload-pack`
			expect((await proxyHttp(proxy.port, refs)).status).toBe(407)
			const pack = "0032want 0123456789012345678901234567890123456789\n00000009done\n"
			const fetched = await proxyHttp(
				proxy.port,
				`${WORKSPACE_RELAY_ORIGIN}/github.com/acme/private.git/git-upload-pack`,
				{
					method: "POST",
					headers: {
						...auth,
						"content-type": "application/x-git-upload-pack-request",
						authorization: "Bearer machine-own",
						"x-checkfu-runner-key": "forged",
					},
					body: pack,
				},
			)
			expect(fetched).toMatchObject({
				status: 200,
				body: "0008NAK\n",
				headers: { "content-type": "application/x-git-upload-pack-result" },
			})
			expect(seen).toEqual([
				{
					url: "https://api.checkfu.example/v1/environments/env_self_1/sessions/sesn_A/egress",
					method: "POST",
					headers: expect.objectContaining({
						authorization: "Bearer ckr_secret",
						"content-type": "application/x-git-upload-pack-request",
						"x-checkfu-relay-method": "POST",
						"x-checkfu-relay-url": "https://github.com/acme/private.git/git-upload-pack",
					}),
					body: pack,
				},
			])
			expect(seen[0]?.headers["x-checkfu-runner-key"]).toBeUndefined()
			for (const bad of [
				"/",
				"/user@github.com/acme",
				"/github.com/../evil",
				"/github.com/%2e%2e/evil",
				"/github.com//acme",
				"/github.com/./acme",
				"/github.com/%2e%2e%2fevil",
				"/github.com/%5c..%5cevil",
				"/github.com/acme%00.json",
			]) {
				expect(
					(await proxyHttp(proxy.port, `${WORKSPACE_RELAY_ORIGIN}${bad}`, { headers: auth }))
						.status,
					bad,
				).toBe(400)
			}
			expect((await proxyHttp(proxy.port, refs, { method: "OPTIONS", headers: auth })).status).toBe(
				405,
			)
			for (const host of ["api.github.com", "github.com:8443", "github.com.example"]) {
				const refused = await proxyHttp(proxy.port, `${WORKSPACE_RELAY_ORIGIN}/${host}/acme`, {
					headers: auth,
				})
				expect(refused.status, host).toBe(403)
				expect(refused.body).toContain(`The workspace cannot reach ${host}`)
			}
			expect(seen).toHaveLength(1)

			const storage = "http://checkfu-storage.internal"
			expect((await proxyHttp(proxy.port, `${storage}/repo/tree?ref=main`)).status).toBe(407)
			const blob = "blob bytes"
			const stored = await proxyHttp(proxy.port, `${storage}/repo/blobs/abc?ref=main`, {
				method: "PUT",
				headers: { ...auth, "content-type": "application/octet-stream" },
				body: blob,
			})
			expect(stored.status).toBe(200)
			expect(seen[1]).toEqual({
				url: "https://api.checkfu.example/v1/environments/env_self_1/sessions/sesn_A/egress",
				method: "POST",
				headers: expect.objectContaining({
					authorization: "Bearer ckr_secret",
					"x-checkfu-relay-method": "PUT",
					"x-checkfu-relay-url": `${storage}/repo/blobs/abc?ref=main`,
				}),
				body: blob,
			})
			for (const bad of ["/repo/../escape", "/repo/%2e%2e/escape", "//repo"]) {
				expect(
					(await proxyHttp(proxy.port, `${storage}${bad}`, { headers: auth })).status,
					bad,
				).toBe(400)
			}
			expect(seen).toHaveLength(2)
			expect(direct).toBe(0)
		} finally {
			await proxy.close()
		}
	})

	it("holds each session to its own environment's allowlist and the operator's, the stricter winning", async () => {
		const reached: Array<string> = []
		const allowlists = sessionAllowlists(["github.com", "registry.npmjs.org", "pypi.org"])
		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: allowlists.of,
			requireSessionTokens: true,
			fetch: async (input) => {
				reached.push(new URL(new Request(input).url).host)
				return new Response("ok", { status: 200 })
			},
		})
		try {
			const as = (session: string, token: string) => ({
				"proxy-authorization": `Basic ${Buffer.from(`${session}:${token}`).toString("base64")}`,
			})
			const limitedA = as("ses_A", proxy.registerSessionToken("ses_A"))
			const openB = as("ses_B", proxy.registerSessionToken("ses_B"))
			allowlists.set("ses_A", ["github.com", "example.com"])
			allowlists.set("ses_B", null)
			const get = async (headers: Record<string, string>, host: string) =>
				(await proxyHttp(proxy.port, `http://${host}/`, { headers })).status

			expect(await get(limitedA, "github.com")).toBe(200)
			expect(await get(limitedA, "registry.npmjs.org")).toBe(403)
			expect(await get(limitedA, "example.com")).toBe(403)
			expect(await get(openB, "registry.npmjs.org")).toBe(200)
			expect(await get(openB, "example.com")).toBe(403)
			const blocked = await proxyHttp(proxy.port, "http://pypi.org/", { headers: limitedA })
			expect(blocked.body).toContain("pypi.org")

			allowlists.set("ses_A", ["pypi.org"])
			expect(await get(limitedA, "pypi.org")).toBe(200)
			expect(await get(limitedA, "github.com")).toBe(403)
			const connect = await proxyConnect(proxy.port, "github.com:443", undefined, limitedA)
			expect(connect.status).toBe(403)
			expect(reached).toEqual(["github.com", "registry.npmjs.org", "pypi.org"])
		} finally {
			await proxy.close()
		}
	})

	it("returns 413 for oversized request bodies without reading past the cap and preserves multiple Set-Cookie headers", async () => {
		let upstreamCalls = 0
		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => ["api.github.com"],
			maxRequestBodyBytes: 1024,
			fetch: async () => {
				upstreamCalls += 1
				const headers = new Headers({ "content-type": "text/plain" })
				headers.append("set-cookie", "a=1; Path=/; HttpOnly")
				headers.append("set-cookie", "b=2; Path=/; Secure")
				return new Response("ok", { status: 200, headers })
			},
		})
		try {
			// Oversized declared Content-Length returns 413 immediately without calling upstream.
			const tooBigDeclared = await proxyHttp(proxy.port, "http://api.github.com/upload", {
				method: "POST",
				body: "x".repeat(4096),
			})
			expect(tooBigDeclared.status).toBe(413)
			expect(upstreamCalls).toBe(0)

			// Oversized chunked stream (no Content-Length) returns 413 before full stream is sent.
			const chunkedStatus = await new Promise<number>((resolve, reject) => {
				const req = httpRequest(
					{
						host: "127.0.0.1",
						port: proxy.port,
						method: "POST",
						path: "http://api.github.com/upload",
						headers: { "transfer-encoding": "chunked" },
					},
					(res) => {
						res.resume()
						res.on("end", () => resolve(res.statusCode ?? 0))
					},
				)
				req.on("error", () => {
					// Server may close socket once 413 response has been written.
				})
				req.write(Buffer.alloc(600, 65))
				req.write(Buffer.alloc(600, 66))
				// Never call req.end() until response arrives: proves server returned 413 without waiting for EOF!
				setTimeout(() => reject(new Error("Timed out waiting for early 413")), 3000)
			})
			expect(chunkedStatus).toBe(413)
			expect(upstreamCalls).toBe(0)

			// Normal-sized request succeeds and preserves ALL Set-Cookie response headers.
			const ok = await proxyHttp(proxy.port, "http://api.github.com/cookies", {
				method: "POST",
				body: "small",
			})
			expect(ok.status).toBe(200)
			expect(ok.headers["set-cookie"]).toEqual(["a=1; Path=/; HttpOnly", "b=2; Path=/; Secure"])
		} finally {
			await proxy.close()
		}
	})

	it("takes a relayed upload no faster than Checkfu reads it, and passes all of it on", async () => {
		const chunk = Buffer.alloc(64 * 1024, 65)
		const size = 1024 * chunk.byteLength
		const held = Promise.withResolvers<void>()
		let sent = 0
		let received = 0
		const proxy = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => ["github.com"],
			proxyToken: "secret-proxy-token",
			fetch: async (input, init) => {
				const { body } = new Request(input, init)
				await held.promise
				for await (const part of body ?? []) {
					received += part.byteLength
				}
				return new Response("ok")
			},
		})
		try {
			const upload = httpRequest({
				host: "127.0.0.1",
				port: proxy.port,
				method: "POST",
				path: `${WORKSPACE_RELAY_ORIGIN}/github.com/acme/app.git/git-receive-pack`,
				headers: {
					"proxy-authorization": `Basic ${Buffer.from("ses_123:secret-proxy-token").toString("base64")}`,
				},
			})
			const answered = new Promise<number>((resolve, reject) => {
				upload.on("error", reject)
				upload.on("response", (response) => resolve(response.resume().statusCode ?? 0))
			})
			Readable.from(
				(function* () {
					for (; sent < size; sent += chunk.byteLength) {
						yield chunk
					}
				})(),
			).pipe(upload)
			await Effect.runPromise(Effect.sleep("1 second"))
			expect(sent).toBeGreaterThan(0)
			// Checkfu has read nothing, so what was sent is held by the proxy and the sockets.
			expect(sent).toBeLessThan(size / 4)
			held.resolve()
			expect(await answered).toBe(200)
			expect(received).toBe(size)
		} finally {
			held.resolve()
			await proxy.close()
		}
	})

	it.each([
		["with a Content-Length", { "content-length": "10" }],
		["without a Content-Length", {}],
	])(
		"breaks off a download %s when the upstream does, and answers 502 when it never began",
		async (_, sized) => {
			let begins = true
			const upstream = createHttpServer((request, response) => {
				if (!begins) {
					request.socket.destroy()
					return
				}
				response.writeHead(200, { "content-type": "application/gzip", ...sized })
				response.write("half-", () => setTimeout(() => request.socket.destroy(), 50))
			})
			await new Promise<void>((resolve) => {
				upstream.listen(0, "127.0.0.1", resolve)
			})
			const address = upstream.address()
			const port = address !== null && typeof address === "object" ? address.port : 0
			const proxy = await startRunnerEgressProxy({
				baseUrl: `http://127.0.0.1:${port}`,
				environmentId: "env_self_1",
				runnerKey: Redacted.make("ckr_secret_runner_key"),
				allowedHosts: () => [],
			})
			const download = () =>
				new Promise<{ readonly status: number; readonly body: string; readonly whole: boolean }>(
					(resolve, reject) => {
						const request = httpRequest(
							{
								host: "127.0.0.1",
								port: proxy.port,
								path: `${WORKSPACE_STORAGE_ORIGIN}/dep-cache/session`,
								headers: {
									"proxy-authorization": `Basic ${Buffer.from("sess_1:").toString("base64")}`,
								},
							},
							(response) => {
								let body = ""
								response.on("data", (chunk: Buffer) => {
									body += chunk.toString("utf8")
								})
								response.on("error", () => undefined)
								response.on("close", () =>
									resolve({ status: response.statusCode ?? 0, body, whole: response.complete }),
								)
							},
						)
						request.on("error", reject)
						request.end()
					},
				)
			try {
				expect(await download()).toEqual({ status: 200, body: "half-", whole: false })
				begins = false
				const refused = await download()
				expect(refused).toMatchObject({ status: 502, whole: true })
				expect(refused.body).not.toBe("")
			} finally {
				await proxy.close()
				upstream.close()
			}
		},
	)

	it("closes CONNECT upstream sockets when the client disconnects and enforces connect/idle timeouts", async () => {
		const upstreamSockets: Array<Socket> = []
		const silentServer = createNetServer({ allowHalfOpen: true }, (socket) => {
			upstreamSockets.push(socket)
			socket.resume()
		})
		await new Promise<void>((resolve) => {
			silentServer.listen(0, "127.0.0.1", resolve)
		})
		const silentAddress = silentServer.address()
		if (silentAddress === null || typeof silentAddress === "string") {
			throw new Error("Expected TCP address")
		}

		const proxyUpstreamSockets: Array<Socket> = []
		let upstreamClosed!: () => void
		let upstreamClosedPromise = new Promise<void>((resolve) => {
			upstreamClosed = resolve
		})

		// 1. Abrupt client disconnect immediately destroys upstream even when idleTimeoutMs is large.
		const proxyLongIdle = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => ["silent.example:443"],
			connectTimeoutMs: 5000,
			idleTimeoutMs: 60_000,
			connect: () => {
				const sock = netConnect(silentAddress.port, "127.0.0.1")
				proxyUpstreamSockets.push(sock)
				sock.once("close", () => upstreamClosed())
				return sock
			},
		})
		try {
			await new Promise<void>((resolve, reject) => {
				const req = httpRequest({
					host: "127.0.0.1",
					port: proxyLongIdle.port,
					method: "CONNECT",
					path: "silent.example:443",
				})
				req.on("connect", (res, socket: Socket) => {
					expect(res.statusCode).toBe(200)
					socket.resetAndDestroy()
					resolve()
				})
				req.on("error", reject)
				req.end()
			})

			await Promise.race([
				upstreamClosedPromise,
				new Promise<never>((_, reject) => {
					setTimeout(
						() => reject(new Error("CONNECT leaked upstream socket after client close")),
						1000,
					)
				}),
			])
			expect(proxyUpstreamSockets.at(-1)?.destroyed).toBe(true)
		} finally {
			await proxyLongIdle.close()
		}

		// 2. Idle tunnel with silent server is torn down by idleTimeoutMs instead of leaking indefinitely.
		upstreamClosedPromise = new Promise<void>((resolve) => {
			upstreamClosed = resolve
		})
		const proxyShortTimeout = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => ["silent.example:443"],
			connectTimeoutMs: 150,
			idleTimeoutMs: 150,
			connect: () => {
				const sock = netConnect(silentAddress.port, "127.0.0.1")
				proxyUpstreamSockets.push(sock)
				sock.once("close", () => upstreamClosed())
				return sock
			},
		})
		try {
			let idleClientClosed!: () => void
			const idleClientClosedPromise = new Promise<void>((resolve) => {
				idleClientClosed = resolve
			})
			await new Promise<void>((resolve, reject) => {
				const req = httpRequest({
					host: "127.0.0.1",
					port: proxyShortTimeout.port,
					method: "CONNECT",
					path: "silent.example:443",
				})
				req.on("connect", (res, socket: Socket) => {
					expect(res.statusCode).toBe(200)
					socket.once("close", () => idleClientClosed())
					resolve()
				})
				req.on("error", reject)
				req.end()
			})
			await Promise.race([
				Promise.all([upstreamClosedPromise, idleClientClosedPromise]),
				new Promise<never>((_, reject) => {
					setTimeout(() => reject(new Error("CONNECT idle tunnel was not timed out")), 1500)
				}),
			])
			expect(proxyUpstreamSockets.at(-1)?.destroyed).toBe(true)
		} finally {
			for (const sock of upstreamSockets) {
				sock.destroy()
			}
			await proxyShortTimeout.close()
			await new Promise<void>((resolve) => {
				silentServer.close(() => resolve())
			})
		}

		// 3. Connect timeout destroys hanging upstream sockets and returns 504.
		const hangingSockets: Array<Socket> = []
		const proxyConnectTimeout = await startRunnerEgressProxy({
			baseUrl: "https://api.checkfu.example",
			environmentId: "env_self_1",
			runnerKey: Redacted.make("ckr_secret"),
			allowedHosts: () => ["blackhole.example:443"],
			connectTimeoutMs: 100,
			connect: () => {
				const sock = new Socket()
				hangingSockets.push(sock)
				return sock
			},
		})
		try {
			const res = await proxyConnect(proxyConnectTimeout.port, "blackhole.example:443")
			expect(res.status).toBe(504)
			expect(hangingSockets.at(-1)?.destroyed).toBe(true)
		} finally {
			await proxyConnectTimeout.close()
		}
	})

	it.each([
		["with a Content-Length", { "content-length": "10" }],
		["without a Content-Length", {}],
	])(
		"pinnedHttpFetch fails the read of a body %s that its upstream breaks off",
		async (_, sized) => {
			const upstream = createHttpServer((request, response) => {
				response.writeHead(200, sized)
				response.write("half-", () => setTimeout(() => request.socket.destroy(), 50))
			})
			await new Promise<void>((resolve) => {
				upstream.listen(0, "127.0.0.1", resolve)
			})
			const address = upstream.address()
			const port = address !== null && typeof address === "object" ? address.port : 0
			try {
				const response = await pinnedHttpFetch(
					new URL(`http://nonexistent.invalid:${port}/file`),
					{ address: "127.0.0.1", family: 4 },
					{ method: "GET", headers: new Headers(), body: undefined, timeoutMs: 5000 },
				)
				expect(response.status).toBe(200)
				await expect(response.text()).rejects.toThrow()
			} finally {
				upstream.close()
			}
		},
	)

	it("pinnedHttpFetch connects directly to the validated IP while preserving Host and Set-Cookie headers", async () => {
		let seenHost: string | undefined
		let seenPath: string | undefined
		const targetServer = createHttpServer((req, res) => {
			seenHost = req.headers.host
			seenPath = req.url
			res.writeHead(200, {
				"content-type": "text/plain",
				"set-cookie": ["one=1; Path=/", "two=2; HttpOnly"],
			})
			res.end("pinned-ok")
		})
		await new Promise<void>((resolve) => {
			targetServer.listen(0, "127.0.0.1", resolve)
		})
		const addr = targetServer.address()
		if (addr === null || typeof addr === "string") {
			throw new Error("Expected TCP address")
		}
		try {
			const response = await pinnedHttpFetch(
				new URL(`http://nonexistent.invalid:${addr.port}/hello?x=1`),
				{ address: "127.0.0.1", family: 4 },
				{
					method: "GET",
					headers: new Headers(),
					body: undefined,
					timeoutMs: 5000,
				},
			)
			expect(response.status).toBe(200)
			expect(await response.text()).toBe("pinned-ok")
			expect(seenHost).toBe(`nonexistent.invalid:${addr.port}`)
			expect(seenPath).toBe("/hello?x=1")
			expect(response.headers.getSetCookie()).toEqual(["one=1; Path=/", "two=2; HttpOnly"])
		} finally {
			await new Promise<void>((resolve) => {
				targetServer.close(() => resolve())
			})
		}
	})
})
