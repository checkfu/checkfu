import { isAllowedHost, PACKAGE_REGISTRY_HOSTS } from "@checkfu/authoring/environment-setup"
import { canonicalSessionOf } from "@checkfu/pi/session-protocol"
import type { EnvironmentConfig } from "@checkfu/sdk/Schemas"
import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"
import {
	isMcpProxyPath,
	MCP_PROXY_SESSION_HEADER,
	parseMcpProxyPath,
} from "../Connection/ConnectionMcpProxy.ts"

export const NATIVE_RELAY_ORIGIN = "http://checkfu-native.internal"
export const NATIVE_RELAY_CONVERSATION_HEADER = "x-checkfu-conversation"
export const MCP_PROXY_ORIGIN = "http://checkfu-mcp.internal"
export const WORKSPACE_STORAGE_ORIGIN = "http://checkfu-storage.internal"

export const notAllowed = (host: string) =>
	`The session's environment does not let the workspace reach ${host}: add it to its networking's allowed_hosts.`

export {
	isAllowedHost,
	PACKAGE_REGISTRY_HOSTS,
	SETUP_REGISTRY_HOSTS,
} from "@checkfu/authoring/environment-setup"

export const resolveRelayConversation = (
	sessionId: string,
	request: Request,
	defaultConversation?: string,
): string | null => {
	const { origin } = new URL(request.url)
	if (origin !== NATIVE_RELAY_ORIGIN) {
		return null
	}
	const requested = request.headers.get(NATIVE_RELAY_CONVERSATION_HEADER)?.trim()
	if (requested === undefined || requested === "") {
		if (
			defaultConversation !== undefined &&
			canonicalSessionOf(defaultConversation) === sessionId
		) {
			return defaultConversation
		}
		return sessionId
	}
	return canonicalSessionOf(requested) === sessionId ? requested : null
}

export const createWorkspaceFetch =
	(options: {
		readonly sessionId: string
		readonly egress: (request: Request) => Promise<Response>
		readonly storageProxy?: (request: Request) => Promise<Response>
		readonly relay?: (conversation: string, request: Request) => Promise<Response>
		readonly mcpProxy?: (request: Request) => Promise<Response>
		readonly defaultConversation?: () => string | undefined
	}) =>
	async (request: Request): Promise<Response> => {
		const url = new URL(request.url)
		if (url.origin === WORKSPACE_STORAGE_ORIGIN) {
			if (options.storageProxy === undefined) {
				return new Response("The workspace storage proxy is unavailable for this session.", {
					status: 503,
				})
			}
			return options.storageProxy(request)
		}
		if (
			url.origin === MCP_PROXY_ORIGIN ||
			(url.origin === NATIVE_RELAY_ORIGIN &&
				options.mcpProxy !== undefined &&
				isMcpProxyPath(url.pathname))
		) {
			const parsed = parseMcpProxyPath(url.pathname)
			if (parsed === null) {
				return new Response("Invalid MCP proxy path.", { status: 404 })
			}
			const headerSession = request.headers.get(MCP_PROXY_SESSION_HEADER)?.trim()
			const pathAuthorized =
				parsed.sessionId === null || canonicalSessionOf(parsed.sessionId) === options.sessionId
			const headerAuthorized =
				headerSession === undefined ||
				headerSession === "" ||
				canonicalSessionOf(headerSession) === options.sessionId
			if (!pathAuthorized || !headerAuthorized) {
				return new Response("The workspace cannot reach another session's MCP proxy.", {
					status: 403,
				})
			}
			if (options.mcpProxy === undefined) {
				return new Response("The native MCP proxy is unavailable for this session.", {
					status: 503,
				})
			}
			const headers = new Headers(request.headers)
			headers.delete(NATIVE_RELAY_CONVERSATION_HEADER)
			headers.set(MCP_PROXY_SESSION_HEADER, parsed.sessionId ?? options.sessionId)
			return options.mcpProxy(new Request(request, { headers }))
		}
		if (url.origin === NATIVE_RELAY_ORIGIN) {
			const conversation = resolveRelayConversation(
				options.sessionId,
				request,
				options.defaultConversation?.(),
			)
			if (conversation === null) {
				return new Response("The workspace cannot reach another session's native relay.", {
					status: 403,
				})
			}
			if (options.relay === undefined) {
				return new Response("The native harness relay is unavailable for this session.", {
					status: 503,
				})
			}
			const headers = new Headers(request.headers)
			headers.delete(NATIVE_RELAY_CONVERSATION_HEADER)
			return options.relay(conversation, new Request(request, { headers }))
		}
		return options.egress(request)
	}

export const allowedHostsOf = (config: EnvironmentConfig | null): ReadonlyArray<string> | null =>
	config === null
		? []
		: config.networking.type === "limited"
			? [
					...config.networking.allowed_hosts,
					...(config.networking.allow_package_managers ? PACKAGE_REGISTRY_HOSTS : []),
				]
			: null

export const pinnedAllowedHosts = (
	pinned: { readonly config: EnvironmentConfig | null } | undefined,
): ReadonlyArray<string> | null => (pinned === undefined ? [] : allowedHostsOf(pinned.config))

export interface MachineNetwork {
	readonly allowedHosts: () => ReadonlyArray<string> | null
	readonly proxyHosts?: () => ReadonlyArray<string>
	readonly fetch: (request: Request) => Promise<Response>
}

export const createMachineEgress =
	(network: MachineNetwork) =>
	async (request: Request): Promise<Response> => {
		const { host, hostname, pathname } = new URL(request.url)
		const allowed = network.allowedHosts()
		const isProxyRelay =
			isMcpProxyPath(pathname) &&
			(network.proxyHosts?.() ?? []).some(
				(proxyHost) => proxyHost.toLowerCase() === host.toLowerCase(),
			)
		if (!isProxyRelay && !isAllowedHost(allowed, host)) {
			return new Response(notAllowed(host), { status: 403 })
		}
		if (!isProxyRelay && allowed === null && isLocalOrPrivateHost(hostname)) {
			return new Response(
				`The workspace cannot reach ${host}: it is a local or private address. Add it to the environment's networking allowed_hosts to permit it.`,
				{ status: 403 },
			)
		}
		return network.fetch(new Request(request, { redirect: "manual" }))
	}
