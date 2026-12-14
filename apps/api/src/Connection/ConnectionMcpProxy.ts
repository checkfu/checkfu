import { MAX_MCP_RESPONSE_BYTES } from "@checkfu/pi/mcp"
import { credentialBinding, sendHeaders, sentSecrets } from "@checkfu/sdk/CredentialTarget"
import { readBoundedBodyResult } from "@checkfu/sdk/Security"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { hash as sha256 } from "fast-sha256"
import { APPROVAL_AUTHORIZATION_CHANGED, staticCredential } from "./CredentialResolver.ts"
import { CREDENTIAL_LOCKED_MESSAGE } from "./CustodyCipher.ts"
import { MCP_ADDRESS_REQUIRED, mcpAddressAllowed } from "./McpDestination.ts"
import {
	MCP_APPROVAL_DIGEST_PATTERN,
	McpProxyAuthError,
	makeMcpProxy,
	mcpBoundToolCallKey,
	mcpToolCallArgumentsDigest,
} from "./McpProxy.ts"
import type {
	McpOAuthToken,
	McpProxyPorts,
	McpProxyUpstream,
	McpToolApprovalRequest,
	McpToolPolicy,
} from "./McpProxy.ts"
import type { makeOAuthCredentials } from "./OAuthCredentials.ts"
import { grantAuthorization } from "./OAuthGrantStore.ts"
import type { makeOAuthGrantStore } from "./OAuthGrantStore.ts"
import type { CustodySql, SecretCustody } from "./SecretCustody.ts"

export const MCP_PROXY_PATH_PREFIX = "/mcp-proxy"
export const MCP_PROXY_SESSION_HEADER = "x-checkfu-mcp-session"
export const DEFAULT_MCP_PROXY_SESSION = "default"
export const DEFAULT_MAX_MCP_PROXY_RESPONSE_BYTES = MAX_MCP_RESPONSE_BYTES
export const DEFAULT_MAX_CACHED_MCP_PROXIES = 64
export const DEFAULT_MCP_PROXY_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_MCP_PROXY_UPSTREAM_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_MCP_PROXY_PRUNE_BATCH_SIZE = 256

const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u
const MCP_PROXY_SCHEMA_VERSION = 2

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

const ApprovalDetailRowSchema = Schema.Struct({
	approved: Schema.Finite,
	scope: Schema.String,
})
const decodeApprovalDetailRow = Schema.decodeUnknownOption(ApprovalDetailRowSchema)

const VersionRowSchema = Schema.Struct({
	version: Schema.Finite,
})
const decodeVersionRow = Schema.decodeUnknownOption(VersionRowSchema)

const TableInfoRowSchema = Schema.Struct({
	name: Schema.String,
})
const decodeTableInfoRow = Schema.decodeUnknownOption(TableInfoRowSchema)

const SessionIdRowSchema = Schema.Struct({
	session_id: Schema.String,
})
const decodeSessionIdRow = Schema.decodeUnknownOption(SessionIdRowSchema)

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
	readonly arguments?: unknown
	readonly argumentsDigest?: string
	readonly scope?: "once" | "session"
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

export interface McpProxyPruneResult {
	readonly upstreams: number
	readonly approvals: number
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
	readonly maxResponseBodyBytes?: number
	readonly maxCachedProxies?: number
	readonly approvalTtlMs?: number
	readonly upstreamTtlMs?: number
	readonly pruneBatchSize?: number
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
	"CREATE INDEX IF NOT EXISTS mcp_proxy_upstreams_updated_idx ON mcp_proxy_upstreams_v1 (updated_at)",
	`CREATE TABLE IF NOT EXISTS mcp_proxy_approvals_v1 (
		session_id TEXT NOT NULL,
		server_name TEXT NOT NULL,
		tool_name TEXT NOT NULL,
		call_key TEXT NOT NULL,
		args_digest TEXT NOT NULL DEFAULT '',
		scope TEXT NOT NULL DEFAULT 'once',
		approved INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (session_id, server_name, tool_name, call_key)
	)`,
	"CREATE INDEX IF NOT EXISTS mcp_proxy_approvals_updated_idx ON mcp_proxy_approvals_v1 (updated_at)",
] as const

