import { credentialBinding, sendHeaders, sentSecrets } from "@checkfu/sdk/CredentialTarget"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { hash as sha256 } from "fast-sha256"
import { APPROVAL_AUTHORIZATION_CHANGED, staticCredential } from "./CredentialResolver.ts"
import { CREDENTIAL_LOCKED_MESSAGE } from "./CustodyCipher.ts"
import { MCP_ADDRESS_REQUIRED, mcpAddressAllowed } from "./McpDestination.ts"
import { makeMcpProxy, McpProxyAuthError } from "./McpProxy.ts"
import type { McpOAuthToken, McpProxyPorts, McpProxyUpstream, McpToolPolicy } from "./McpProxy.ts"
import type { makeOAuthCredentials } from "./OAuthCredentials.ts"
import { grantAuthorization } from "./OAuthGrantStore.ts"
import type { makeOAuthGrantStore } from "./OAuthGrantStore.ts"
import type { CustodySql, SecretCustody } from "./SecretCustody.ts"

export const MCP_PROXY_PATH_PREFIX = "/mcp-proxy"
export const MCP_PROXY_SESSION_HEADER = "x-checkfu-mcp-session"
export const DEFAULT_MCP_PROXY_SESSION = "default"

const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u
const MCP_PROXY_SCHEMA_VERSION = 1

const McpToolPolicySchema = Schema.Literals(["always_allow", "always_ask", "never"])
const PolicyMapSchema = Schema.Record(Schema.String, McpToolPolicySchema)
const PolicyMapJson = Schema.fromJsonString(PolicyMapSchema)
const decodePolicyMap = Schema.decodeUnknownOption(PolicyMapJson)

const UpstreamRowSchema = Schema.Struct({
	session_id: Schema.String,
	server_name: Schema.String,
	tenant_id: Schema.String,
	credential_id: Schema.NullOr(Schema.String),
	upstream_url: Schema.String,
	default_policy: McpToolPolicySchema,
	policy_by_tool_json: Schema.String,
	proxy_token_hash: Schema.NullOr(Schema.String),
	expected_authorization: Schema.NullOr(Schema.String),
	updated_at: Schema.Finite,
})
const decodeUpstreamRow = Schema.decodeUnknownOption(UpstreamRowSchema)

const ApprovalRowSchema = Schema.Struct({
	approved: Schema.Finite,
})
const decodeApprovalRow = Schema.decodeUnknownOption(ApprovalRowSchema)

const CountRowSchema = Schema.Struct({
	count: Schema.Finite,
})
const decodeCountRow = Schema.decodeUnknownOption(CountRowSchema)

export interface ParsedMcpProxyPath {
	readonly sessionId: string | null
	readonly serverName: string
}

export const parseMcpProxyPath = (pathname: string): ParsedMcpProxyPath | null => {
	const prefix = `${MCP_PROXY_PATH_PREFIX}/`
	if (!pathname.startsWith(prefix)) {
		return null
	}
	const rest = pathname.slice(prefix.length)
	if (rest.length === 0 || rest.endsWith("/")) {
		return null
	}
	const rawSegments = rest.split("/")
	if (rawSegments.length === 0 || rawSegments.length > 2) {
		return null
	}
	const segments: Array<string> = []
	for (const raw of rawSegments) {
		if (raw.length === 0) {
			return null
		}
		let decoded: string
		try {
			decoded = decodeURIComponent(raw)
		} catch {
			return null
		}
		if (decoded === "" || decoded === "." || decoded === ".." || decoded.includes("/")) {
			return null
		}
		segments.push(decoded)
	}
	const [first, second] = segments
	if (first === undefined) {
		return null
	}
	if (second === undefined) {
		return SERVER_NAME_PATTERN.test(first) ? { sessionId: null, serverName: first } : null
	}
	if (!SESSION_ID_PATTERN.test(first) || !SERVER_NAME_PATTERN.test(second)) {
		return null
	}
	return { sessionId: first, serverName: second }
}

export const isMcpProxyPath = (pathname: string): boolean => parseMcpProxyPath(pathname) !== null

