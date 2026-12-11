import { applyMigrations } from "../Sqlite/Migrations.ts"
import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"
import { TENANT_MIGRATIONS } from "./TenantMigrations.ts"

export const AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const RUNAWAY_BUDGET_MULTIPLIER = 2
export const TENANT_KEY_PREFIX = "cfk_"

export interface ParsedTenantApiKey {
	readonly tenantId: string
	readonly secret: string
	readonly prefix: string
}

/**
 * Parses tenant-routed API keys of the form `cfk_<tenantId>.<secret>` so edge ingress can route
 * straight to `TenantDO(tenantId)` without a central lookup table.
 */
export const parseTenantApiKey = (rawKey: string): ParsedTenantApiKey | null => {
	if (!rawKey.startsWith(TENANT_KEY_PREFIX)) {
		return null
	}
	const body = rawKey.slice(TENANT_KEY_PREFIX.length)
	const dot = body.indexOf(".")
	if (dot <= 0 || dot === body.length - 1) {
		return null
	}
	const tenantId = body.slice(0, dot)
	const secret = body.slice(dot + 1)
	if (!/^[a-zA-Z0-9_-]{2,64}$/.test(tenantId) || secret.length < 16) {
		return null
	}
	return {
		tenantId,
		secret,
		prefix: `${TENANT_KEY_PREFIX}${tenantId}.${secret.slice(0, 8)}`,
	}
}

export const sha256Hex = async (text: string): Promise<string> => {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
	)
	let out = ""
	for (const byte of digest) {
		out += byte.toString(16).padStart(2, "0")
	}
	return out
}

export interface TenantMetaRecord {
	readonly tenantId: string
	readonly name: string
	readonly defaultEnvironmentId: string | null
	readonly settingsJson: string
	readonly createdAt: number
	readonly updatedAt: number
}

export interface AgentRecord {
	readonly id: string
	readonly name: string
	readonly harness: string
	readonly model: string
	readonly latestVersion: number
	readonly archived: boolean
	readonly configJson: string
	readonly createdAt: number
	readonly updatedAt: number
}

export interface EnvironmentRecord {
	readonly id: string
	readonly name: string
	readonly archived: boolean
	readonly configJson: string
	readonly createdAt: number
	readonly updatedAt: number
}

export interface SessionIndexRecord {
	readonly id: string
	readonly agentId: string
	readonly environmentId: string
	readonly status: string
	readonly turn: number
	readonly title: string | null
	readonly archived: boolean
	readonly reuseKey: string | null
	readonly metadataJson: string
	readonly createdAt: number
	readonly updatedAt: number
	readonly lastStatusSyncAt: number
}

export interface ApiKeyRecord {
	readonly id: string
	readonly prefix: string
	readonly name: string
	readonly scopesJson: string
	readonly expiresAt: number | null
	readonly revokedAt: number | null
	readonly lastUsedAt: number | null
	readonly createdAt: number
}

export interface UsageSettlementItem {
	readonly requestId: string
	readonly sessionId: string
	readonly agentId: string
	readonly model: string
	readonly inputTokens: number
	readonly outputTokens: number
	readonly costMicroUsd: number | null
	readonly settledAt: number
}

export interface BudgetRecord {
	readonly id: string
	readonly scopeKind: "workspace" | "agent" | "session"
	readonly scopeResourceId: string
	readonly metric: "cost_micro_usd" | "total_tokens"
	readonly windowKind: "daily" | "monthly" | "lifetime"
	readonly periodKey: string
	readonly periodOrder: number
	readonly hardLimit: number
	readonly spentUnits: number
	readonly action: "block" | "alert"
	readonly status: "active" | "paused" | "archived"
	readonly createdAt: number
	readonly updatedAt: number
}

export interface UsageSettlementOutcome {
	readonly appliedCount: number
	readonly deduplicatedCount: number
	readonly blockedBudgetIds: ReadonlyArray<string>
	readonly runawayBudgetIds: ReadonlyArray<string>
	readonly sessionsToStop: ReadonlyArray<string>
}

export interface AuditEventRecord {
	readonly seq: number
	readonly id: string
	readonly actor: string
	readonly action: string
	readonly resourceKind: string
	readonly resourceId: string
	readonly detailsJson: string
	readonly createdAt: number
}

export interface PageResult<T> {
	readonly data: ReadonlyArray<T>
	readonly nextCursor: string | null
}

const dateKeyOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

interface PeriodKey {
	readonly key: string
	readonly order: number
}

const periodKeyForWindow = (windowKind: BudgetRecord["windowKind"], nowMs: number): PeriodKey => {
	if (windowKind === "lifetime") {
		return { key: "lifetime", order: 0 }
	}
	const iso = new Date(nowMs).toISOString()
	if (windowKind === "daily") {
		const key = iso.slice(0, 10)
		return { key, order: Number(key.replaceAll("-", "")) }
	}
	const key = iso.slice(0, 7)
	return { key, order: Number(key.replaceAll("-", "")) }
}

