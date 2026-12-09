import { isAllowedHost } from "@checkfu/authoring/environment-setup"
import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { createServer } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import { connect as netConnect } from "node:net"
import type { Socket } from "node:net"
import { buffer } from "node:stream/consumers"

export const NATIVE_RELAY_ORIGIN = "http://checkfu-native.internal"
export const NATIVE_RELAY_CONVERSATION_HEADER = "x-checkfu-native-conversation"
export const RUNNER_RELAY_PATH_PREFIX = "/v1/runner/relay"
export const RUNNER_KEY_HEADER = "x-checkfu-runner-key"
export const RUNNER_ENVIRONMENT_HEADER = "x-checkfu-environment-id"

const parseProxyAuth = (
	header: string | ReadonlyArray<string> | undefined,
): { readonly username: string; readonly password: string } | null => {
	const raw = typeof header === "string" ? header : header?.[0]
	if (raw === undefined || !raw.startsWith("Basic ")) {
		return null
	}
	const decoded = Buffer.from(raw.slice(6).trim(), "base64").toString("utf8")
	const colon = decoded.indexOf(":")
	if (colon < 0) {
		return null
	}
	try {
		return {
			username: decodeURIComponent(decoded.slice(0, colon)),
			password: decodeURIComponent(decoded.slice(colon + 1)),
		}
	} catch {
		return null
	}
}

const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"host",
])

export interface EgressCheck {
	readonly allowed: boolean
	readonly reason?: string
}

export const checkEgressDestination = (
	allowedHosts: ReadonlyArray<string> | null,
	host: string,
	hostname: string,
): EgressCheck => {
	if (!isAllowedHost(allowedHosts, host)) {
		return {
			allowed: false,
			reason: `The session's environment does not let the workspace reach ${host}: add it to its networking's allowed_hosts.`,
		}
	}
	if (allowedHosts === null && isLocalOrPrivateHost(hostname)) {
		return {
			allowed: false,
			reason: `The workspace cannot reach ${host}: it is a local or private address. Add it to the environment's networking allowed_hosts to permit it.`,
		}
	}
	return { allowed: true }
}

const parseTargetUrl = (rawUrl: string | undefined, hostHeader: string | undefined): URL | null => {
	if (rawUrl === undefined || rawUrl === "") {
		return null
	}
	try {
		if (/^https?:\/\//iu.test(rawUrl)) {
			return new URL(rawUrl)
		}
		if (hostHeader !== undefined && hostHeader !== "") {
			return new URL(rawUrl, `http://${hostHeader}`)
		}
		return null
	} catch {
		return null
	}
}

const parseConnectAuthority = (
	authority: string | undefined,
): { readonly host: string; readonly hostname: string; readonly port: number } | null => {
	if (authority === undefined || authority === "") {
		return null
	}
	try {
		const parsed = new URL(`http://${authority}`)
		const port = parsed.port === "" ? 443 : Number.parseInt(parsed.port, 10)
		if (!Number.isInteger(port) || port < 1 || port > 65_535 || parsed.hostname === "") {
			return null
		}
		return {
			host: parsed.port === "" ? parsed.hostname : `${parsed.hostname}:${port}`,
			hostname: parsed.hostname,
			port,
		}
	} catch {
		return null
	}
}

const forwardHeaders = (incoming: IncomingMessage["headers"]): Headers => {
	const headers = new Headers()
	for (const [key, value] of Object.entries(incoming)) {
		if (value === undefined || HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
			continue
		}
		if (Array.isArray(value)) {
			for (const entry of value) {
				headers.append(key, entry)
			}
		} else {
			headers.set(key, value)
		}
	}
	return headers
}

const writeResponse = async (response: Response, target: ServerResponse): Promise<void> => {
	const headers: Record<string, string | Array<string>> = {}
	for (const [key, value] of response.headers.entries()) {
		if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
			continue
		}
		headers[key] = value
	}
	target.writeHead(response.status, headers)
	target.flushHeaders()
	if (response.body === null) {
		target.end()
		return
	}
	const reader = response.body.getReader()
	const onClose = () => {
		void reader.cancel().catch(() => undefined)
	}
	target.once("close", onClose)
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}
			if (target.destroyed || target.writableEnded) {
				await reader.cancel().catch(() => undefined)
				return
			}
			if (!target.write(value)) {
				await new Promise<void>((resolve) => {
					const cleanup = () => {
						target.off("drain", cleanup)
						target.off("close", cleanup)
						resolve()
					}
					target.once("drain", cleanup)
					target.once("close", cleanup)
				})
			}
		}
		if (!target.destroyed && !target.writableEnded) {
			target.end()
		}
	} finally {
		target.off("close", onClose)
		reader.releaseLock()
	}
}

export interface RunnerEgressProxyOptions {
	readonly baseUrl: string
	readonly environmentId: string
	readonly runnerKey: Redacted.Redacted<string>
	readonly allowedHosts: () => ReadonlyArray<string> | null
	readonly host?: string
	readonly port?: number
	readonly containerHost?: string
	readonly proxyToken?: string
	readonly fetch?: typeof fetch
	readonly connect?: (port: number, host: string) => Socket
}

export interface RunnerEgressProxy {
	readonly host: string
	readonly port: number
	readonly url: string
	readonly containerUrl: string
	readonly sessionContainerUrl: (sessionId: string) => string
	readonly close: () => Promise<void>
}