const positiveInteger = (value: number | undefined, fallback: number, label: string): number => {
	const resolved = value ?? fallback
	if (!Number.isSafeInteger(resolved) || resolved < 1) {
		throw new RangeError(`${label} must be a positive safe integer.`)
	}
	return resolved
}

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

const deleteApprovalsForCredential = (sql: CustodySql, credentialId: string): void => {
	sql.exec(
		`DELETE FROM mcp_proxy_approvals_v1
		 WHERE EXISTS (
			SELECT 1 FROM mcp_proxy_upstreams_v1 u
			WHERE u.session_id = mcp_proxy_approvals_v1.session_id
			  AND u.server_name = mcp_proxy_approvals_v1.server_name
			  AND u.credential_id = ?
		 )`,
		credentialId,
	)
}

/**
 * Deletes MCP proxy approval rows bound to a specific erased credential inside an
 * existing custody transaction without lazily initializing a full proxy instance.
 */
export const eraseMcpProxyCredential = (sql: CustodySql, credentialId: string): void => {
	deleteApprovalsForCredential(sql, credentialId)
}

/**
 * Clears all persisted MCP proxy upstream and approval rows inside an existing
 * vault-seal transaction without lazily initializing a full proxy instance.
 */
export const sealMcpProxyTables = (sql: CustodySql): void => {
	sql.exec("DELETE FROM mcp_proxy_upstreams_v1")
	sql.exec("DELETE FROM mcp_proxy_approvals_v1")
}

/**
 * ConnectionDO-hosted live MCP proxy (PR 3.1):
 * - Persists per-session MCP upstream registrations and argument-bound tool approvals in ConnectionDO SQLite.
 * - Authenticates container proxy bearer tokens via SHA-256 hashes (never storing plaintext proxy tokens).
 * - Resolves static and OAuth credentials strictly inside ConnectionDO against custody/grants/credentials
 *   with single-flight OAuth expiry refresh coalescing and zero secret exposure to containers.
 */