const encodeCursor = (createdAt: number, id: string): string => `${createdAt}:${id}`

const decodeCursor = (
	cursor: string | undefined,
): { readonly createdAt: number; readonly id: string } | null => {
	if (cursor === undefined || cursor.length === 0) {
		return null
	}
	const sep = cursor.indexOf(":")
	if (sep <= 0) {
		return null
	}
	const createdAt = Number(cursor.slice(0, sep))
	const id = cursor.slice(sep + 1)
	if (!Number.isSafeInteger(createdAt) || id.length === 0) {
		return null
	}
	return { createdAt, id }
}

const clampLimit = (limit: number | undefined, fallback = 50, max = 200): number =>
	Math.max(1, Math.min(max, Math.floor(limit ?? fallback)))

const decodeAgent = (row: SqlRow): AgentRecord => ({
	id: rowString(row, "id"),
	name: rowString(row, "name"),
	harness: rowString(row, "harness"),
	model: rowString(row, "model"),
	latestVersion: rowNumber(row, "latest_version"),
	archived: rowNumber(row, "archived") !== 0,
	configJson: rowString(row, "config_json"),
	createdAt: rowNumber(row, "created_at"),
	updatedAt: rowNumber(row, "updated_at"),
})

const decodeEnvironment = (row: SqlRow): EnvironmentRecord => ({
	id: rowString(row, "id"),
	name: rowString(row, "name"),
	archived: rowNumber(row, "archived") !== 0,
	configJson: rowString(row, "config_json"),
	createdAt: rowNumber(row, "created_at"),
	updatedAt: rowNumber(row, "updated_at"),
})

const decodeSessionIndex = (row: SqlRow): SessionIndexRecord => ({
	id: rowString(row, "id"),
	agentId: rowString(row, "agent_id"),
	environmentId: rowString(row, "environment_id"),
	status: rowString(row, "status"),
	turn: rowNumber(row, "turn"),
	title: rowNullableString(row, "title"),
	archived: rowNumber(row, "archived") !== 0,
	reuseKey: rowNullableString(row, "reuse_key"),
	metadataJson: rowString(row, "metadata_json"),
	createdAt: rowNumber(row, "created_at"),
	updatedAt: rowNumber(row, "updated_at"),
	lastStatusSyncAt: rowNumber(row, "last_status_sync_at"),
})

const decodeApiKey = (row: SqlRow): ApiKeyRecord => ({
	id: rowString(row, "id"),
	prefix: rowString(row, "prefix"),
	name: rowString(row, "name"),
	scopesJson: rowString(row, "scopes_json"),
	expiresAt: rowNullableNumber(row, "expires_at"),
	revokedAt: rowNullableNumber(row, "revoked_at"),
	lastUsedAt: rowNullableNumber(row, "last_used_at"),
	createdAt: rowNumber(row, "created_at"),
})

const decodeBudget = (row: SqlRow): BudgetRecord => {
	const scopeKind = rowString(row, "scope_kind")
	const metric = rowString(row, "metric")
	const windowKind = rowString(row, "window_kind")
	const action = rowString(row, "action")
	const status = rowString(row, "status")
	return {
		id: rowString(row, "id"),
		scopeKind: scopeKind === "agent" || scopeKind === "session" ? scopeKind : "workspace",
		scopeResourceId: rowString(row, "scope_resource_id"),
		metric: metric === "total_tokens" ? "total_tokens" : "cost_micro_usd",
		windowKind: windowKind === "daily" || windowKind === "monthly" ? windowKind : "lifetime",
		periodKey: rowString(row, "period_key"),
		periodOrder: rowNumber(row, "period_order"),
		hardLimit: rowNumber(row, "hard_limit"),
		spentUnits: rowNumber(row, "spent_units"),
		action: action === "alert" ? "alert" : "block",
		status: status === "paused" || status === "archived" ? status : "active",
		createdAt: rowNumber(row, "created_at"),
		updatedAt: rowNumber(row, "updated_at"),
	}
}

const decodeAuditEvent = (row: SqlRow): AuditEventRecord => ({
	seq: rowNumber(row, "seq"),
	id: rowString(row, "id"),
	actor: rowString(row, "actor"),
	action: rowString(row, "action"),
	resourceKind: rowString(row, "resource_kind"),
	resourceId: rowString(row, "resource_id"),
	detailsJson: rowString(row, "details_json"),
	createdAt: rowNumber(row, "created_at"),
})

