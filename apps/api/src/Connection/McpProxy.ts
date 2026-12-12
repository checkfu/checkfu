import { readBoundedBodyResult } from "@checkfu/sdk/Security"
import { scrubValue, secretForms } from "./Scrub.ts"
import { scrubStream } from "./ScrubStream.ts"

export type McpToolPolicy = "always_allow" | "always_ask" | "never"

export interface McpProxyUpstream {
	readonly serverName: string
	readonly upstreamUrl: string
	readonly policyByTool?: Readonly<Record<string, McpToolPolicy>>
	readonly defaultPolicy: McpToolPolicy
}

export interface McpOAuthToken {
	readonly accessToken: string
	readonly expiresAtMs: number
	readonly refreshable?: boolean
	readonly headers?: ReadonlyArray<readonly [string, string]>
	readonly secrets?: ReadonlyArray<string>
}

export class McpProxyAuthError extends Error {
	readonly status: 401 | 403
	constructor(message: string, status: 401 | 403 = 401) {
		super(message)
		this.name = "McpProxyAuthError"
		this.status = status
	}
}

export interface McpProxyPorts {
	readonly getToken: (serverName: string) => Promise<McpOAuthToken | null>
	readonly refreshToken: (
		serverName: string,
		options?: { readonly rejectedAccessToken?: string },
	) => Promise<McpOAuthToken>
	readonly isToolApproved?: (
		serverName: string,
		toolName: string,
		callKey: string,
	) => Promise<boolean>
	readonly signCallerJwt?: (claims: {
		readonly tenantId: string
		readonly sessionId: string
		readonly serverName: string
		readonly iat: number
	}) => Promise<string>
	readonly fetchUpstream?: typeof globalThis.fetch
	readonly now?: () => number
	readonly expiryLeewayMs?: number
	readonly maxRequestBodyBytes?: number
}

const DEFAULT_MAX_REQUEST_BODY_BYTES = 1 * 1024 * 1024
const MAX_SSE_LINE_BUFFER_CHARS = 64 * 1024
const SSE_DECODE_SLICE_BYTES = 64 * 1024

const isHighSurrogate = (code: number): boolean => code >= 0xd8_00 && code <= 0xdb_ff

interface JsonRpcBody {
	readonly method?: string
	readonly id?: unknown
	readonly params?: { readonly name?: string }
}

const STRIPPED_REQUEST_HEADERS = [
	"authorization",
	"proxy-authorization",
	"host",
	"x-checkfu-caller",
	"x-checkfu-credential",
	"x-checkfu-mcp-session",
	"forwarded",
	"x-forwarded-host",
	"x-forwarded-for",
	"x-forwarded-proto",
	"x-real-ip",
] as const

const isJsonRpcRecord = (value: unknown): value is JsonRpcBody =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const parseJsonRpcMessages = (text: string): ReadonlyArray<JsonRpcBody> => {
	try {
		const parsed: unknown = JSON.parse(text)
		if (Array.isArray(parsed)) {
			return parsed.filter(isJsonRpcRecord)
		}
		return isJsonRpcRecord(parsed) ? [parsed] : []
	} catch {
		return []
	}
}

const mergeUpstreamUrl = (upstreamUrl: string, requestUrl: string): string => {
	const incoming = URL.parse(requestUrl)
	if (incoming === null || incoming.search.length === 0) {
		return upstreamUrl
	}
	const target = new URL(upstreamUrl)
	for (const [key, value] of incoming.searchParams) {
		target.searchParams.append(key, value)
	}
	return target.href
}