export interface RegisteredMcpProxyUpstreamInput {
	readonly serverName: string
	readonly upstreamUrl: string
	readonly credentialId?: string | null
	readonly defaultPolicy?: McpToolPolicy
	readonly policyByTool?: Readonly<Record<string, McpToolPolicy>>
	readonly proxyBearerToken?: string | null
	readonly expectedAuthorization?: string | null
}

export interface RegisterMcpProxyUpstreamsInput {
	readonly tenantId: string
	readonly sessionId: string
	readonly upstreams: ReadonlyArray<RegisteredMcpProxyUpstreamInput>
	readonly replace?: boolean
}

export interface RegisteredMcpProxyUpstreamSummary {
	readonly sessionId: string
	readonly tenantId: string
	readonly serverName: string
	readonly upstreamUrl: string
	readonly credentialId: string | null
	readonly defaultPolicy: McpToolPolicy
	readonly policyByTool: Readonly<Record<string, McpToolPolicy>>
	readonly hasProxyBearerToken: boolean
	readonly updatedAt: number
}

export interface ApproveMcpProxyToolCallInput {
	readonly sessionId: string
	readonly serverName: string
	readonly toolName: string
	readonly callKey: string
	readonly approved: boolean
}

export interface ProxyMcpRequestInput {
	readonly sessionId: string
	readonly serverName: string
	readonly method: string
	readonly headers?: Readonly<Record<string, string>>
	readonly body?: string | null
	readonly query?: string | null
}

export interface ProxyMcpRequestResult {
	readonly status: number
	readonly headers: Readonly<Record<string, string>>
	readonly body: string
}

export interface ConnectionMcpProxyDeps {
	readonly sql: CustodySql
	readonly custody: Pick<SecretCustody, "read" | "ended"> & {
		readonly locked?: (credentialId: string) => boolean
	}
	readonly grants: ReturnType<typeof makeOAuthGrantStore>
	readonly credentials: Pick<ReturnType<typeof makeOAuthCredentials>, "resolve">
	readonly fetchUpstream: typeof fetch
	readonly allowLoopback?: boolean
	readonly now?: () => number
	readonly expiryLeewayMs?: number
	readonly signCallerJwt?: McpProxyPorts["signCallerJwt"]
}

interface StoredUpstreamRecord {
	readonly sessionId: string
	readonly tenantId: string
	readonly serverName: string
	readonly credentialId: string | null
	readonly upstreamUrl: string
	readonly defaultPolicy: McpToolPolicy
	readonly policyByTool: Readonly<Record<string, McpToolPolicy>>
	readonly proxyTokenHash: string | null
	readonly expectedAuthorization: string | null
	readonly updatedAt: number
}

const MCP_PROXY_TABLES = [
	"CREATE TABLE IF NOT EXISTS mcp_proxy_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
	`CREATE TABLE IF NOT EXISTS mcp_proxy_upstreams_v1 (
		session_id TEXT NOT NULL,
		server_name TEXT NOT NULL,
		tenant_id TEXT NOT NULL,
		credential_id TEXT,
		upstream_url TEXT NOT NULL,
		default_policy TEXT NOT NULL,
		policy_by_tool_json TEXT NOT NULL,
		proxy_token_hash TEXT,
		expected_authorization TEXT,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (session_id, server_name)
	)`,
	"CREATE INDEX IF NOT EXISTS mcp_proxy_upstreams_server_token_idx ON mcp_proxy_upstreams_v1 (server_name, proxy_token_hash)",
	`CREATE TABLE IF NOT EXISTS mcp_proxy_approvals_v1 (
		session_id TEXT NOT NULL,
		server_name TEXT NOT NULL,
		tool_name TEXT NOT NULL,
		call_key TEXT NOT NULL,
		approved INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (session_id, server_name, tool_name, call_key)
	)`,
] as const

const toHex = (bytes: Uint8Array): string => {
	let out = ""
	for (const byte of bytes) {
		out += byte.toString(16).padStart(2, "0")
	}
	return out
}

const hashProxyToken = (token: string): string => toHex(sha256(new TextEncoder().encode(token)))

