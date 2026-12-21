import { isAllowedHost } from "@checkfu/authoring/environment-setup"
import { isLocalOrPrivateHost, isPublicIpAddress } from "@checkfu/sdk/WebhookUrl"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import {
	RELAY_METHOD_HEADER,
	RELAY_URL_HEADER,
	RelayMethod,
	WORKSPACE_STORAGE_ORIGIN,
} from "@checkfu/sdk/Api"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { lookup as dnsLookup } from "node:dns/promises"
import { createServer, request as httpRequest } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP, connect as netConnect } from "node:net"
import type { Socket } from "node:net"

export const NATIVE_RELAY_ORIGIN = "http://checkfu-native.internal"
export const NATIVE_RELAY_CONVERSATION_HEADER = "x-checkfu-conversation"
export const RUNNER_RELAY_PATH_PREFIX = "/v1/runner/relay"
export const RUNNER_KEY_HEADER = "x-checkfu-runner-key"
export const RUNNER_ENVIRONMENT_HEADER = "x-checkfu-environment-id"
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024
/**
 * A session's machine reaches `https://<host>/<path>` through Checkfu, which adds the session's
 * credentials, by asking this proxy for `http://checkfu-relay.internal/<host>/<path>`.
 */
export const WORKSPACE_RELAY_ORIGIN = "http://checkfu-relay.internal"

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_IDLE_TIMEOUT_MS = 300_000
const ENCODED_TRAVERSAL_PATTERN = /%(?:2e|2f|5c|00)/iu

const stripBrackets = (host: string): string =>
	host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host

const hasControlChar = (value: string): boolean => {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i)
		if (code <= 0x1f || code === 0x7f) {
			return true
		}
	}
	return false
}

const tokenDigest = (token: string): Buffer => createHash("sha256").update(token, "utf8").digest()

const constantTimeEqualDigest = (left: Buffer, right: Buffer): boolean =>
	left.byteLength === right.byteLength && timingSafeEqual(left, right)