const scrubLineStream = (
	secrets: ReadonlyArray<string>,
): TransformStream<Uint8Array, Uint8Array> => {
	const decoder = new TextDecoder()
	const encoder = new TextEncoder()
	const scrub = scrubValue(secrets)
	const forms = [...new Set(secrets.flatMap(secretForms))]
	const keep = Math.max(0, ...forms.map((form) => form.length - 1))
	const maxBufferChars = Math.max(MAX_SSE_LINE_BUFFER_CHARS, keep + 1)
	const cleanText = (line: string): string => {
		const scrubbed = scrub(line)
		return typeof scrubbed === "string" ? scrubbed : ""
	}
	let buffer = ""
	const drain = (controller: TransformStreamDefaultController<Uint8Array>): void => {
		const lastNewline = buffer.lastIndexOf("\n")
		if (lastNewline !== -1) {
			const complete = buffer.slice(0, lastNewline + 1)
			buffer = buffer.slice(lastNewline + 1)
			controller.enqueue(encoder.encode(cleanText(complete)))
		}
		if (buffer.length > maxBufferChars) {
			buffer = cleanText(buffer)
			if (buffer.length > keep) {
				let cut = buffer.length - keep
				if (cut > 0 && cut < buffer.length && isHighSurrogate(buffer.charCodeAt(cut - 1))) {
					cut -= 1
				}
				if (cut > 0) {
					controller.enqueue(encoder.encode(buffer.slice(0, cut)))
					buffer = buffer.slice(cut)
				}
			}
		}
	}
	return new TransformStream({
		transform(chunk, controller) {
			for (let offset = 0; offset < chunk.byteLength; offset += SSE_DECODE_SLICE_BYTES) {
				const piece =
					offset === 0 && chunk.byteLength <= SSE_DECODE_SLICE_BYTES
						? chunk
						: chunk.subarray(offset, offset + SSE_DECODE_SLICE_BYTES)
				buffer += decoder.decode(piece, { stream: true })
				drain(controller)
			}
		},
		flush(controller) {
			buffer += decoder.decode()
			if (buffer.length > 0) {
				controller.enqueue(encoder.encode(cleanText(buffer)))
				buffer = ""
			}
		},
	})
}

const scrubUpstreamResponse = (response: Response, token: McpOAuthToken | null): Response => {
	if (token === null) {
		return response
	}
	const secrets = (
		token.secrets ?? (token.accessToken.length > 0 ? [token.accessToken] : [])
	).filter((secret) => secret.length > 0)
	if (secrets.length === 0) {
		return response
	}
	const encoding = response.headers.get("content-encoding")?.trim().toLowerCase() ?? ""
	if (encoding !== "" && encoding !== "identity") {
		void response.body?.cancel().catch(() => undefined)
		return new Response(
			JSON.stringify({
				jsonrpc: "2.0",
				id: null,
				error: {
					code: -32_000,
					message:
						"The upstream MCP server answered with a compressed body that cannot be scrubbed.",
				},
			}),
			{ status: 502, headers: { "content-type": "application/json" } },
		)
	}
	const scrub = scrubValue(secrets)
	const forms = secrets.flatMap(secretForms)
	const headerNameSecrets = forms.map((form) => form.toLowerCase())
	const cleanHeader = (value: string): string => {
		const scrubbed = scrub(value)
		return typeof scrubbed === "string" ? scrubbed : ""
	}
	const headers = new Headers()
	for (const [name, value] of response.headers) {
		const lower = name.toLowerCase()
		if (
			lower !== "content-length" &&
			lower !== "content-encoding" &&
			!headerNameSecrets.some((form) => lower.includes(form))
		) {
			headers.append(name, cleanHeader(value))
		}
	}
	if (response.body === null) {
		return new Response(null, { status: response.status, headers })
	}
	const isSse =
		(response.headers.get("content-type")?.toLowerCase().includes("text/event-stream") ?? false) &&
		!forms.some((form) => form.includes("\n") || form.includes("\r"))
	const scrubber = isSse ? scrubLineStream(secrets) : scrubStream(secrets)
	const body = scrubber === null ? response.body : response.body.pipeThrough(scrubber)
	return new Response(body, { status: response.status, headers })
}