export const startRunnerEgressProxy = async (
	options: RunnerEgressProxyOptions,
): Promise<RunnerEgressProxy> => {
	const upstreamFetch = options.fetch ?? fetch
	const openSocket = options.connect ?? ((port: number, host: string) => netConnect(port, host))
	const bindHost = options.host ?? "127.0.0.1"
	const bindPort = options.port ?? 0
	const containerHost = options.containerHost ?? "host.docker.internal"
	const relayBase = options.baseUrl.replace(/\/+$/u, "")

	const handleHttp = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const auth = parseProxyAuth(request.headers["proxy-authorization"])
		if (options.proxyToken !== undefined && auth?.password !== options.proxyToken) {
			response
				.writeHead(407, {
					"content-type": "text/plain",
					"proxy-authenticate": 'Basic realm="checkfu-runner"',
				})
				.end("Proxy authentication required.")
			return
		}
		const target = parseTargetUrl(request.url, request.headers.host)
		if (target === null) {
			response.writeHead(400, { "content-type": "text/plain" }).end("Invalid proxy request URL.")
			return
		}
		const method = request.method ?? "GET"
		const hasBody = method !== "GET" && method !== "HEAD"
		const body = hasBody ? new Uint8Array(await buffer(request)) : undefined
		const headers = forwardHeaders(request.headers)

		if (target.origin === NATIVE_RELAY_ORIGIN) {
			const relayUrl = `${relayBase}${RUNNER_RELAY_PATH_PREFIX}${target.pathname}${target.search}`
			headers.set(RUNNER_KEY_HEADER, Redacted.value(options.runnerKey))
			headers.set(RUNNER_ENVIRONMENT_HEADER, options.environmentId)
			if (!headers.has(NATIVE_RELAY_CONVERSATION_HEADER) && auth !== null && auth.username !== "") {
				headers.set(NATIVE_RELAY_CONVERSATION_HEADER, auth.username)
			}
			const upstream = await upstreamFetch(relayUrl, {
				method,
				headers,
				...(body === undefined ? {} : { body }),
				redirect: "manual",
			})
			await writeResponse(upstream, response)
			return
		}

		const verdict = checkEgressDestination(options.allowedHosts(), target.host, target.hostname)
		if (!verdict.allowed) {
			response
				.writeHead(403, { "content-type": "text/plain" })
				.end(verdict.reason ?? "Host is not allowed.")
			return
		}

		headers.delete(RUNNER_KEY_HEADER)
		headers.delete(RUNNER_ENVIRONMENT_HEADER)
		const upstream = await upstreamFetch(target.href, {
			method,
			headers,
			...(body === undefined ? {} : { body }),
			redirect: "manual",
		})
		await writeResponse(upstream, response)
	}

	const server: Server = createServer((request, response) => {
		void handleHttp(request, response).catch((error: unknown) => {
			if (!response.headersSent) {
				response.writeHead(502, { "content-type": "text/plain" })
			}
			response.end(error instanceof Error ? error.message : "Proxy request failed.")
		})
	})

	server.on("connect", (request: IncomingMessage, clientSocket: Socket, head: Buffer) => {
		const auth = parseProxyAuth(request.headers["proxy-authorization"])
		if (options.proxyToken !== undefined && auth?.password !== options.proxyToken) {
			clientSocket.end(
				'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="checkfu-runner"\r\nConnection: close\r\n\r\n',
			)
			return
		}
		const target = parseConnectAuthority(request.url)
		if (target === null) {
			clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
			return
		}
		const verdict = checkEgressDestination(options.allowedHosts(), target.host, target.hostname)
		if (!verdict.allowed) {
			clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
			return
		}
		const upstream = openSocket(target.port, target.hostname)
		const teardown = () => {
			upstream.destroy()
			clientSocket.destroy()
		}
		upstream.once("connect", () => {
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
			if (head.byteLength > 0) {
				upstream.write(head)
			}
			upstream.pipe(clientSocket)
			clientSocket.pipe(upstream)
		})
		upstream.once("error", () => {
			if (!clientSocket.destroyed) {
				clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
			}
			teardown()
		})
		clientSocket.once("error", teardown)
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(bindPort, bindHost, () => {
			server.off("error", reject)
			resolve()
		})
	})

	const address = server.address()
	if (address === null || typeof address === "string") {
		server.close()
		throw new Error("Could not determine runner egress proxy listen port.")
	}

	const close = async (): Promise<void> => {
		server.closeAllConnections()
		await new Promise<void>((resolve) => {
			server.close(() => resolve())
		})
	}

	return {
		host: bindHost,
		port: address.port,
		url: `http://${bindHost}:${address.port}`,
		containerUrl: `http://${containerHost}:${address.port}`,
		sessionContainerUrl: (sessionId: string) =>
			options.proxyToken === undefined
				? `http://${encodeURIComponent(sessionId)}:checkfu@${containerHost}:${address.port}`
				: `http://${encodeURIComponent(sessionId)}:${encodeURIComponent(options.proxyToken)}@${containerHost}:${address.port}`,
		close,
	}
}

export class RunnerEgressProxyError extends Data.TaggedError("RunnerEgressProxyError")<{
	readonly message: string
}> {}

export const scopedRunnerEgressProxy = (options: RunnerEgressProxyOptions) =>
	Effect.acquireRelease(
		Effect.tryPromise({
			try: () => startRunnerEgressProxy(options),
			catch: (error) =>
				new RunnerEgressProxyError({
					message:
						error instanceof Error
							? error.message
							: `Could not start egress proxy: ${String(error)}`,
				}),
		}),
		(proxy) => Effect.promise(() => proxy.close()).pipe(Effect.ignore),
	)
