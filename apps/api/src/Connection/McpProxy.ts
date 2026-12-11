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
}

export interface McpProxyPorts {
	readonly getToken: (serverName: string) => Promise<McpOAuthToken | null>
	readonly refreshToken: (serverName: string) => Promise<McpOAuthToken>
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
}

interface JsonRpcBody {
	readonly method?: string
	readonly id?: unknown
	readonly params?: { readonly name?: string }
}

const parseJsonRpc = (text: string): JsonRpcBody | null => {
	try {
		const parsed: unknown = JSON.parse(text)
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return null
		}
		return parsed
	} catch {
		return null
	}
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
	const inFlightRefresh = new Map<string, Promise<McpOAuthToken>>()

	const refreshSingleFlight = (serverName: string): Promise<McpOAuthToken> => {
		const existing = inFlightRefresh.get(serverName)
		if (existing !== undefined) {
			return existing
		}
		const pending = ports.refreshToken(serverName).finally(() => {
			inFlightRefresh.delete(serverName)
		})
		inFlightRefresh.set(serverName, pending)
		return pending
	}

	const resolveToken = async (serverName: string, forceRefresh = false): Promise<string | null> => {
		if (forceRefresh) {
			return (await refreshSingleFlight(serverName)).accessToken
		}
		const current = await ports.getToken(serverName)
		if (current === null) {
			return null
		}
		if (current.expiresAtMs <= now() + leewayMs) {
			return (await refreshSingleFlight(serverName)).accessToken
		}
		return current.accessToken
	}

	const forward = async (serverName: string, request: Request): Promise<Response> => {
		const upstream = config.upstreams.get(serverName)
		if (upstream === undefined) {
			return new Response(JSON.stringify({ error: `Unknown MCP server: ${serverName}` }), {
				status: 404,
				headers: { "content-type": "application/json" },
			})
		}

		const bodyText =
			request.method === "GET" || request.method === "HEAD" ? "" : await request.text()
		const rpc = bodyText.length > 0 ? parseJsonRpc(bodyText) : null

		if (rpc?.method === "tools/call") {
			const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : ""
			const policy = upstream.policyByTool?.[toolName] ?? upstream.defaultPolicy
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

		const sendWithToken = async (token: string | null): Promise<Response> => {
			const headers = new Headers(request.headers)
			// Strip any caller-supplied auth header; ConnectionDO owns upstream credentials.
			headers.delete("authorization")
			headers.delete("host")
			if (token !== null) {
				headers.set("authorization", `Bearer ${token}`)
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
			return fetchImpl(upstream.upstreamUrl, {
				method: request.method,
				headers,
				...(bodyText.length === 0 ? {} : { body: bodyText }),
			})
		}

		const token = await resolveToken(serverName, false)
		const response = await sendWithToken(token)
		if (response.status === 401 && token !== null) {
			const refreshed = await resolveToken(serverName, true)
			return sendWithToken(refreshed)
		}
		return response
	}

	return { forward }
}

export interface NativeMcpProxyEndpoint {
	readonly serverName: string
	readonly proxyUrl: string
	readonly proxyBearerToken: string
}

/**
 * Generates native MCP configuration payloads for vendor container harnesses pointing ONLY to
 * per-session ConnectionDO proxy URLs (zero upstream credentials ever written to container disk).
 */
export const buildNativeMcpConfigs = (endpoints: ReadonlyArray<NativeMcpProxyEndpoint>) => {
	const claudeMcpServers: Record<
		string,
		{
			readonly type: "http"
			readonly url: string
			readonly headers: { readonly Authorization: string }
		}
	> = {}
	const opencodeMcp: Record<
		string,
		{
			readonly type: "remote"
			readonly url: string
			readonly headers: { readonly Authorization: string }
		}
	> = {}
	const codexTomlSections: Array<string> = []

	for (const endpoint of endpoints) {
		const auth = `Bearer ${endpoint.proxyBearerToken}`
		claudeMcpServers[endpoint.serverName] = {
			type: "http",
			url: endpoint.proxyUrl,
			headers: { Authorization: auth },
		}
		opencodeMcp[endpoint.serverName] = {
			type: "remote",
			url: endpoint.proxyUrl,
			headers: { Authorization: auth },
		}
		codexTomlSections.push(
			[
				`[mcp_servers.${JSON.stringify(endpoint.serverName)}]`,
				`url = ${JSON.stringify(endpoint.proxyUrl)}`,
				`http_headers = { Authorization = ${JSON.stringify(auth)} }`,
			].join("\n"),
		)
	}

	return {
		claudeJson: JSON.stringify({ mcpServers: claudeMcpServers }, null, 2),
		opencodeJson: JSON.stringify({ mcp: opencodeMcp }, null, 2),
		codexToml: codexTomlSections.join("\n\n"),
	}
}