/**
 * Harness-native MCP Proxy fronted by ConnectionDO (PR 3.1):
 * - Keeps OAuth/static credentials strictly outside containers.
 * - Coalesces concurrent OAuth expiry refreshes into a single-flight refresh per server.
 * - Enforces per-tool approval policies (`always_allow`, `always_ask`, `never`).
 * - Optionally attaches signed caller-identity JWT headers.
 */
export const makeMcpProxy = (
	config: {
		readonly tenantId: string
		readonly sessionId: string
		readonly upstreams: ReadonlyMap<string, McpProxyUpstream>
	},
	ports: McpProxyPorts,
) => {
	const now = ports.now ?? Date.now
	const leewayMs = ports.expiryLeewayMs ?? 30_000
	const fetchImpl = ports.fetchUpstream ?? globalThis.fetch
	const maxRequestBodyBytes = ports.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES
	const inFlightRefresh = new Map<string, Promise<McpOAuthToken>>()

	const refreshSingleFlight = (
		serverName: string,
		options?: { readonly rejectedAccessToken?: string },
	): Promise<McpOAuthToken> => {
		const existing = inFlightRefresh.get(serverName)
		if (existing !== undefined) {
			return existing
		}
		const pending = ports.refreshToken(serverName, options).finally(() => {
			inFlightRefresh.delete(serverName)
		})
		inFlightRefresh.set(serverName, pending)
		return pending
	}

	const resolveToken = async (
		serverName: string,
		forceRefresh = false,
		rejectedAccessToken?: string,
	): Promise<McpOAuthToken | null> => {
		if (forceRefresh) {
			return refreshSingleFlight(
				serverName,
				rejectedAccessToken === undefined ? undefined : { rejectedAccessToken },
			)
		}
		const current = await ports.getToken(serverName)
		if (current === null) {
			return null
		}
		if (current.refreshable !== false && current.expiresAtMs <= now() + leewayMs) {
			return refreshSingleFlight(serverName)
		}
		return current
	}

	const forward = async (serverName: string, request: Request): Promise<Response> => {
		const upstream = config.upstreams.get(serverName)
		if (upstream === undefined) {
			return new Response(JSON.stringify({ error: `Unknown MCP server: ${serverName}` }), {
				status: 404,
				headers: { "content-type": "application/json" },
			})
		}

		let bodyText = ""
		if (request.method !== "GET" && request.method !== "HEAD") {
			const read = await readBoundedBodyResult({
				body: request.body,
				contentLength: request.headers.get("content-length"),
				maximumBytes: maxRequestBodyBytes,
			})
			if (!read.ok) {
				if (read.reason === "too_large") {
					return new Response(
						JSON.stringify({
							jsonrpc: "2.0",
							id: null,
							error: {
								code: -32_000,
								message: "The MCP proxy request body exceeds the maximum allowed size.",
							},
						}),
						{ status: 413, headers: { "content-type": "application/json" } },
					)
				}
				if (read.reason !== "body_missing") {
					return new Response(
						JSON.stringify({
							jsonrpc: "2.0",
							id: null,
							error: {
								code: -32_700,
								message: "The MCP proxy request body could not be read.",
							},
						}),
						{ status: 400, headers: { "content-type": "application/json" } },
					)
				}
			} else {
				bodyText = read.body
			}
		}
		const messages = bodyText.length > 0 ? parseJsonRpcMessages(bodyText) : []
		const firstId = messages[0]?.id ?? null

		for (const rpc of messages) {
			if (rpc.method === "tools/call") {
				const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : ""
				const policy =
					(upstream.policyByTool !== undefined && Object.hasOwn(upstream.policyByTool, toolName)
						? upstream.policyByTool[toolName]
						: undefined) ?? upstream.defaultPolicy
				if (policy === "never") {
					return new Response(
						JSON.stringify({
							jsonrpc: "2.0",
							id: rpc.id ?? null,
							error: { code: -32_003, message: `Tool "${toolName}" is disabled by policy.` },
						}),
						{ status: 403, headers: { "content-type": "application/json" } },
					)
				}
				if (policy === "always_ask") {
					const callKey = String(rpc.id ?? `${serverName}:${toolName}`)
					const approved = (await ports.isToolApproved?.(serverName, toolName, callKey)) ?? false
					if (!approved) {
						return new Response(
							JSON.stringify({
								jsonrpc: "2.0",
								id: rpc.id ?? null,
								error: {
									code: -32_002,
									message: `Tool "${toolName}" requires explicit approval before execution.`,
								},
							}),
							{ status: 409, headers: { "content-type": "application/json" } },
						)
					}
				}
			}
		}

		const targetUrl = mergeUpstreamUrl(upstream.upstreamUrl, request.url)
		const sendWithToken = async (token: McpOAuthToken | null): Promise<Response> => {
			const headers = new Headers(request.headers)
			// Strip any caller-supplied auth or proxy-identity header; ConnectionDO owns upstream credentials.
			for (const name of STRIPPED_REQUEST_HEADERS) {
				headers.delete(name)
			}
			if (token !== null) {
				if (token.headers !== undefined) {
					for (const [name] of token.headers) {
						headers.delete(name)
					}
					for (const [name, value] of token.headers) {
						headers.set(name, value)
					}
				} else {
					headers.set("authorization", `Bearer ${token.accessToken}`)
				}
				headers.set("accept-encoding", "identity")
			}
			if (ports.signCallerJwt !== undefined) {
				const jwt = await ports.signCallerJwt({
					tenantId: config.tenantId,
					sessionId: config.sessionId,
					serverName,
					iat: Math.floor(now() / 1000),
				})
				headers.set("x-checkfu-caller", jwt)
			}
			return fetchImpl(targetUrl, {
				method: request.method,
				headers,
				redirect: "manual",
				...(bodyText.length === 0 ? {} : { body: bodyText }),
			})
		}

		try {
			const token = await resolveToken(serverName, false)
			const response = await sendWithToken(token)
			if (response.status === 401 && token !== null && token.refreshable !== false) {
				void response.body?.cancel().catch(() => undefined)
				const refreshed = await resolveToken(serverName, true, token.accessToken)
				const retried = await sendWithToken(refreshed)
				return scrubUpstreamResponse(retried, refreshed)
			}
			return scrubUpstreamResponse(response, token)
		} catch (error) {
			if (error instanceof McpProxyAuthError) {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: firstId,
						error: { code: -32_001, message: error.message },
					}),
					{ status: error.status, headers: { "content-type": "application/json" } },
				)
			}
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: firstId,
					error: {
						code: -32_000,
						message: "The upstream MCP server request could not be completed.",
					},
				}),
				{ status: 502, headers: { "content-type": "application/json" } },
			)
		}
	}

	return { forward }
}

export interface McpProxyEndpoint {
	readonly serverName: string
	readonly proxyUrl: string
	readonly proxyBearerToken: string
}

/**
 * Generates an HTTP MCP client configuration pointing ONLY to per-session ConnectionDO
 * proxy URLs (zero upstream credentials ever written to sandbox disk).
 */
export const buildMcpProxyConfig = (endpoints: ReadonlyArray<McpProxyEndpoint>) => {
	const mcpServers: Record<
		string,
		{
			readonly type: "http"
			readonly url: string
			readonly headers: { readonly Authorization: string }
		}
	> = {}

	for (const endpoint of endpoints) {
		mcpServers[endpoint.serverName] = {
			type: "http",
			url: endpoint.proxyUrl,
			headers: { Authorization: `Bearer ${endpoint.proxyBearerToken}` },
		}
	}

	return {
		mcpServersJson: JSON.stringify({ mcpServers }, null, 2),
	}
}