export const makeTenantStore = (sql: DoSql, now: () => number = Date.now) => {
	const migrationReport = applyMigrations(sql, TENANT_MIGRATIONS, now())

	const ensureTenant = (tenantId: string, name = "Default"): TenantMetaRecord => {
		const existing = sqlOne(
			sql,
			"SELECT tenant_id, name, default_environment_id, settings_json, created_at, updated_at FROM tenant_meta WHERE id = 1",
		)
		if (existing !== undefined) {
			return {
				tenantId: rowString(existing, "tenant_id"),
				name: rowString(existing, "name"),
				defaultEnvironmentId: rowNullableString(existing, "default_environment_id"),
				settingsJson: rowString(existing, "settings_json"),
				createdAt: rowNumber(existing, "created_at"),
				updatedAt: rowNumber(existing, "updated_at"),
			}
		}
		const ts = now()
		sql.exec(
			"INSERT INTO tenant_meta (id, tenant_id, name, default_environment_id, settings_json, created_at, updated_at) VALUES (1, ?, ?, NULL, '{}', ?, ?)",
			tenantId,
			name,
			ts,
			ts,
		)
		return {
			tenantId,
			name,
			defaultEnvironmentId: null,
			settingsJson: "{}",
			createdAt: ts,
			updatedAt: ts,
		}
	}

	const ensureDefaultEnvironment = (tenantId: string): EnvironmentRecord => {
		const meta = ensureTenant(tenantId)
		if (meta.defaultEnvironmentId !== null) {
			const existing = getEnvironment(meta.defaultEnvironmentId)
			if (existing !== null && !existing.archived) {
				return existing
			}
		}
		const id = `env_default_${tenantId}`
		const env = putEnvironment({
			id,
			name: "Default",
			configJson: JSON.stringify({ networking: { type: "limited" } }),
		})
		sql.exec(
			"UPDATE tenant_meta SET default_environment_id = ?, updated_at = ? WHERE id = 1",
			id,
			now(),
		)
		return env
	}

	// --- API Keys ---
	const createApiKey = (input: {
		readonly id: string
		readonly prefix: string
		readonly keyHash: string
		readonly name: string
		readonly scopesJson?: string
		readonly expiresAt?: number | null
	}): ApiKeyRecord => {
		const ts = now()
		sql.exec(
			"INSERT INTO api_keys (id, prefix, key_hash, name, scopes_json, expires_at, revoked_at, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)",
			input.id,
			input.prefix,
			input.keyHash,
			input.name,
			input.scopesJson ?? "[]",
			input.expiresAt ?? null,
			ts,
		)
		return {
			id: input.id,
			prefix: input.prefix,
			name: input.name,
			scopesJson: input.scopesJson ?? "[]",
			expiresAt: input.expiresAt ?? null,
			revokedAt: null,
			lastUsedAt: null,
			createdAt: ts,
		}
	}

	const verifyApiKeyHash = (keyHash: string): ApiKeyRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, prefix, name, scopes_json, expires_at, revoked_at, last_used_at, created_at FROM api_keys WHERE key_hash = ?",
			keyHash,
		)
		if (row === undefined) {
			return null
		}
		const key = decodeApiKey(row)
		const ts = now()
		if (key.revokedAt !== null) {
			return null
		}
		if (key.expiresAt !== null && key.expiresAt <= ts) {
			return null
		}
		sql.exec("UPDATE api_keys SET last_used_at = ? WHERE id = ?", ts, key.id)
		return { ...key, lastUsedAt: ts }
	}

	const revokeApiKey = (id: string): boolean => {
		const existing = sqlOne(sql, "SELECT id, revoked_at FROM api_keys WHERE id = ?", id)
		if (existing === undefined) {
			return false
		}
		if (rowNullableNumber(existing, "revoked_at") === null) {
			sql.exec("UPDATE api_keys SET revoked_at = ? WHERE id = ?", now(), id)
		}
		return true
	}

	const listApiKeys = (options?: {
		readonly includeRevoked?: boolean
		readonly limit?: number
	}): ReadonlyArray<ApiKeyRecord> => {
		const limit = clampLimit(options?.limit)
		const rows =
			options?.includeRevoked === true
				? sqlAll(
						sql,
						"SELECT id, prefix, name, scopes_json, expires_at, revoked_at, last_used_at, created_at FROM api_keys ORDER BY created_at DESC, id DESC LIMIT ?",
						limit,
					)
				: sqlAll(
						sql,
						"SELECT id, prefix, name, scopes_json, expires_at, revoked_at, last_used_at, created_at FROM api_keys WHERE revoked_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ?",
						limit,
					)
		return rows.map(decodeApiKey)
	}

	// --- Agents (with immutable versions) ---
	const putAgent = (input: {
		readonly id: string
		readonly name: string
		readonly harness: string
		readonly model: string
		readonly configJson: string
	}): AgentRecord => {
		const ts = now()
		return sql.transaction(() => {
			const existing = sqlOne(
				sql,
				"SELECT latest_version, created_at, archived FROM agents WHERE id = ?",
				input.id,
			)
			const nextVersion = existing === undefined ? 1 : rowNumber(existing, "latest_version") + 1
			const createdAt = existing === undefined ? ts : rowNumber(existing, "created_at")
			const archived = existing === undefined ? 0 : rowNumber(existing, "archived")
			sql.exec(
				"INSERT INTO agents (id, name, harness, model, latest_version, archived, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, harness = excluded.harness, model = excluded.model, latest_version = excluded.latest_version, config_json = excluded.config_json, updated_at = excluded.updated_at",
				input.id,
				input.name,
				input.harness,
				input.model,
				nextVersion,
				archived,
				input.configJson,
				createdAt,
				ts,
			)
			sql.exec(
				"INSERT INTO agent_versions (agent_id, version, harness, model, config_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
				input.id,
				nextVersion,
				input.harness,
				input.model,
				input.configJson,
				ts,
			)
			return {
				id: input.id,
				name: input.name,
				harness: input.harness,
				model: input.model,
				latestVersion: nextVersion,
				archived: archived !== 0,
				configJson: input.configJson,
				createdAt,
				updatedAt: ts,
			}
		})
	}

	const getAgent = (id: string): AgentRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, name, harness, model, latest_version, archived, config_json, created_at, updated_at FROM agents WHERE id = ?",
			id,
		)
		return row === undefined ? null : decodeAgent(row)
	}

	const getAgentVersion = (
		agentId: string,
		version: number,
	): {
		readonly agentId: string
		readonly version: number
		readonly harness: string
		readonly model: string
		readonly configJson: string
		readonly createdAt: number
	} | null => {
		const row = sqlOne(
			sql,
			"SELECT agent_id, version, harness, model, config_json, created_at FROM agent_versions WHERE agent_id = ? AND version = ?",
			agentId,
			version,
		)
		return row === undefined
			? null
			: {
					agentId: rowString(row, "agent_id"),
					version: rowNumber(row, "version"),
					harness: rowString(row, "harness"),
					model: rowString(row, "model"),
					configJson: rowString(row, "config_json"),
					createdAt: rowNumber(row, "created_at"),
				}
	}

	const archiveAgent = (id: string): boolean => {
		if (getAgent(id) === null) {
			return false
		}
		sql.exec("UPDATE agents SET archived = 1, updated_at = ? WHERE id = ?", now(), id)
		return true
	}

	const listAgents = (options?: {
		readonly includeArchived?: boolean
		readonly limit?: number
		readonly cursor?: string
	}): PageResult<AgentRecord> => {
		const limit = clampLimit(options?.limit)
		const cur = decodeCursor(options?.cursor)
		const archivedClause = options?.includeArchived === true ? "1 = 1" : "archived = 0"
		const rows =
			cur === null
				? sqlAll(
						sql,
						`SELECT id, name, harness, model, latest_version, archived, config_json, created_at, updated_at FROM agents WHERE ${archivedClause} ORDER BY created_at DESC, id DESC LIMIT ?`,
						limit + 1,
					)
				: sqlAll(
						sql,
						`SELECT id, name, harness, model, latest_version, archived, config_json, created_at, updated_at FROM agents WHERE ${archivedClause} AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
						cur.createdAt,
						cur.createdAt,
						cur.id,
						limit + 1,
					)
		const hasMore = rows.length > limit
		const items = rows.slice(0, limit).map(decodeAgent)
		const last = items.at(-1)
		return {
			data: items,
			nextCursor: hasMore && last !== undefined ? encodeCursor(last.createdAt, last.id) : null,
		}
	}

	// --- Environments ---
	const putEnvironment = (input: {
		readonly id: string
		readonly name: string
		readonly configJson: string
	}): EnvironmentRecord => {
		const ts = now()
		const existing = sqlOne(
			sql,
			"SELECT created_at, archived FROM environments WHERE id = ?",
			input.id,
		)
		const createdAt = existing === undefined ? ts : rowNumber(existing, "created_at")
		const archived = existing === undefined ? 0 : rowNumber(existing, "archived")
		sql.exec(
			"INSERT INTO environments (id, name, archived, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, config_json = excluded.config_json, updated_at = excluded.updated_at",
			input.id,
			input.name,
			archived,
			input.configJson,
			createdAt,
			ts,
		)
		return {
			id: input.id,
			name: input.name,
			archived: archived !== 0,
			configJson: input.configJson,
			createdAt,
			updatedAt: ts,
		}
	}

	const getEnvironment = (id: string): EnvironmentRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, name, archived, config_json, created_at, updated_at FROM environments WHERE id = ?",
			id,
		)
		return row === undefined ? null : decodeEnvironment(row)
	}

	const listEnvironments = (options?: {
		readonly includeArchived?: boolean
		readonly limit?: number
		readonly cursor?: string
	}): PageResult<EnvironmentRecord> => {
		const limit = clampLimit(options?.limit)
		const cur = decodeCursor(options?.cursor)
		const archivedClause = options?.includeArchived === true ? "1 = 1" : "archived = 0"
		const rows =
			cur === null
				? sqlAll(
						sql,
						`SELECT id, name, archived, config_json, created_at, updated_at FROM environments WHERE ${archivedClause} ORDER BY created_at DESC, id DESC LIMIT ?`,
						limit + 1,
					)
				: sqlAll(
						sql,
						`SELECT id, name, archived, config_json, created_at, updated_at FROM environments WHERE ${archivedClause} AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
						cur.createdAt,
						cur.createdAt,
						cur.id,
						limit + 1,
					)
		const hasMore = rows.length > limit
		const items = rows.slice(0, limit).map(decodeEnvironment)
		const last = items.at(-1)
		return {
			data: items,
			nextCursor: hasMore && last !== undefined ? encodeCursor(last.createdAt, last.id) : null,
		}
	}

	// --- Sessions Existence Index (TenantDO owns existence; SessionDO owns live state) ---
	const createSessionIndex = (input: {
		readonly id: string
		readonly agentId: string
		readonly environmentId: string
		readonly title?: string | null
		readonly reuseKey?: string | null
		readonly metadataJson?: string
	}): SessionIndexRecord => {
		const ts = now()
		sql.exec(
			"INSERT INTO sessions_index (id, agent_id, environment_id, status, turn, title, archived, reuse_key, metadata_json, created_at, updated_at, last_status_sync_at) VALUES (?, ?, ?, 'idle', 0, ?, 0, ?, ?, ?, ?, ?)",
			input.id,
			input.agentId,
			input.environmentId,
			input.title ?? null,
			input.reuseKey ?? null,
			input.metadataJson ?? "{}",
			ts,
			ts,
			ts,
		)
		return {
			id: input.id,
			agentId: input.agentId,
			environmentId: input.environmentId,
			status: "idle",
			turn: 0,
			title: input.title ?? null,
			archived: false,
			reuseKey: input.reuseKey ?? null,
			metadataJson: input.metadataJson ?? "{}",
			createdAt: ts,
			updatedAt: ts,
			lastStatusSyncAt: ts,
		}
	}

	const getSessionIndex = (id: string): SessionIndexRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, agent_id, environment_id, status, turn, title, archived, reuse_key, metadata_json, created_at, updated_at, last_status_sync_at FROM sessions_index WHERE id = ?",
			id,
		)
		return row === undefined ? null : decodeSessionIndex(row)
	}

	const findActiveSessionByReuseKey = (reuseKey: string): SessionIndexRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, agent_id, environment_id, status, turn, title, archived, reuse_key, metadata_json, created_at, updated_at, last_status_sync_at FROM sessions_index WHERE reuse_key = ? AND archived = 0",
			reuseKey,
		)
		return row === undefined ? null : decodeSessionIndex(row)
	}

	const syncSessionStatus = (input: {
		readonly sessionId: string
		readonly status: string
		readonly turn: number
		readonly syncedAt: number
	}): boolean => {
		const existing = sqlOne(
			sql,
			"SELECT last_status_sync_at FROM sessions_index WHERE id = ?",
			input.sessionId,
		)
		if (existing === undefined) {
			return false
		}
		if (rowNumber(existing, "last_status_sync_at") > input.syncedAt) {
			return true
		}
		sql.exec(
			"UPDATE sessions_index SET status = ?, turn = ?, updated_at = ?, last_status_sync_at = ? WHERE id = ?",
			input.status,
			input.turn,
			input.syncedAt,
			input.syncedAt,
			input.sessionId,
		)
		return true
	}

	const archiveSessionIndex = (id: string): boolean => {
		if (getSessionIndex(id) === null) {
			return false
		}
		sql.exec(
			"UPDATE sessions_index SET archived = 1, status = 'terminated', updated_at = ? WHERE id = ?",
			now(),
			id,
		)
		return true
	}

	const deleteSessionIndex = (id: string): boolean => {
		const existed = getSessionIndex(id) !== null
		if (existed) {
			sql.exec("DELETE FROM sessions_index WHERE id = ?", id)
		}
		return existed
	}

	const listSessionsIndex = (options?: {
		readonly agentId?: string
		readonly includeArchived?: boolean
		readonly limit?: number
		readonly cursor?: string
	}): PageResult<SessionIndexRecord> => {
		const limit = clampLimit(options?.limit)
		const cur = decodeCursor(options?.cursor)
		const clauses: Array<string> = []
		const bindings: Array<string | number> = []
		if (options?.includeArchived !== true) {
			clauses.push("archived = 0")
		}
		if (options?.agentId !== undefined) {
			clauses.push("agent_id = ?")
			bindings.push(options.agentId)
		}
		if (cur !== null) {
			clauses.push("(created_at < ? OR (created_at = ? AND id < ?))")
			bindings.push(cur.createdAt, cur.createdAt, cur.id)
		}
		const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`
		const rows = sqlAll(
			sql,
			`SELECT id, agent_id, environment_id, status, turn, title, archived, reuse_key, metadata_json, created_at, updated_at, last_status_sync_at FROM sessions_index ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
			...bindings,
			limit + 1,
		)
		const hasMore = rows.length > limit
		const items = rows.slice(0, limit).map(decodeSessionIndex)
		const last = items.at(-1)
		return {
			data: items,
			nextCursor: hasMore && last !== undefined ? encodeCursor(last.createdAt, last.id) : null,
		}
	}

	// --- Budgets & Idempotent Usage Settlement ---
	const putBudget = (input: {
		readonly id: string
		readonly scopeKind: BudgetRecord["scopeKind"]
		readonly scopeResourceId: string
		readonly metric: BudgetRecord["metric"]
		readonly windowKind: BudgetRecord["windowKind"]
		readonly hardLimit: number
		readonly action: BudgetRecord["action"]
		readonly status?: BudgetRecord["status"]
	}): BudgetRecord => {
		const ts = now()
		const period = periodKeyForWindow(input.windowKind, ts)
		const status = input.status ?? "active"
		sql.exec(
			"INSERT INTO budgets (id, scope_kind, scope_resource_id, metric, window_kind, period_key, period_order, hard_limit, spent_units, action, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET hard_limit = excluded.hard_limit, action = excluded.action, status = excluded.status, updated_at = excluded.updated_at",
			input.id,
			input.scopeKind,
			input.scopeResourceId,
			input.metric,
			input.windowKind,
			period.key,
			period.order,
			input.hardLimit,
			input.action,
			status,
			ts,
			ts,
		)
		const row = sqlOne(
			sql,
			"SELECT id, scope_kind, scope_resource_id, metric, window_kind, period_key, period_order, hard_limit, spent_units, action, status, created_at, updated_at FROM budgets WHERE id = ?",
			input.id,
		)
		if (row === undefined) {
			throw new Error(`Budget ${input.id} missing after insert`)
		}
		return decodeBudget(row)
	}

	const listActiveBudgets = (): ReadonlyArray<BudgetRecord> =>
		sqlAll(
			sql,
			"SELECT id, scope_kind, scope_resource_id, metric, window_kind, period_key, period_order, hard_limit, spent_units, action, status, created_at, updated_at FROM budgets WHERE status = 'active' ORDER BY created_at ASC, id ASC",
		).map(decodeBudget)

	const isBlockedByBudget = (input: {
		readonly agentId: string
		readonly sessionId: string
		readonly nowMs?: number
	}): boolean => {
		const ts = input.nowMs ?? now()
		for (const budget of listActiveBudgets()) {
			if (budget.action !== "block") {
				continue
			}
			const applies =
				budget.scopeKind === "workspace" ||
				(budget.scopeKind === "agent" && budget.scopeResourceId === input.agentId) ||
				(budget.scopeKind === "session" && budget.scopeResourceId === input.sessionId)
			if (!applies) {
				continue
			}
			const period = periodKeyForWindow(budget.windowKind, ts)
			const effectiveSpent =
				budget.windowKind === "lifetime" || budget.periodKey === period.key ? budget.spentUnits : 0
			if (effectiveSpent >= budget.hardLimit) {
				return true
			}
		}
		return false
	}

	const settleUsageBatch = (items: ReadonlyArray<UsageSettlementItem>): UsageSettlementOutcome => {
		if (items.length === 0) {
			return {
				appliedCount: 0,
				deduplicatedCount: 0,
				blockedBudgetIds: [],
				runawayBudgetIds: [],
				sessionsToStop: [],
			}
		}
		return sql.transaction(() => {
			let appliedCount = 0
			let deduplicatedCount = 0
			const blockedBudgetIds = new Set<string>()
			const runawayBudgetIds = new Set<string>()
			const sessionsToStop = new Set<string>()
			const budgets = listActiveBudgets()

			for (const item of items) {
				const already = sqlOne(
					sql,
					"SELECT request_id FROM usage_settled_ids WHERE request_id = ?",
					item.requestId,
				)
				if (already !== undefined) {
					deduplicatedCount += 1
					continue
				}
				sql.exec(
					"INSERT INTO usage_settled_ids (request_id, session_id, settled_at) VALUES (?, ?, ?)",
					item.requestId,
					item.sessionId,
					item.settledAt,
				)
				appliedCount += 1

				const dateKey = dateKeyOf(item.settledAt)
				const totalTokens = item.inputTokens + item.outputTokens
				const cost = item.costMicroUsd ?? 0
				const unpriced = item.costMicroUsd === null ? 1 : 0

				sql.exec(
					"INSERT INTO usage_daily (date_key, agent_id, model, requests, input_tokens, output_tokens, total_tokens, cost_micro_usd, unpriced_requests, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?) ON CONFLICT(date_key, agent_id, model) DO UPDATE SET requests = requests + 1, input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens, total_tokens = total_tokens + excluded.total_tokens, cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd, unpriced_requests = unpriced_requests + excluded.unpriced_requests, updated_at = excluded.updated_at",
					dateKey,
					item.agentId,
					item.model,
					item.inputTokens,
					item.outputTokens,
					totalTokens,
					cost,
					unpriced,
					item.settledAt,
				)
				sql.exec(
					"INSERT INTO usage_session_daily (date_key, session_id, agent_id, requests, total_tokens, cost_micro_usd, unpriced_requests, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?) ON CONFLICT(date_key, session_id) DO UPDATE SET requests = requests + 1, total_tokens = total_tokens + excluded.total_tokens, cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd, unpriced_requests = unpriced_requests + excluded.unpriced_requests, updated_at = excluded.updated_at",
					dateKey,
					item.sessionId,
					item.agentId,
					totalTokens,
					cost,
					unpriced,
					item.settledAt,
				)

				for (const budget of budgets) {
					const applies =
						budget.scopeKind === "workspace" ||
						(budget.scopeKind === "agent" && budget.scopeResourceId === item.agentId) ||
						(budget.scopeKind === "session" && budget.scopeResourceId === item.sessionId)
					if (!applies) {
						continue
					}
					const delta = budget.metric === "total_tokens" ? totalTokens : cost
					if (delta <= 0) {
						continue
					}
					const period = periodKeyForWindow(budget.windowKind, item.settledAt)
					const currentRow = sqlOne(
						sql,
						"SELECT period_key, period_order, spent_units FROM budgets WHERE id = ?",
						budget.id,
					)
					if (currentRow === undefined) {
						continue
					}
					const curOrder = rowNumber(currentRow, "period_order")
					const curKey = rowString(currentRow, "period_key")
					if (budget.windowKind !== "lifetime" && period.order < curOrder) {
						continue
					}
					const nextSpent =
						budget.windowKind === "lifetime" || curKey === period.key
							? rowNumber(currentRow, "spent_units") + delta
							: delta
					sql.exec(
						"UPDATE budgets SET period_key = ?, period_order = ?, spent_units = ?, updated_at = ? WHERE id = ?",
						period.key,
						period.order,
						nextSpent,
						item.settledAt,
						budget.id,
					)
					if (budget.action === "block" && nextSpent >= budget.hardLimit) {
						blockedBudgetIds.add(budget.id)
						const isRunaway =
							budget.hardLimit <= 0
								? nextSpent > 0
								: nextSpent >= budget.hardLimit * RUNAWAY_BUDGET_MULTIPLIER
						if (isRunaway) {
							runawayBudgetIds.add(budget.id)
							// Identify all active sessions covered by this exhausted budget so TenantDO pushes stops.
							const activeRows =
								budget.scopeKind === "session"
									? sqlAll(
											sql,
											"SELECT id FROM sessions_index WHERE id = ? AND archived = 0 AND status = 'running'",
											budget.scopeResourceId,
										)
									: budget.scopeKind === "agent"
										? sqlAll(
												sql,
												"SELECT id FROM sessions_index WHERE agent_id = ? AND archived = 0 AND status = 'running'",
												budget.scopeResourceId,
											)
										: sqlAll(
												sql,
												"SELECT id FROM sessions_index WHERE archived = 0 AND status = 'running'",
											)
							for (const active of activeRows) {
								sessionsToStop.add(rowString(active, "id"))
							}
						}
					}
				}
			}

			return {
				appliedCount,
				deduplicatedCount,
				blockedBudgetIds: [...blockedBudgetIds],
				runawayBudgetIds: [...runawayBudgetIds],
				sessionsToStop: [...sessionsToStop],
			}
		})
	}

	const usageTotals = (): {
		readonly requests: number
		readonly totalTokens: number
		readonly costMicroUsd: number
		readonly unpricedRequests: number
	} => {
		const row = sqlOne(
			sql,
			"SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(total_tokens), 0) AS total_tokens, COALESCE(SUM(cost_micro_usd), 0) AS cost_micro_usd, COALESCE(SUM(unpriced_requests), 0) AS unpriced_requests FROM usage_daily",
		)
		return row === undefined
			? { requests: 0, totalTokens: 0, costMicroUsd: 0, unpricedRequests: 0 }
			: {
					requests: rowNumber(row, "requests"),
					totalTokens: rowNumber(row, "total_tokens"),
					costMicroUsd: rowNumber(row, "cost_micro_usd"),
					unpricedRequests: rowNumber(row, "unpriced_requests"),
				}
	}

	// --- Retention-Capped Audit Events (30 d) ---
	const appendAuditEvent = (input: {
		readonly id: string
		readonly actor: string
		readonly action: string
		readonly resourceKind: string
		readonly resourceId: string
		readonly detailsJson?: string
		readonly createdAt?: number
	}): AuditEventRecord => {
		const ts = input.createdAt ?? now()
		const detailsJson = input.detailsJson ?? "{}"
		sql.exec(
			"INSERT INTO audit_events (id, actor, action, resource_kind, resource_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			input.id,
			input.actor,
			input.action,
			input.resourceKind,
			input.resourceId,
			detailsJson,
			ts,
		)
		const row = sqlOne(
			sql,
			"SELECT seq, id, actor, action, resource_kind, resource_id, details_json, created_at FROM audit_events WHERE id = ?",
			input.id,
		)
		if (row === undefined) {
			throw new Error(`Audit event ${input.id} missing after insert`)
		}
		return decodeAuditEvent(row)
	}

	const listAuditEvents = (options?: {
		readonly limit?: number
		readonly afterSeq?: number
	}): ReadonlyArray<AuditEventRecord> => {
		const limit = clampLimit(options?.limit)
		const rows =
			options?.afterSeq === undefined
				? sqlAll(
						sql,
						"SELECT seq, id, actor, action, resource_kind, resource_id, details_json, created_at FROM audit_events ORDER BY seq DESC LIMIT ?",
						limit,
					)
				: sqlAll(
						sql,
						"SELECT seq, id, actor, action, resource_kind, resource_id, details_json, created_at FROM audit_events WHERE seq < ? ORDER BY seq DESC LIMIT ?",
						options.afterSeq,
						limit,
					)
		return rows.map(decodeAuditEvent)
	}

	const pruneAuditEvents = (nowMs: number = now(), retentionMs = AUDIT_RETENTION_MS): number => {
		const cutoff = nowMs - retentionMs
		const before = sqlOne(
			sql,
			"SELECT COUNT(*) AS count FROM audit_events WHERE created_at < ?",
			cutoff,
		)
		const count = before === undefined ? 0 : rowNumber(before, "count")
		if (count > 0) {
			sql.exec("DELETE FROM audit_events WHERE created_at < ?", cutoff)
		}
		return count
	}

	// --- Metadata tables (files, memory stores, automations, vaults, webhooks, artifacts, erasure) ---
	const putFileMeta = (input: {
		readonly id: string
		readonly filename: string
		readonly contentType: string
		readonly size: number
		readonly sha256: string
		readonly originJson?: string | null
		readonly expiresAt?: number | null
		readonly internal?: boolean
	}) => {
		const ts = now()
		sql.exec(
			"INSERT INTO files_meta (id, filename, content_type, size, sha256, origin_json, expires_at, internal, deleted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT(id) DO UPDATE SET filename = excluded.filename, content_type = excluded.content_type, size = excluded.size, sha256 = excluded.sha256",
			input.id,
			input.filename,
			input.contentType,
			input.size,
			input.sha256,
			input.originJson ?? null,
			input.expiresAt ?? null,
			input.internal === true ? 1 : 0,
			ts,
		)
	}

	const putMemoryStoreMeta = (input: {
		readonly id: string
		readonly name: string
		readonly lineageId: string
		readonly configJson?: string
	}) => {
		const ts = now()
		sql.exec(
			"INSERT INTO memory_stores_meta (id, name, lineage_id, archived, config_json, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, config_json = excluded.config_json, updated_at = excluded.updated_at",
			input.id,
			input.name,
			input.lineageId,
			input.configJson ?? "{}",
			ts,
			ts,
		)
	}

	const putAutomationMeta = (input: {
		readonly id: string
		readonly name: string
		readonly status: string
		readonly configJson: string
	}) => {
		const ts = now()
		sql.exec(
			"INSERT INTO automations_meta (id, name, status, latest_version, archived, config_json, created_at, updated_at) VALUES (?, ?, ?, 1, 0, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, status = excluded.status, latest_version = latest_version + 1, config_json = excluded.config_json, updated_at = excluded.updated_at",
			input.id,
			input.name,
			input.status,
			input.configJson,
			ts,
			ts,
		)
	}

	const putErasureJob = (input: {
		readonly id: string
		readonly status: string
		readonly targetsJson: string
		readonly progressJson: string
		readonly error?: string | null
		readonly completedAt?: number | null
	}) => {
		const ts = now()
		sql.exec(
			"INSERT INTO erasure_jobs (id, status, targets_json, progress_json, error, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, progress_json = excluded.progress_json, error = excluded.error, updated_at = excluded.updated_at, completed_at = excluded.completed_at",
			input.id,
			input.status,
			input.targetsJson,
			input.progressJson,
			input.error ?? null,
			ts,
			ts,
			input.completedAt ?? null,
		)
	}

	return {
		migrationReport,
		ensureTenant,
		ensureDefaultEnvironment,
		createApiKey,
		verifyApiKeyHash,
		revokeApiKey,
		listApiKeys,
		putAgent,
		getAgent,
		getAgentVersion,
		archiveAgent,
		listAgents,
		putEnvironment,
		getEnvironment,
		listEnvironments,
		createSessionIndex,
		getSessionIndex,
		findActiveSessionByReuseKey,
		syncSessionStatus,
		archiveSessionIndex,
		deleteSessionIndex,
		listSessionsIndex,
		putBudget,
		listActiveBudgets,
		isBlockedByBudget,
		settleUsageBatch,
		usageTotals,
		appendAuditEvent,
		listAuditEvents,
		pruneAuditEvents,
		putFileMeta,
		putMemoryStoreMeta,
		putAutomationMeta,
		putErasureJob,
	}
}

export type TenantStore = ReturnType<typeof makeTenantStore>