const constantTimeEqual = (left: string, right: string): boolean => {
	let diff = left.length ^ right.length
	const length = Math.min(left.length, right.length)
	for (let index = 0; index < length; index += 1) {
		diff |= left.charCodeAt(index) ^ right.charCodeAt(index)
	}
	return diff === 0
}

const extractBearerToken = (authorization: string | null): string | null => {
	if (authorization === null) {
		return null
	}
	const match = /^Bearer\s+(.+)$/iu.exec(authorization.trim())
	const token = match?.[1]?.trim()
	return token !== undefined && token.length > 0 ? token : null
}

const isValidPolicy = (value: string): value is McpToolPolicy =>
	value === "always_allow" || value === "always_ask" || value === "never"

const normalizePolicyByTool = (
	policyByTool: Readonly<Record<string, McpToolPolicy>> | undefined,
): Record<string, McpToolPolicy> => {
	const entries: Array<readonly [string, McpToolPolicy]> = []
	for (const [toolName, policy] of Object.entries(policyByTool ?? {})) {
		if (!isValidPolicy(policy)) {
			throw new RangeError(`Invalid MCP tool policy for "${toolName}": ${String(policy)}`)
		}
		entries.push([toolName, policy])
	}
	return Object.fromEntries(entries)
}

const toStoredRecord = (row: unknown): StoredUpstreamRecord | null => {
	const decoded = Option.getOrNull(decodeUpstreamRow(row))
	if (decoded === null) {
		return null
	}
	const policyByTool = Option.getOrElse(decodePolicyMap(decoded.policy_by_tool_json), () => ({}))
	return {
		sessionId: decoded.session_id,
		tenantId: decoded.tenant_id,
		serverName: decoded.server_name,
		credentialId: decoded.credential_id,
		upstreamUrl: decoded.upstream_url,
		defaultPolicy: decoded.default_policy,
		policyByTool,
		proxyTokenHash: decoded.proxy_token_hash,
		expectedAuthorization: decoded.expected_authorization,
		updatedAt: decoded.updated_at,
	}
}

const toSummary = (record: StoredUpstreamRecord): RegisteredMcpProxyUpstreamSummary => ({
	sessionId: record.sessionId,
	tenantId: record.tenantId,
	serverName: record.serverName,
	upstreamUrl: record.upstreamUrl,
	credentialId: record.credentialId,
	defaultPolicy: record.defaultPolicy,
	policyByTool: record.policyByTool,
	hasProxyBearerToken: record.proxyTokenHash !== null,
	updatedAt: record.updatedAt,
})

const jsonError = (status: number, message: string): Response =>
	new Response(JSON.stringify({ error: message }), {
		status,
		headers: { "content-type": "application/json" },
	})

const SELECT_UPSTREAM_COLUMNS =
	"session_id, server_name, tenant_id, credential_id, upstream_url, default_policy, policy_by_tool_json, proxy_token_hash, expected_authorization, updated_at"

/**
 * ConnectionDO-hosted live MCP proxy (PR 3.1):
 * - Persists per-session MCP upstream registrations and tool approvals in ConnectionDO SQLite.
 * - Authenticates container proxy bearer tokens via SHA-256 hashes (never storing plaintext proxy tokens).
 * - Resolves static and OAuth credentials strictly inside ConnectionDO against custody/grants/credentials
 *   with single-flight OAuth expiry refresh coalescing and zero secret exposure to containers.
 */