const parseProxyAuth = (
	header: string | ReadonlyArray<string> | undefined,
): { readonly username: string; readonly password: string } | null => {
	if (Array.isArray(header) && header.length !== 1) {
		return null
	}
	const raw = typeof header === "string" ? header : header?.[0]
	if (raw === undefined || raw.length < 6 || raw.slice(0, 6).toLowerCase() !== "basic ") {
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

export interface ResolvedEgressAddress {
	readonly address: string
	readonly family?: number
}

export type ResolveEgressAddresses = (
	hostname: string,
) => Promise<ReadonlyArray<string | ResolvedEgressAddress>>

export const checkEgressDestination = (
	allowedHosts: ReadonlyArray<string> | null,
	host: string,
	hostname: string,
): EgressCheck => {
	if (!isAllowedHost(allowedHosts, host)) {
		return {
			allowed: false,
			reason: `The workspace cannot reach ${host}: add it to the environment's networking allowed_hosts, and to this runner's --allowed-hosts if the runner was started with them.`,
		}
	}
	if (allowedHosts === null && isLocalOrPrivateHost(hostname)) {
		return {
			allowed: false,
			reason: `The workspace cannot reach ${host}: it is a local or private address. Add it to the environment's networking allowed_hosts, and to this runner's --allowed-hosts if it has them, to permit it.`,
		}
	}
	return { allowed: true }
}

const parseTargetUrl = (rawUrl: string | undefined, hostHeader: string | undefined): URL | null => {
	if (rawUrl === undefined || rawUrl === "") {
		return null
	}
	try {
		let parsed: URL
		if (/^https?:\/\//iu.test(rawUrl)) {
			parsed = new URL(rawUrl)
		} else if (hostHeader !== undefined && hostHeader !== "") {
			parsed = new URL(rawUrl, `http://${hostHeader}`)
		} else {
			return null
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null
		}
		return parsed
	} catch {
		return null
	}
}

const extractRawPath = (rawUrl: string | undefined): string => {
	if (rawUrl === undefined || rawUrl === "") {
		return ""
	}
	const withoutQuery = rawUrl.split(/[?#]/u, 1)[0] ?? ""
	if (/^https?:\/\//iu.test(withoutQuery)) {
		const schemeEnd = withoutQuery.indexOf("://")
		const pathStart = withoutQuery.indexOf("/", schemeEnd + 3)
		return pathStart < 0 ? "/" : withoutQuery.slice(pathStart)
	}
	return withoutQuery
}

const validateRelayUrl = (
	rawUrl: string | undefined,
	target: URL,
	relayBase: string,
): string | null => {
	const rawPath = extractRawPath(rawUrl)
	const pathname = target.pathname
	if (
		rawPath === "" ||
		!rawPath.startsWith("/") ||
		!pathname.startsWith("/") ||
		rawPath.includes("\\") ||
		pathname.includes("\\") ||
		rawPath.includes("//") ||
		pathname.includes("//") ||
		hasControlChar(rawPath) ||
		hasControlChar(pathname) ||
		ENCODED_TRAVERSAL_PATTERN.test(rawPath) ||
		ENCODED_TRAVERSAL_PATTERN.test(pathname)
	) {
		return null
	}
	for (const segment of rawPath.split("/")) {
		if (segment === "." || segment === "..") {
			return null
		}
	}
	for (const segment of pathname.split("/")) {
		let decoded: string
		try {
			decoded = decodeURIComponent(segment)
		} catch {
			return null
		}
		if (
			decoded === "." ||
			decoded === ".." ||
			decoded.includes("/") ||
			decoded.includes("\\") ||
			hasControlChar(decoded) ||
			ENCODED_TRAVERSAL_PATTERN.test(decoded)
		) {
			return null
		}
		if (decoded.includes("%")) {
			let twice: string
			try {
				twice = decodeURIComponent(decoded)
			} catch {
				return null
			}
			if (
				twice === "." ||
				twice === ".." ||
				twice.includes("/") ||
				twice.includes("\\") ||
				hasControlChar(twice)
			) {
				return null
			}
		}
	}
	const relayUrl = `${relayBase}${RUNNER_RELAY_PATH_PREFIX}${pathname}${target.search}`
	try {
		const baseUrl = new URL(relayBase)
		const expectedPrefix = `${baseUrl.pathname.replace(/\/+$/u, "")}${RUNNER_RELAY_PATH_PREFIX}`
		const parsedRelay = new URL(relayUrl)
		if (
			parsedRelay.origin !== baseUrl.origin ||
			(parsedRelay.pathname !== expectedPrefix &&
				!parsedRelay.pathname.startsWith(`${expectedPrefix}/`))
		) {
			return null
		}
		return relayUrl
	} catch {
		return null
	}
}

const isRelayMethod = Schema.is(RelayMethod)

// The machine's body goes on as it arrives, so a large push is not held in memory.
const requestStream = (incoming: IncomingMessage): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			incoming.on("data", (chunk: Buffer) => {
				controller.enqueue(new Uint8Array(chunk))
			})
			incoming.on("end", () => {
				controller.close()
			})
			incoming.on("error", (error) => {
				controller.error(error)
			})
		},
	})

/** The https URL a relay request names, or null when its path does not name one plainly. */
const isPlainPath = (rawPath: string): boolean =>
	rawPath.startsWith("/") &&
	!rawPath.includes("\\") &&
	!rawPath.includes("//") &&
	!hasControlChar(rawPath) &&
	!ENCODED_TRAVERSAL_PATTERN.test(rawPath) &&
	!rawPath.split("/").some((segment) => segment === "." || segment === "..")

/** Where a machine's call to its workspace storage goes, kept on the storage origin. */
const storageDestination = (rawUrl: string | undefined, target: URL): URL | null =>
	isPlainPath(extractRawPath(rawUrl))
		? new URL(`${target.pathname}${target.search}`, WORKSPACE_STORAGE_ORIGIN)
		: null

export const relayDestination = (rawUrl: string | undefined, target: URL): URL | null => {
	if (!isPlainPath(extractRawPath(rawUrl))) {
		return null
	}
	const slash = target.pathname.indexOf("/", 1)
	const host = slash < 0 ? target.pathname.slice(1) : target.pathname.slice(1, slash)
	const path = slash < 0 ? "/" : target.pathname.slice(slash)
	const address = `https://${host}`
	const origin = URL.canParse(address) ? new URL(address) : null
	if (
		host === "" ||
		origin === null ||
		origin.host !== host.toLowerCase() ||
		origin.username !== ""
	) {
		return null
	}
	return new URL(`${path}${target.search}`, origin)
}

const HTTPS_PORT = 443

/** An allowed host as a tunnel to port 443 is matched: an entry naming that port is the bare host. */
const tunnelHost = (entry: string): string =>
	entry.endsWith(`:${HTTPS_PORT}`) ? entry.slice(0, -`:${HTTPS_PORT}`.length) : entry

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
			host: port === HTTPS_PORT ? parsed.hostname : `${parsed.hostname}:${port}`,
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

type BoundedRequestBody =
	| { readonly ok: true; readonly body: Uint8Array<ArrayBuffer> }
	| { readonly ok: false; readonly reason: "too_large" }

const readBoundedRequestBody = (
	request: IncomingMessage,
	maxBytes: number,
): Promise<BoundedRequestBody> => {
	const rawLength = request.headers["content-length"]
	if (typeof rawLength === "string") {
		const declared = Number(rawLength.trim())
		if (Number.isFinite(declared) && declared > maxBytes) {
			request.pause()
			return Promise.resolve({ ok: false, reason: "too_large" })
		}
	}
	return new Promise<BoundedRequestBody>((resolve, reject) => {
		const chunks: Array<Buffer> = []
		let total = 0
		let settled = false
		const cleanup = () => {
			request.off("data", onData)
			request.off("end", onEnd)
			request.off("error", onError)
			request.off("aborted", onAborted)
		}
		const onData = (chunk: Buffer | string) => {
			if (settled) {
				return
			}
			const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
			total += buf.byteLength
			if (total > maxBytes) {
				settled = true
				cleanup()
				request.pause()
				chunks.length = 0
				resolve({ ok: false, reason: "too_large" })
				return
			}
			chunks.push(buf)
		}
		const onEnd = () => {
			if (settled) {
				return
			}
			settled = true
			cleanup()
			resolve({ ok: true, body: new Uint8Array(Buffer.concat(chunks, total)) })
		}
		const onError = (error: Error) => {
			if (settled) {
				return
			}
			settled = true
			cleanup()
			reject(error)
		}
		const onAborted = () => {
			if (settled) {
				return
			}
			settled = true
			cleanup()
			reject(new Error("Client request aborted."))
		}
		request.on("data", onData)
		request.on("end", onEnd)
		request.on("error", onError)
		request.on("aborted", onAborted)
	})
}

export const pinnedHttpFetch = (
	target: URL,
	pinned: ResolvedEgressAddress,
	init: {
		readonly method: string
		readonly headers: Headers
		readonly body: Uint8Array | undefined
		readonly timeoutMs: number
	},
): Promise<Response> =>
	new Promise<Response>((resolve, reject) => {
		const isHttps = target.protocol === "https:"
		const port = target.port !== "" ? Number.parseInt(target.port, 10) : isHttps ? 443 : 80
		const bareHostname = stripBrackets(target.hostname)
		const reqHeaders: Record<string, string | Array<string>> = {}
		for (const [key, value] of init.headers.entries()) {
			const existing = reqHeaders[key]
			if (existing === undefined) {
				reqHeaders[key] = value
			} else if (Array.isArray(existing)) {
				existing.push(value)
			} else {
				reqHeaders[key] = [existing, value]
			}
		}
		reqHeaders.host = target.host
		if (init.body !== undefined) {
			reqHeaders["content-length"] = String(init.body.byteLength)
		}

		const requestOptions = {
			host: pinned.address,
			...(pinned.family === undefined ? {} : { family: pinned.family }),
			port,
			method: init.method,
			path: `${target.pathname}${target.search}`,
			headers: reqHeaders,
			timeout: init.timeoutMs,
			...(isHttps && isIP(bareHostname) === 0 ? { servername: bareHostname } : {}),
		}

		let settled = false
		const onResponse = (upstream: IncomingMessage) => {
			if (settled) {
				upstream.resume()
				return
			}
			settled = true
			const responseHeaders = new Headers()
			for (const [key, value] of Object.entries(upstream.headers)) {
				if (value === undefined) {
					continue
				}
				if (Array.isArray(value)) {
					for (const entry of value) {
						responseHeaders.append(key, entry)
					}
				} else {
					responseHeaders.set(key, value)
				}
			}
			const rawStatus = upstream.statusCode ?? 502
			const status = rawStatus < 200 || rawStatus > 599 ? 502 : rawStatus
			const nullBodyStatus = status === 204 || status === 205 || status === 304
			if (nullBodyStatus || init.method === "HEAD") {
				upstream.resume()
				resolve(new Response(null, { status, headers: responseHeaders }))
				return
			}
			let streamClosed = false
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					const cleanup = () => {
						upstream.off("data", onData)
						upstream.off("end", onEnd)
						upstream.off("error", onError)
						upstream.off("close", onClose)
					}
					const onData = (chunk: Buffer | string) => {
						if (streamClosed) {
							return
						}
						const bytes =
							typeof chunk === "string"
								? Buffer.from(chunk)
								: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
						controller.enqueue(bytes)
						if (controller.desiredSize !== null && controller.desiredSize <= 0) {
							upstream.pause()
						}
					}
					const onEnd = () => {
						if (streamClosed) {
							return
						}
						streamClosed = true
						cleanup()
						controller.close()
					}
					const onError = (err: Error) => {
						if (streamClosed) {
							return
						}
						streamClosed = true
						cleanup()
						controller.error(err)
					}
					const onClose = () => {
						if (streamClosed) {
							return
						}
						streamClosed = true
						cleanup()
						if (upstream.complete) {
							controller.close()
						} else {
							controller.error(new Error("Upstream response closed unexpectedly."))
						}
					}
					upstream.on("data", onData)
					upstream.once("end", onEnd)
					upstream.once("error", onError)
					upstream.once("close", onClose)
				},
				pull() {
					if (!streamClosed) {
						upstream.resume()
					}
				},
				cancel() {
					streamClosed = true
					upstream.destroy()
				},
			})
			resolve(new Response(body, { status, headers: responseHeaders }))
		}

		const req = isHttps
			? httpsRequest(requestOptions, onResponse)
			: httpRequest(requestOptions, onResponse)

		req.once("timeout", () => {
			req.destroy(new Error("Upstream request timed out."))
		})
		req.on("error", (err) => {
			if (!settled) {
				settled = true
				reject(err)
			}
		})
		if (init.body !== undefined && init.body.byteLength > 0) {
			req.end(init.body)
		} else {
			req.end()
		}
	})