export const makeConnectionMcpProxy = (deps: ConnectionMcpProxyDeps) => {
	for (const statement of MCP_PROXY_TABLES) {
		deps.sql.exec(statement)
	}
	deps.sql.transaction(() => {
		let existingVersion: number | null = null
		for (const row of deps.sql.exec("SELECT version FROM mcp_proxy_schema_version WHERE id = 1")) {
			existingVersion = Option.getOrNull(decodeVersionRow(row))?.version ?? null
		}
		if (existingVersion === null) {
			deps.sql.exec(
				"INSERT INTO mcp_proxy_schema_version (id, version) VALUES (1, ?)",
				MCP_PROXY_SCHEMA_VERSION,
			)
			return
		}
		if (existingVersion < 2) {
			const columns = new Set<string>()
			for (const row of deps.sql.exec("PRAGMA table_info(mcp_proxy_approvals_v1)")) {
				const decoded = Option.getOrNull(decodeTableInfoRow(row))
				if (decoded !== null) {
					columns.add(decoded.name)
				}
			}
			if (!columns.has("args_digest")) {
				deps.sql.exec(
					"ALTER TABLE mcp_proxy_approvals_v1 ADD COLUMN args_digest TEXT NOT NULL DEFAULT ''",
				)
			}
			if (!columns.has("scope")) {
				deps.sql.exec(
					"ALTER TABLE mcp_proxy_approvals_v1 ADD COLUMN scope TEXT NOT NULL DEFAULT 'once'",
				)
			}
			// Invalidate legacy v1 call-level approvals that lacked argument digest binding.
			deps.sql.exec("DELETE FROM mcp_proxy_approvals_v1 WHERE call_key != '*'")
			deps.sql.exec(
				"UPDATE mcp_proxy_approvals_v1 SET args_digest = '*', scope = 'session' WHERE call_key = '*'",
			)
			deps.sql.exec(
				"UPDATE mcp_proxy_schema_version SET version = ? WHERE id = 1",
				MCP_PROXY_SCHEMA_VERSION,
			)
		}
	})

	const allowLoopback = deps.allowLoopback ?? false
	const now = deps.now ?? Date.now
	const leewayMs = deps.expiryLeewayMs ?? 30_000
	const maxResponseBodyBytes = positiveInteger(
		deps.maxResponseBodyBytes,
		DEFAULT_MAX_MCP_PROXY_RESPONSE_BYTES,
		"maxResponseBodyBytes",
	)
	const maxCachedProxies = positiveInteger(
		deps.maxCachedProxies,
		DEFAULT_MAX_CACHED_MCP_PROXIES,
		"maxCachedProxies",
	)
	const approvalTtlMs = positiveInteger(
		deps.approvalTtlMs,
		DEFAULT_MCP_PROXY_APPROVAL_TTL_MS,
		"approvalTtlMs",
	)
	const upstreamTtlMs = positiveInteger(
		deps.upstreamTtlMs,
		DEFAULT_MCP_PROXY_UPSTREAM_TTL_MS,
		"upstreamTtlMs",
	)
	const pruneBatchSize = positiveInteger(
		deps.pruneBatchSize,
		DEFAULT_MCP_PROXY_PRUNE_BATCH_SIZE,
		"pruneBatchSize",
	)
	const upstreamTouchIntervalMs = Math.max(
		1,
		Math.min(60 * 60 * 1000, Math.floor(upstreamTtlMs / 4)),
	)
	const sessionProxies = new Map<
		string,
		{ readonly proxy: ReturnType<typeof makeMcpProxy>; lastTouchedAt: number }
	>()

	const upstreamCutoff = (timestamp = now()): number => timestamp - upstreamTtlMs

	const readSessionRecords = (
		sessionId: string,
		cutoff = upstreamCutoff(),
	): ReadonlyArray<StoredUpstreamRecord> => {
		const records: Array<StoredUpstreamRecord> = []
		for (const row of deps.sql.exec(
			`SELECT ${SELECT_UPSTREAM_COLUMNS} FROM mcp_proxy_upstreams_v1
			 WHERE session_id = ? AND updated_at > ?
			 ORDER BY server_name ASC`,
			sessionId,
			cutoff,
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
		cutoff = upstreamCutoff(),
	): StoredUpstreamRecord | null => {
		for (const row of deps.sql.exec(
			`SELECT ${SELECT_UPSTREAM_COLUMNS} FROM mcp_proxy_upstreams_v1
			 WHERE session_id = ? AND server_name = ? AND updated_at > ?`,
			sessionId,
			serverName,
			cutoff,
		)) {
			return toStoredRecord(row)
		}
		return null
	}

	const findUpstreamByTokenHash = (
		serverName: string,
		tokenHash: string,
		cutoff = upstreamCutoff(),
	): StoredUpstreamRecord | null => {
		const matches: Array<StoredUpstreamRecord> = []
		for (const row of deps.sql.exec(
			`SELECT ${SELECT_UPSTREAM_COLUMNS} FROM mcp_proxy_upstreams_v1
			 WHERE server_name = ? AND proxy_token_hash = ? AND updated_at > ?
			 LIMIT 2`,
			serverName,
			tokenHash,
			cutoff,
		)) {
			const record = toStoredRecord(row)
			if (record !== null) {
				matches.push(record)
			}
		}
		const [only, extra] = matches
		return only !== undefined && extra === undefined ? only : null
	}

	const hasTokenProtectedServer = (serverName: string, cutoff = upstreamCutoff()): boolean => {
		for (const row of deps.sql.exec(
			`SELECT COUNT(1) AS count FROM mcp_proxy_upstreams_v1
			 WHERE server_name = ? AND proxy_token_hash IS NOT NULL AND updated_at > ?`,
			serverName,
			cutoff,
		)) {
			const decoded = Option.getOrNull(decodeCountRow(row))
			return decoded !== null && decoded.count > 0
		}
		return false
	}

	const pruneExpiredInTx = (timestamp: number): McpProxyPruneResult => {
		const approvalCutoff = timestamp - approvalTtlMs
		const staleUpstreamCutoff = timestamp - upstreamTtlMs
		let approvalsDeleted = 0
		for (const _row of deps.sql.exec(
			`DELETE FROM mcp_proxy_approvals_v1
			 WHERE rowid IN (
				SELECT rowid FROM mcp_proxy_approvals_v1
				WHERE updated_at <= ?
				ORDER BY updated_at ASC
				LIMIT ?
			 )
			 RETURNING session_id`,
			approvalCutoff,
			pruneBatchSize,
		)) {
			approvalsDeleted += 1
		}

		const prunedSessions = new Set<string>()
		let upstreamsDeleted = 0
		for (const row of deps.sql.exec(
			`DELETE FROM mcp_proxy_upstreams_v1
			 WHERE rowid IN (
				SELECT rowid FROM mcp_proxy_upstreams_v1
				WHERE updated_at <= ?
				ORDER BY updated_at ASC
				LIMIT ?
			 )
			 RETURNING session_id`,
			staleUpstreamCutoff,
			pruneBatchSize,
		)) {
			upstreamsDeleted += 1
			const decoded = Option.getOrNull(decodeSessionIdRow(row))
			if (decoded !== null) {
				prunedSessions.add(decoded.session_id)
			}
		}

		for (const staleSessionId of prunedSessions) {
			sessionProxies.delete(staleSessionId)
			let hasRemaining = false
			for (const _row of deps.sql.exec(
				"SELECT 1 FROM mcp_proxy_upstreams_v1 WHERE session_id = ? LIMIT 1",
				staleSessionId,
			)) {
				hasRemaining = true
			}
			if (!hasRemaining) {
				deps.sql.exec("DELETE FROM mcp_proxy_approvals_v1 WHERE session_id = ?", staleSessionId)
			}
		}

		return { upstreams: upstreamsDeleted, approvals: approvalsDeleted }
	}

	const authorizeToolCalls = async (
		sessionId: string,
		calls: ReadonlyArray<McpToolApprovalRequest>,
	): Promise<McpToolApprovalRequest | null> => {
		const cutoff = now() - approvalTtlMs
		const rollbackSignal = new Error("MCP tool approval required")
		let deniedCall: McpToolApprovalRequest | null = null
		const deny = (call: McpToolApprovalRequest): never => {
			deniedCall = call
			throw rollbackSignal
		}
		try {
			deps.sql.transaction(() => {
				for (const call of calls) {
					let specificRow: { readonly approved: number; readonly scope: string } | null = null
					for (const row of deps.sql.exec(
						`SELECT approved, scope FROM mcp_proxy_approvals_v1
						 WHERE session_id = ? AND server_name = ? AND tool_name = ?
						   AND call_key = ? AND args_digest = ? AND updated_at > ?
						 LIMIT 1`,
						sessionId,
						call.serverName,
						call.toolName,
						call.callKey,
						call.argsDigest,
						cutoff,
					)) {
						specificRow = Option.getOrNull(decodeApprovalDetailRow(row))
					}

					if (specificRow !== null) {
						if (specificRow.approved !== 1) {
							deny(call)
						}
						if (specificRow.scope === "once") {
							let consumed = false
							for (const row of deps.sql.exec(
								`DELETE FROM mcp_proxy_approvals_v1
								 WHERE session_id = ? AND server_name = ? AND tool_name = ?
								   AND call_key = ? AND args_digest = ? AND scope = 'once' AND approved = 1
								 RETURNING approved`,
								sessionId,
								call.serverName,
								call.toolName,
								call.callKey,
								call.argsDigest,
							)) {
								const deleted = Option.getOrNull(decodeApprovalRow(row))
								if (deleted !== null && deleted.approved === 1) {
									consumed = true
								}
							}
							if (!consumed) {
								deny(call)
							}
						}
						continue
					}

					let wildcardApproved = false
					for (const row of deps.sql.exec(
						`SELECT approved FROM mcp_proxy_approvals_v1
						 WHERE session_id = ? AND server_name = ? AND tool_name = ?
						   AND call_key = '*' AND scope = 'session' AND updated_at > ?
						 LIMIT 1`,
						sessionId,
						call.serverName,
						call.toolName,
						cutoff,
					)) {
						const decoded = Option.getOrNull(decodeApprovalRow(row))
						wildcardApproved = decoded !== null && decoded.approved === 1
					}
					if (!wildcardApproved) {
						deny(call)
					}
				}
			})
			return null
		} catch (error) {
			if (error === rollbackSignal && deniedCall !== null) {
				return deniedCall
			}
			throw error
		}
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
			binding.send.type === "jwt_bearer" ||
			binding.send.type === "client_credentials"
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

	const getOrCreateSessionProxy = (
		sessionId: string,
		cutoff: number,
	): { readonly proxy: ReturnType<typeof makeMcpProxy>; lastTouchedAt: number } | null => {
		const cached = sessionProxies.get(sessionId)
		if (cached !== undefined) {
			// Refresh LRU recency.
			sessionProxies.delete(sessionId)
			sessionProxies.set(sessionId, cached)
			return cached
		}
		const records = readSessionRecords(sessionId, cutoff)
		const [firstRecord] = records
		if (firstRecord === undefined) {
			return null
		}
		const tenantId = firstRecord.tenantId
		const recordsByServer = new Map<string, StoredUpstreamRecord>()
		const upstreams = new Map<string, McpProxyUpstream>()
		let oldestUpdatedAt = firstRecord.updatedAt
		for (const record of records) {
			recordsByServer.set(record.serverName, record)
			if (record.updatedAt < oldestUpdatedAt) {
				oldestUpdatedAt = record.updatedAt
			}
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
				authorizeToolCalls: (calls) => authorizeToolCalls(sessionId, calls),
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

		while (sessionProxies.size >= maxCachedProxies) {
			const oldestSessionId = sessionProxies.keys().next().value
			if (oldestSessionId === undefined) {
				break
			}
			sessionProxies.delete(oldestSessionId)
		}
		const entry = { proxy, lastTouchedAt: oldestUpdatedAt }
		sessionProxies.set(sessionId, entry)
		return entry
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
			pruneExpiredInTx(timestamp)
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
		return readSessionRecords(input.sessionId, upstreamCutoff(timestamp)).map(toSummary)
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
		if (input.callKey.length === 0) {
			throw new RangeError("MCP tool approval callKey cannot be empty.")
		}
		let storedCallKey: string
		let argsDigest: string
		let scope: "once" | "session"
		if (input.callKey === "*") {
			if (input.arguments !== undefined || input.argumentsDigest !== undefined) {
				throw new RangeError("Wildcard MCP tool approvals cannot bind per-call arguments.")
			}
			storedCallKey = "*"
			argsDigest = "*"
			scope = "session"
		} else {
			if (input.argumentsDigest !== undefined) {
				if (!MCP_APPROVAL_DIGEST_PATTERN.test(input.argumentsDigest)) {
					throw new RangeError("Invalid MCP tool approval argumentsDigest.")
				}
				if (input.arguments !== undefined) {
					const computed = mcpToolCallArgumentsDigest(
						input.serverName,
						input.toolName,
						input.arguments,
					)
					if (computed !== input.argumentsDigest) {
						throw new RangeError(
							"MCP tool approval argumentsDigest does not match the provided arguments.",
						)
					}
				}
				argsDigest = input.argumentsDigest
			} else {
				argsDigest = mcpToolCallArgumentsDigest(input.serverName, input.toolName, input.arguments)
			}
			storedCallKey = mcpBoundToolCallKey(input.callKey, argsDigest)
			scope = input.scope === "session" ? "session" : "once"
		}
		const timestamp = now()
		deps.sql.transaction(() => {
			pruneExpiredInTx(timestamp)
			deps.sql.exec(
				`INSERT INTO mcp_proxy_approvals_v1 (
					session_id, server_name, tool_name, call_key, args_digest, scope, approved, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (session_id, server_name, tool_name, call_key) DO UPDATE SET
					args_digest = excluded.args_digest,
					scope = excluded.scope,
					approved = excluded.approved,
					updated_at = excluded.updated_at`,
				input.sessionId,
				input.serverName,
				input.toolName,
				storedCallKey,
				argsDigest,
				scope,
				input.approved ? 1 : 0,
				timestamp,
			)
		})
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
		const timestamp = now()
		const cutoff = upstreamCutoff(timestamp)

		let record: StoredUpstreamRecord | null = null
		if (explicitSessionId !== null) {
			record = readUpstreamRecord(explicitSessionId, parsed.serverName, cutoff)
		} else {
			if (callerBearer !== null) {
				record = findUpstreamByTokenHash(parsed.serverName, hashProxyToken(callerBearer), cutoff)
			}
			record ??= readUpstreamRecord(DEFAULT_MCP_PROXY_SESSION, parsed.serverName, cutoff)
			if (record === null && hasTokenProtectedServer(parsed.serverName, cutoff)) {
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

		const cached = getOrCreateSessionProxy(record.sessionId, cutoff)
		if (cached === null) {
			return jsonError(404, `Unknown MCP server: ${parsed.serverName}`)
		}
		if (timestamp - cached.lastTouchedAt >= upstreamTouchIntervalMs) {
			deps.sql.exec(
				"UPDATE mcp_proxy_upstreams_v1 SET updated_at = ? WHERE session_id = ? AND updated_at > ?",
				timestamp,
				record.sessionId,
				cutoff,
			)
			cached.lastTouchedAt = timestamp
		}
		return cached.proxy.forward(record.serverName, request)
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
		const read = await readBoundedBodyResult({
			body: response.body,
			contentLength: response.headers.get("content-length"),
			maximumBytes: maxResponseBodyBytes,
		})
		if (!read.ok) {
			if (read.reason === "body_missing") {
				return {
					status: response.status,
					headers,
					body: "",
				} satisfies ProxyMcpRequestResult
			}
			const message =
				read.reason === "too_large"
					? "The upstream MCP server response exceeds the maximum allowed size."
					: "The upstream MCP server response could not be read."
			return {
				status: 502,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: null,
					error: {
						code: -32_000,
						message,
					},
				}),
			} satisfies ProxyMcpRequestResult
		}
		return {
			status: response.status,
			headers,
			body: read.body,
		} satisfies ProxyMcpRequestResult
	}

	const pruneExpired = (): McpProxyPruneResult =>
		deps.sql.transaction(() => pruneExpiredInTx(now()))

	const cachedSessionCount = (): number => sessionProxies.size

	// Participates in SecretCustody.erase()'s existing SQL transaction.
	const erasedCredential = (credentialId: string): void => {
		deleteApprovalsForCredential(deps.sql, credentialId)
	}

	// Participates in SecretCustody.seal()'s existing SQL transaction.
	const sealed = (): void => {
		sealMcpProxyTables(deps.sql)
		sessionProxies.clear()
	}

	return {
		registerUpstreams,
		unregisterUpstreams,
		listUpstreams,
		approveToolCall,
		handleRequest,
		proxyRequest,
		pruneExpired,
		cachedSessionCount,
		erasedCredential,
		sealed,
	}
}

export type ConnectionMcpProxy = ReturnType<typeof makeConnectionMcpProxy>