export const makeConnectionMcpProxy = (deps: ConnectionMcpProxyDeps) => {
	for (const statement of MCP_PROXY_TABLES) {
		deps.sql.exec(statement)
	}
	deps.sql.exec(
		"INSERT OR IGNORE INTO mcp_proxy_schema_version (id, version) VALUES (1, ?)",
		MCP_PROXY_SCHEMA_VERSION,
	)

	const allowLoopback = deps.allowLoopback ?? false
	const now = deps.now ?? Date.now
	const leewayMs = deps.expiryLeewayMs ?? 30_000
	const sessionProxies = new Map<string, ReturnType<typeof makeMcpProxy>>()

	const readSessionRecords = (sessionId: string): ReadonlyArray<StoredUpstreamRecord> => {
		const records: Array<StoredUpstreamRecord> = []
		for (const row of deps.sql.exec(
			`SELECT ${SELECT_UPSTREAM_COLUMNS} FROM mcp_proxy_upstreams_v1 WHERE session_id = ? ORDER BY server_name ASC`,
			sessionId,
		)) {
			const record = toStoredRecord(row)
			if (record !== null) {
				records.push(record)
			}
		}
		return records
	}

	const readUpstreamRecord = (
		sessionId: string,
		serverName: string,
	): StoredUpstreamRecord | null => {
		for (const row of deps.sql.exec(
			`SELECT ${SELECT_UPSTREAM_COLUMNS} FROM mcp_proxy_upstreams_v1 WHERE session_id = ? AND server_name = ?`,
			sessionId,
			serverName,
		)) {
			return toStoredRecord(row)
		}
		return null
	}

	const findUpstreamByTokenHash = (
		serverName: string,
		tokenHash: string,
	): StoredUpstreamRecord | null => {
		const matches: Array<StoredUpstreamRecord> = []
		for (const row of deps.sql.exec(
			`SELECT ${SELECT_UPSTREAM_COLUMNS} FROM mcp_proxy_upstreams_v1 WHERE server_name = ? AND proxy_token_hash = ? LIMIT 2`,
			serverName,
			tokenHash,
		)) {
			const record = toStoredRecord(row)
			if (record !== null) {
				matches.push(record)
			}
		}
		const [only, extra] = matches
		return only !== undefined && extra === undefined ? only : null
	}

	const hasTokenProtectedServer = (serverName: string): boolean => {
		for (const row of deps.sql.exec(
			"SELECT COUNT(1) AS count FROM mcp_proxy_upstreams_v1 WHERE server_name = ? AND proxy_token_hash IS NOT NULL",
			serverName,
		)) {
			const decoded = Option.getOrNull(decodeCountRow(row))
			return decoded !== null && decoded.count > 0
		}
		return false
	}

	const isToolApproved = async (
		sessionId: string,
		serverName: string,
		toolName: string,
		callKey: string,
	): Promise<boolean> => {
		for (const row of deps.sql.exec(
			`SELECT approved FROM mcp_proxy_approvals_v1
			 WHERE session_id = ? AND server_name = ? AND tool_name = ? AND (call_key = ? OR call_key = '*')
			 ORDER BY CASE WHEN call_key = ? THEN 0 ELSE 1 END
			 LIMIT 1`,
			sessionId,
			serverName,
			toolName,
			callKey,
			callKey,
		)) {
			const decoded = Option.getOrNull(decodeApprovalRow(row))
			return decoded !== null && decoded.approved === 1
		}
		return false
	}

	const resolveCredentialToken = async (
		record: StoredUpstreamRecord,
		rejectedAccessToken?: string,
	): Promise<McpOAuthToken> => {
		const credentialId = record.credentialId
		if (credentialId === null) {
			throw new McpProxyAuthError("No credential configured for this MCP server.", 401)
		}
		if (rejectedAccessToken !== undefined) {
			const current = deps.grants.read(credentialId)
			if (current.type === "held" && current.grant.lifecycle.phase === "ready") {
				deps.grants.rejectAccess(credentialId, current.grant.lifecycle.epoch, rejectedAccessToken)
			}
		}
		const resolved = await deps.credentials.resolve(
			credentialId,
			record.upstreamUrl,
			undefined,
			record.expectedAuthorization ?? undefined,
		)
		if ("refused" in resolved) {
			const status = deps.custody.read(credentialId) === null ? 403 : 401
			throw new McpProxyAuthError(resolved.refused, status)
		}
		const binding = credentialBinding(resolved.held.auth)
		if (
			binding.send.type === "path_prefix" ||
			binding.send.type === "query" ||
			binding.send.type === "jwt_bearer"
		) {
			throw new McpProxyAuthError("This credential is configured for API requests.", 403)
		}
		const latest = deps.grants.read(credentialId)
		const latestGrant = latest.type === "held" ? latest.grant : null
		const isOAuth =
			latestGrant !== null &&
			latestGrant.lifecycle.phase !== "static" &&
			latestGrant.lifecycle.phase !== "erased"
		const refreshSecrets =
			isOAuth && latestGrant.refresh_token !== null ? [latestGrant.refresh_token] : []
		return {
			accessToken: resolved.held.token,
			expiresAtMs: isOAuth
				? (latestGrant.expires_at ?? Number.POSITIVE_INFINITY)
				: Number.POSITIVE_INFINITY,
			refreshable: isOAuth && latestGrant.refresh_token !== null,
			headers: sendHeaders(binding.send, resolved.held.token),
			secrets: [...sentSecrets(binding.send, resolved.held.token), ...refreshSecrets],
		}
	}

	const getOrCreateSessionProxy = (sessionId: string): ReturnType<typeof makeMcpProxy> | null => {
		const cached = sessionProxies.get(sessionId)
		if (cached !== undefined) {
			return cached
		}
		const records = readSessionRecords(sessionId)
		const [firstRecord] = records
		if (firstRecord === undefined) {
			return null
		}
		const tenantId = firstRecord.tenantId
		const recordsByServer = new Map<string, StoredUpstreamRecord>()
		const upstreams = new Map<string, McpProxyUpstream>()
		for (const record of records) {
			recordsByServer.set(record.serverName, record)
			upstreams.set(record.serverName, {
				serverName: record.serverName,
				upstreamUrl: record.upstreamUrl,
				defaultPolicy: record.defaultPolicy,
				policyByTool: record.policyByTool,
			})
		}

		const proxy = makeMcpProxy(
			{ tenantId, sessionId, upstreams },
			{
				now,
				expiryLeewayMs: leewayMs,
				fetchUpstream: deps.fetchUpstream,
				...(deps.signCallerJwt === undefined ? {} : { signCallerJwt: deps.signCallerJwt }),
				isToolApproved: (serverName, toolName, callKey) =>
					isToolApproved(sessionId, serverName, toolName, callKey),
				getToken: async (serverName): Promise<McpOAuthToken | null> => {
					const record = recordsByServer.get(serverName)
					if (record === undefined || record.credentialId === null) {
						return null
					}
					const credentialId = record.credentialId
					const base = staticCredential(deps.custody, credentialId, record.upstreamUrl)
					if ("refused" in base) {
						throw new McpProxyAuthError(base.refused, 403)
					}
					const current = deps.grants.read(credentialId)
					if (current.type === "locked") {
						throw new McpProxyAuthError(CREDENTIAL_LOCKED_MESSAGE, 403)
					}
					if (current.type === "unavailable" || current.type === "invalid") {
						throw new McpProxyAuthError("This connection's credential is unavailable.", 403)
					}
					if (
						record.expectedAuthorization !== null &&
						grantAuthorization(current) !== record.expectedAuthorization
					) {
						throw new McpProxyAuthError(APPROVAL_AUTHORIZATION_CHANGED, 403)
					}
					const grant = current.type === "held" ? current.grant : null
					const isStatic =
						current.type === "missing" ||
						grant?.lifecycle.phase === "static" ||
						grant?.lifecycle.phase === "erased"
					if (isStatic) {
						return resolveCredentialToken(record)
					}
					if (grant === null) {
						throw new McpProxyAuthError("This connection needs authorization.", 401)
					}
					if (grant.lifecycle.phase !== "ready" && grant.lifecycle.phase !== "refreshing") {
						return resolveCredentialToken(record)
					}
					const currentNow = now()
					const dueBySchedule =
						grant.refresh_at !== undefined && grant.refresh_at !== null
							? grant.refresh_at <= currentNow ||
								(grant.expires_at !== null && grant.expires_at <= currentNow)
							: grant.expires_at !== null && grant.expires_at <= currentNow + leewayMs
					const needsRefresh =
						grant.lifecycle.phase === "refreshing" || grant.rejected === true || dueBySchedule
					if (needsRefresh) {
						if (grant.refresh_token === null) {
							return resolveCredentialToken(record)
						}
						return {
							accessToken: grant.access_token ?? "",
							expiresAtMs: 0,
							refreshable: true,
						}
					}
					return resolveCredentialToken(record)
				},
				refreshToken: async (serverName, options): Promise<McpOAuthToken> => {
					const record = recordsByServer.get(serverName)
					if (record === undefined || record.credentialId === null) {
						throw new McpProxyAuthError("No credential configured for this MCP server.", 401)
					}
					return resolveCredentialToken(record, options?.rejectedAccessToken)
				},
			},
		)

		sessionProxies.set(sessionId, proxy)
		return proxy
	}

	const registerUpstreams = (
		input: RegisterMcpProxyUpstreamsInput,
	): ReadonlyArray<RegisteredMcpProxyUpstreamSummary> => {
		if (input.tenantId.trim().length === 0) {
			throw new RangeError("Invalid tenantId for MCP proxy registration.")
		}
		if (!SESSION_ID_PATTERN.test(input.sessionId)) {
			throw new RangeError(`Invalid sessionId for MCP proxy registration: ${input.sessionId}`)
		}
		const timestamp = now()
		const prepared = input.upstreams.map((upstream) => {
			if (!SERVER_NAME_PATTERN.test(upstream.serverName)) {
				throw new RangeError(`Invalid MCP proxy server name: ${upstream.serverName}`)
			}
			if (!mcpAddressAllowed(upstream.upstreamUrl, allowLoopback)) {
				throw new RangeError(MCP_ADDRESS_REQUIRED)
			}
			const defaultPolicy: McpToolPolicy = upstream.defaultPolicy ?? "always_allow"
			if (!isValidPolicy(defaultPolicy)) {
				throw new RangeError(`Invalid MCP default policy: ${String(defaultPolicy)}`)
			}
			const policyByTool = normalizePolicyByTool(upstream.policyByTool)
			const rawToken = upstream.proxyBearerToken ?? null
			const proxyTokenHash =
				rawToken !== null && rawToken.length > 0 ? hashProxyToken(rawToken) : null
			return {
				serverName: upstream.serverName,
				upstreamUrl: new URL(upstream.upstreamUrl).href,
				credentialId: upstream.credentialId ?? null,
				defaultPolicy,
				policyByToolJson: JSON.stringify(policyByTool),
				proxyTokenHash,
				expectedAuthorization: upstream.expectedAuthorization ?? null,
			}
		})

		deps.sql.transaction(() => {
			if (input.replace !== false) {
				deps.sql.exec("DELETE FROM mcp_proxy_upstreams_v1 WHERE session_id = ?", input.sessionId)
			}
			for (const entry of prepared) {
				deps.sql.exec(
					`INSERT INTO mcp_proxy_upstreams_v1 (
						session_id, server_name, tenant_id, credential_id, upstream_url,
						default_policy, policy_by_tool_json, proxy_token_hash, expected_authorization, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT (session_id, server_name) DO UPDATE SET
						tenant_id = excluded.tenant_id,
						credential_id = excluded.credential_id,
						upstream_url = excluded.upstream_url,
						default_policy = excluded.default_policy,
						policy_by_tool_json = excluded.policy_by_tool_json,
						proxy_token_hash = excluded.proxy_token_hash,
						expected_authorization = excluded.expected_authorization,
						updated_at = excluded.updated_at`,
					input.sessionId,
					entry.serverName,
					input.tenantId,
					entry.credentialId,
					entry.upstreamUrl,
					entry.defaultPolicy,
					entry.policyByToolJson,
					entry.proxyTokenHash,
					entry.expectedAuthorization,
					timestamp,
				)
			}
		})
		sessionProxies.delete(input.sessionId)
		return readSessionRecords(input.sessionId).map(toSummary)
	}

	const unregisterUpstreams = (sessionId: string): void => {
		deps.sql.transaction(() => {
			deps.sql.exec("DELETE FROM mcp_proxy_upstreams_v1 WHERE session_id = ?", sessionId)
			deps.sql.exec("DELETE FROM mcp_proxy_approvals_v1 WHERE session_id = ?", sessionId)
		})
		sessionProxies.delete(sessionId)
	}

	const listUpstreams = (sessionId: string): ReadonlyArray<RegisteredMcpProxyUpstreamSummary> =>
		readSessionRecords(sessionId).map(toSummary)

	const approveToolCall = (input: ApproveMcpProxyToolCallInput): void => {
		deps.sql.exec(
			`INSERT INTO mcp_proxy_approvals_v1 (
				session_id, server_name, tool_name, call_key, approved, updated_at
			) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (session_id, server_name, tool_name, call_key) DO UPDATE SET
				approved = excluded.approved,
				updated_at = excluded.updated_at`,
			input.sessionId,
			input.serverName,
			input.toolName,
			input.callKey,
			input.approved ? 1 : 0,
			now(),
		)
	}

	const handleRequest = async (request: Request): Promise<Response> => {
		const url = new URL(request.url)
		const parsed = parseMcpProxyPath(url.pathname)
		if (parsed === null) {
			return jsonError(404, "Invalid MCP proxy path.")
		}
		const headerSessionRaw = request.headers.get(MCP_PROXY_SESSION_HEADER)?.trim()
		const headerSession =
			headerSessionRaw !== undefined && headerSessionRaw.length > 0 ? headerSessionRaw : null
		if (parsed.sessionId !== null && headerSession !== null && parsed.sessionId !== headerSession) {
			return jsonError(403, "Mismatched MCP proxy session.")
		}
		const explicitSessionId = parsed.sessionId ?? headerSession
		const callerBearer = extractBearerToken(request.headers.get("authorization"))

		let record: StoredUpstreamRecord | null = null
		if (explicitSessionId !== null) {
			record = readUpstreamRecord(explicitSessionId, parsed.serverName)
		} else {
			if (callerBearer !== null) {
				record = findUpstreamByTokenHash(parsed.serverName, hashProxyToken(callerBearer))
			}
			record ??= readUpstreamRecord(DEFAULT_MCP_PROXY_SESSION, parsed.serverName)
			if (record === null && hasTokenProtectedServer(parsed.serverName)) {
				return jsonError(401, "Invalid or missing MCP proxy authorization token.")
			}
		}

		if (record === null) {
			return jsonError(404, `Unknown MCP server: ${parsed.serverName}`)
		}
		if (record.proxyTokenHash !== null) {
			if (
				callerBearer === null ||
				!constantTimeEqual(hashProxyToken(callerBearer), record.proxyTokenHash)
			) {
				return jsonError(401, "Invalid or missing MCP proxy authorization token.")
			}
		}

		const proxy = getOrCreateSessionProxy(record.sessionId)
		if (proxy === null) {
			return jsonError(404, `Unknown MCP server: ${parsed.serverName}`)
		}
		return proxy.forward(record.serverName, request)
	}

	const proxyRequest = async (input: ProxyMcpRequestInput): Promise<ProxyMcpRequestResult> => {
		const query =
			input.query === undefined || input.query === null || input.query.length === 0
				? ""
				: input.query.startsWith("?")
					? input.query
					: `?${input.query}`
		const url = `http://mcp-proxy.internal${MCP_PROXY_PATH_PREFIX}/${encodeURIComponent(input.sessionId)}/${encodeURIComponent(input.serverName)}${query}`
		const method = input.method.toUpperCase()
		const request = new Request(url, {
			method,
			...(input.headers === undefined ? {} : { headers: input.headers }),
			...(method === "GET" || method === "HEAD" || input.body === undefined || input.body === null
				? {}
				: { body: input.body }),
		})
		const response = await handleRequest(request)
		const headers: Record<string, string> = {}
		for (const [name, value] of response.headers) {
			headers[name] = value
		}
		return {
			status: response.status,
			headers,
			body: await response.text(),
		} satisfies ProxyMcpRequestResult
	}

	// Participates in SecretCustody.seal()'s existing SQL transaction.
	const sealed = (): void => {
		deps.sql.exec("DELETE FROM mcp_proxy_upstreams_v1")
		deps.sql.exec("DELETE FROM mcp_proxy_approvals_v1")
		sessionProxies.clear()
	}

	return {
		registerUpstreams,
		unregisterUpstreams,
		listUpstreams,
		approveToolCall,
		handleRequest,
		proxyRequest,
		sealed,
	}
}

export type ConnectionMcpProxy = ReturnType<typeof makeConnectionMcpProxy>