const writeResponse = async (response: Response, target: ServerResponse): Promise<void> => {
	const headers: Record<string, string | Array<string>> = {}
	const setCookies =
		typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : []
	for (const [rawKey, value] of response.headers.entries()) {
		const key = rawKey.toLowerCase()
		if (HOP_BY_HOP_HEADERS.has(key) || (key === "set-cookie" && setCookies.length > 0)) {
			continue
		}
		const existing = headers[key]
		if (existing === undefined) {
			headers[key] = value
		} else if (Array.isArray(existing)) {
			existing.push(value)
		} else {
			headers[key] = [existing, value]
		}
	}
	if (setCookies.length > 0) {
		headers["set-cookie"] = setCookies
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
	/** Hosts the machine of the session the request authenticated as may reach. */
	readonly allowedHosts: (sessionId: string | null) => ReadonlyArray<string> | null
	readonly host?: string
	readonly port?: number
	readonly containerHost?: string
	readonly proxyToken?: string
	readonly requireSessionTokens?: boolean
	readonly maxRequestBodyBytes?: number
	readonly connectTimeoutMs?: number
	readonly idleTimeoutMs?: number
	readonly resolveDns?: ResolveEgressAddresses
	readonly fetch?: typeof fetch
	readonly connect?: (port: number, host: string) => Socket
}

export interface RunnerEgressProxy {
	readonly host: string
	readonly port: number
	readonly url: string
	readonly containerUrl: string
	readonly registerSessionToken: (sessionId: string) => string
	readonly revokeSessionToken: (token: string) => void
	readonly revokeSession: (sessionId: string) => void
	readonly clearSessionTokens: () => void
	readonly sessionContainerUrl: (sessionId: string) => string
	readonly close: () => Promise<void>
}

interface SessionTokenEntry {
	readonly sessionId: string
	readonly token: string
	readonly digest: Buffer
}

type ProxyAuthVerdict =
	| { readonly ok: true; readonly sessionId: string | null }
	| { readonly ok: false; readonly status: 403 | 407; readonly reason: string }

type EgressResolutionVerdict =
	| { readonly allowed: true; readonly pinned: ResolvedEgressAddress | null }
	| { readonly allowed: false; readonly status: 403 | 502; readonly reason: string }

const defaultResolveDns: ResolveEgressAddresses = (hostname) => dnsLookup(hostname, { all: true })

export const startRunnerEgressProxy = async (
	options: RunnerEgressProxyOptions,
): Promise<RunnerEgressProxy> => {
	const upstreamFetch = options.fetch ?? fetch
	const openSocket = options.connect ?? ((port: number, host: string) => netConnect(port, host))
	const resolveDns = options.resolveDns ?? defaultResolveDns
	const maxRequestBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES
	const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
	const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
	const bindHost = options.host ?? "127.0.0.1"
	const bindPort = options.port ?? 0
	const containerHost = options.containerHost ?? "host.docker.internal"
	const relayBase = options.baseUrl.replace(/\/+$/u, "")

	const sessionTokens = new Map<string, SessionTokenEntry>()
	let sessionAuthEnabled = options.requireSessionTokens === true
	const staticTokenDigest =
		options.proxyToken === undefined ? null : tokenDigest(options.proxyToken)
	const activeTunnels = new Set<() => void>()

	const registerSessionToken = (sessionId: string): string => {
		sessionAuthEnabled = true
		const token = randomBytes(32).toString("hex")
		sessionTokens.set(sessionId, {
			sessionId,
			token,
			digest: tokenDigest(token),
		})
		return token
	}

	const revokeSessionToken = (token: string): void => {
		const targetDigest = tokenDigest(token)
		for (const [sessionId, entry] of sessionTokens.entries()) {
			if (constantTimeEqualDigest(targetDigest, entry.digest)) {
				sessionTokens.delete(sessionId)
			}
		}
	}

	const revokeSession = (sessionId: string): void => {
		sessionTokens.delete(sessionId)
	}

	const clearSessionTokens = (): void => {
		sessionTokens.clear()
	}

	const authenticate = (request: IncomingMessage): ProxyAuthVerdict => {
		const authRequired = sessionAuthEnabled || staticTokenDigest !== null
		const auth = parseProxyAuth(request.headers["proxy-authorization"])
		if (!authRequired) {
			return { ok: true, sessionId: auth !== null && auth.username !== "" ? auth.username : null }
		}
		if (auth === null || auth.password === "") {
			return { ok: false, status: 407, reason: "Proxy authentication required." }
		}
		const candidateDigest = tokenDigest(auth.password)
		let matchedSessionId: string | null = null
		for (const entry of sessionTokens.values()) {
			if (constantTimeEqualDigest(candidateDigest, entry.digest)) {
				matchedSessionId = entry.sessionId
			}
		}
		if (matchedSessionId !== null) {
			if (auth.username !== "" && auth.username !== matchedSessionId) {
				return {
					ok: false,
					status: 403,
					reason: "Proxy credentials do not match the requested session.",
				}
			}
			return { ok: true, sessionId: matchedSessionId }
		}
		if (staticTokenDigest !== null && constantTimeEqualDigest(candidateDigest, staticTokenDigest)) {
			return { ok: true, sessionId: auth.username !== "" ? auth.username : null }
		}
		return { ok: false, status: 407, reason: "Proxy authentication required." }
	}

	const resolveAndCheckEgress = async (
		allowedHosts: ReadonlyArray<string> | null,
		host: string,
		hostname: string,
	): Promise<EgressResolutionVerdict> => {
		const literal = checkEgressDestination(allowedHosts, host, hostname)
		if (!literal.allowed) {
			return {
				allowed: false,
				status: 403,
				reason: literal.reason ?? "Host is not allowed.",
			}
		}
		if (allowedHosts !== null) {
			return { allowed: true, pinned: null }
		}
		const bareHostname = stripBrackets(hostname).replace(/\.+$/u, "")
		const ipVersion = isIP(bareHostname)
		if (ipVersion !== 0) {
			if (!isPublicIpAddress(bareHostname)) {
				return {
					allowed: false,
					status: 403,
					reason: `The workspace cannot reach ${host}: it is a local or private address. Add it to the environment's networking allowed_hosts, and to this runner's --allowed-hosts if it has them, to permit it.`,
				}
			}
			return { allowed: true, pinned: { address: bareHostname, family: ipVersion } }
		}
		let rawAddresses: ReadonlyArray<string | ResolvedEgressAddress>
		try {
			rawAddresses = await resolveDns(bareHostname)
		} catch {
			return {
				allowed: false,
				status: 502,
				reason: `Could not resolve ${host}.`,
			}
		}
		const normalized: Array<ResolvedEgressAddress> = rawAddresses.map((entry) =>
			typeof entry === "string"
				? { address: stripBrackets(entry.trim()) }
				: {
						address: stripBrackets(entry.address.trim()),
						...(entry.family === undefined ? {} : { family: entry.family }),
					},
		)
		const first = normalized[0]
		if (first === undefined) {
			return {
				allowed: false,
				status: 502,
				reason: `Could not resolve ${host}.`,
			}
		}
		if (normalized.some((entry) => !isPublicIpAddress(entry.address))) {
			return {
				allowed: false,
				status: 403,
				reason: `The workspace cannot reach ${host}: it resolves to a local or private address. Add it to the environment's networking allowed_hosts, and to this runner's --allowed-hosts if it has them, to permit it.`,
			}
		}
		return { allowed: true, pinned: first }
	}

	const handleHttp = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const authResult = authenticate(request)
		if (!authResult.ok) {
			if (authResult.status === 407) {
				response
					.writeHead(407, {
						"content-type": "text/plain",
						"proxy-authenticate": 'Basic realm="checkfu-runner"',
					})
					.end(authResult.reason)
			} else {
				response.writeHead(403, { "content-type": "text/plain" }).end(authResult.reason)
			}
			return
		}
		const target = parseTargetUrl(request.url, request.headers.host)
		if (target === null) {
			response.writeHead(400, { "content-type": "text/plain" }).end("Invalid proxy request URL.")
			return
		}
		const method = request.method ?? "GET"
		const hasBody = method !== "GET" && method !== "HEAD"
		const headers = forwardHeaders(request.headers)

		if (target.origin === WORKSPACE_RELAY_ORIGIN || target.origin === WORKSPACE_STORAGE_ORIGIN) {
			const destination =
				target.origin === WORKSPACE_STORAGE_ORIGIN
					? storageDestination(request.url, target)
					: relayDestination(request.url, target)
			if (destination === null) {
				response.writeHead(400, { "content-type": "text/plain" }).end("Invalid relay path.")
				return
			}
			if (authResult.sessionId === null) {
				response
					.writeHead(403, { "content-type": "text/plain" })
					.end("Only a session's machine can relay a request.")
				return
			}
			if (!isRelayMethod(method)) {
				response
					.writeHead(405, { "content-type": "text/plain" })
					.end(`${method} requests are not relayed.`)
				return
			}
			headers.delete(RUNNER_KEY_HEADER)
			headers.delete(RUNNER_ENVIRONMENT_HEADER)
			headers.delete(NATIVE_RELAY_CONVERSATION_HEADER)
			headers.set("authorization", `Bearer ${Redacted.value(options.runnerKey)}`)
			headers.set(RELAY_METHOD_HEADER, method)
			headers.set(RELAY_URL_HEADER, destination.href)
			headers.set("content-type", request.headers["content-type"] ?? "application/octet-stream")
			const upstream = await upstreamFetch(
				`${relayBase}/v1/environments/${encodeURIComponent(options.environmentId)}/sessions/${encodeURIComponent(authResult.sessionId)}/egress`,
				{
					method: "POST",
					headers,
					...(hasBody ? { body: requestStream(request), duplex: "half" } : {}),
					redirect: "manual",
				},
			)
			await writeResponse(upstream, response)
			return
		}

		if (target.origin === NATIVE_RELAY_ORIGIN) {
			const relayUrl = validateRelayUrl(request.url, target, relayBase)
			if (relayUrl === null) {
				response.writeHead(400, { "content-type": "text/plain" }).end("Invalid relay path.")
				return
			}
			let body: Uint8Array<ArrayBuffer> | undefined
			if (hasBody) {
				const bodyResult = await readBoundedRequestBody(request, maxRequestBodyBytes)
				if (!bodyResult.ok) {
					response
						.writeHead(413, { "content-type": "text/plain", connection: "close" })
						.end("Request body exceeds the proxy limit.", () => {
							request.socket.destroy()
						})
					return
				}
				body = bodyResult.body
			}
			headers.set(RUNNER_KEY_HEADER, Redacted.value(options.runnerKey))
			headers.set(RUNNER_ENVIRONMENT_HEADER, options.environmentId)
			headers.delete(NATIVE_RELAY_CONVERSATION_HEADER)
			if (authResult.sessionId !== null) {
				headers.set(NATIVE_RELAY_CONVERSATION_HEADER, authResult.sessionId)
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

		const verdict = await resolveAndCheckEgress(
			options.allowedHosts(authResult.sessionId),
			target.host,
			target.hostname,
		)
		if (!verdict.allowed) {
			response.writeHead(verdict.status, { "content-type": "text/plain" }).end(verdict.reason)
			return
		}

		let body: Uint8Array<ArrayBuffer> | undefined
		if (hasBody) {
			const bodyResult = await readBoundedRequestBody(request, maxRequestBodyBytes)
			if (!bodyResult.ok) {
				response
					.writeHead(413, { "content-type": "text/plain", connection: "close" })
					.end("Request body exceeds the proxy limit.", () => {
						request.socket.destroy()
					})
				return
			}
			body = bodyResult.body
		}

		headers.delete(RUNNER_KEY_HEADER)
		headers.delete(RUNNER_ENVIRONMENT_HEADER)
		headers.delete(NATIVE_RELAY_CONVERSATION_HEADER)
		const upstream =
			options.fetch !== undefined || verdict.pinned === null
				? await upstreamFetch(target.href, {
						method,
						headers,
						...(body === undefined ? {} : { body }),
						redirect: "manual",
					})
				: await pinnedHttpFetch(target, verdict.pinned, {
						method,
						headers,
						body,
						timeoutMs: idleTimeoutMs,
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

	const handleConnect = async (
		request: IncomingMessage,
		clientSocket: Socket,
		head: Buffer,
	): Promise<void> => {
		const authResult = authenticate(request)
		if (!authResult.ok) {
			if (authResult.status === 407) {
				clientSocket.end(
					'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="checkfu-runner"\r\nConnection: close\r\n\r\n',
				)
			} else {
				clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
			}
			return
		}
		const target = parseConnectAuthority(request.url)
		if (target === null) {
			clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
			return
		}
		const allowedHosts = options.allowedHosts(authResult.sessionId)
		const verdict = await resolveAndCheckEgress(
			allowedHosts === null ? null : allowedHosts.map(tunnelHost),
			target.host,
			target.hostname,
		)
		if (!verdict.allowed) {
			if (!clientSocket.destroyed) {
				clientSocket.end(
					verdict.status === 403
						? "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"
						: "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n",
				)
			}
			return
		}
		if (clientSocket.destroyed) {
			return
		}
		const connectHost =
			verdict.pinned !== null ? verdict.pinned.address : stripBrackets(target.hostname)
		const upstream = openSocket(target.port, connectHost)
		let connected = false
		let tornDown = false
		const teardown = () => {
			if (tornDown) {
				return
			}
			tornDown = true
			activeTunnels.delete(teardown)
			upstream.setTimeout(0)
			clientSocket.setTimeout(0)
			if (!upstream.destroyed) {
				upstream.destroy()
			}
			if (!clientSocket.destroyed) {
				clientSocket.destroy()
			}
		}
		activeTunnels.add(teardown)

		const onConnectTimeout = () => {
			if (!connected && !clientSocket.destroyed) {
				clientSocket.end("HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n")
			}
			teardown()
		}
		upstream.setTimeout(connectTimeoutMs)
		upstream.once("timeout", onConnectTimeout)

		upstream.once("connect", () => {
			if (tornDown || clientSocket.destroyed) {
				teardown()
				return
			}
			connected = true
			upstream.off("timeout", onConnectTimeout)
			upstream.setTimeout(idleTimeoutMs)
			upstream.once("timeout", teardown)
			clientSocket.setTimeout(idleTimeoutMs)
			clientSocket.once("timeout", teardown)
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
			if (head.byteLength > 0) {
				upstream.write(head)
			}
			upstream.pipe(clientSocket)
			clientSocket.pipe(upstream)
		})
		upstream.once("error", () => {
			if (!connected && !clientSocket.destroyed) {
				clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
			}
			teardown()
		})
		clientSocket.once("error", teardown)
		clientSocket.once("close", teardown)
		upstream.once("close", teardown)
		clientSocket.once("end", () => {
			if (!connected) {
				teardown()
				return
			}
			if (!upstream.writableEnded && !upstream.destroyed) {
				upstream.end()
			}
		})
		upstream.once("end", () => {
			if (!connected) {
				teardown()
				return
			}
			if (!clientSocket.writableEnded && !clientSocket.destroyed) {
				clientSocket.end()
			}
		})
	}

	server.on("connect", (request: IncomingMessage, clientSocket: Socket, head: Buffer) => {
		void handleConnect(request, clientSocket, head).catch(() => {
			if (!clientSocket.destroyed) {
				clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
				clientSocket.destroy()
			}
		})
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
		clearSessionTokens()
		for (const teardown of activeTunnels) {
			teardown()
		}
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
		registerSessionToken,
		revokeSessionToken,
		revokeSession,
		clearSessionTokens,
		sessionContainerUrl: (sessionId: string) => {
			if (sessionAuthEnabled) {
				const existing = sessionTokens.get(sessionId)
				const token = existing !== undefined ? existing.token : registerSessionToken(sessionId)
				return `http://${encodeURIComponent(sessionId)}:${encodeURIComponent(token)}@${containerHost}:${address.port}`
			}
			return options.proxyToken === undefined
				? `http://${encodeURIComponent(sessionId)}:checkfu@${containerHost}:${address.port}`
				: `http://${encodeURIComponent(sessionId)}:${encodeURIComponent(options.proxyToken)}@${containerHost}:${address.port}`
		},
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
