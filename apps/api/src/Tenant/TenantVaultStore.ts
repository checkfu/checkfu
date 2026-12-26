import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlBinding, SqlRow } from "../Sqlite/SqlStorage.ts"
import { sameCredentialTypeAndScope, sameStoredAuth } from "./StoredCredentialAuth.ts"
import { addAfterRow, clampPageLimit, nextRowCursor } from "./TenantPages.ts"

const RECEIPT_TIMEOUT_MS = 30_000
const MAX_MCP_EVENT_RECONCILIATIONS = 3

// --- Vault & Credential Types ---

/** Lifecycle status of a tenant credential vault. */
export type TenantVaultStatus = "active" | "archived" | "deleted"
/** Lifecycle status of a credential stored inside a tenant vault. */
type TenantCredentialStatus = "active" | "archived" | "deleted"
/** Secret-custody state machine tracking storage and erasure of a credential's material. */
type TenantCredentialCustody = "storing" | "held" | "erasing" | "erased"

/** Count of vault credentials currently in each active secret-custody state. */
export interface TenantVaultCustodyCounts {
	readonly storing: number
	readonly held: number
	readonly erasing: number
}

/** Persisted credential vault metadata and computed custody summary row. */
export interface TenantVaultRecord {
	readonly id: string
	readonly workspace_id: string
	readonly status: TenantVaultStatus
	readonly display_name: string
	readonly metadata_json: string
	readonly configuration_version: number
	readonly sealed: boolean
	readonly custody: TenantVaultCustodyCounts
	readonly created_at: number
	readonly updated_at: number
	readonly archived_at: number | null
}

/** Cursor-paginated page of tenant credential vault records. */
export interface TenantVaultPage {
	readonly data: ReadonlyArray<TenantVaultRecord>
	readonly next_page: string | null
}

/** Outcome of creating a credential vault with idempotency checks. */
export type TenantVaultCreateResult =
	| { readonly status: "created"; readonly vault: TenantVaultRecord }
	| { readonly status: "idempotent"; readonly vault: TenantVaultRecord }
	| { readonly status: "idempotency_conflict" }
	| { readonly status: "already_exists" }
	| { readonly status: "erasing" }

/** Outcome of updating a credential vault's metadata or sealing configuration. */
export type TenantVaultUpdateResult =
	| { readonly status: "updated"; readonly vault: TenantVaultRecord }
	| { readonly status: "noop"; readonly vault: TenantVaultRecord }
	| { readonly status: "not_found" }
	| { readonly status: "archived" }
	| { readonly status: "configuration_conflict" }

/** Outcome of archiving or ending a credential vault and retiring its active credentials. */
export type TenantVaultEndResult =
	| {
			readonly status: "ended"
			readonly vault: TenantVaultRecord
			readonly retired_credential_ids: ReadonlyArray<string>
	  }
	| {
			readonly status: "noop"
			readonly vault: TenantVaultRecord
			readonly retired_credential_ids: ReadonlyArray<string>
	  }
	| { readonly status: "not_found" }
	| { readonly status: "configuration_conflict" }

/** Persisted credential record belonging to a tenant vault. */
export interface TenantCredentialRecord {
	readonly id: string
	readonly workspace_id: string
	readonly vault_id: string
	readonly status: TenantCredentialStatus
	readonly custody: TenantCredentialCustody
	readonly url_claim: string
	readonly auth_json: string
	readonly display_name: string | null
	readonly metadata_json: string
	readonly created_at: number
	readonly updated_at: number
	readonly archived_at: number | null
}

/** Cursor-paginated page of vault credential records. */
export interface TenantCredentialPage {
	readonly data: ReadonlyArray<TenantCredentialRecord>
	readonly next_page: string | null
}

/** Outcome of creating a credential inside a vault with URL-claim and quota checks. */
export type TenantCredentialCreateResult =
	| { readonly status: "created"; readonly credential: TenantCredentialRecord }
	| { readonly status: "idempotent"; readonly credential: TenantCredentialRecord }
	| { readonly status: "claim_taken"; readonly holder_id: string }
	| { readonly status: "same_service"; readonly credential_ids: ReadonlyArray<string> }
	| { readonly status: "channel_credential"; readonly credential_ids: ReadonlyArray<string> }
	| { readonly status: "idempotency_conflict" }
	| { readonly status: "already_exists" }
	| { readonly status: "vault_not_found" }
	| { readonly status: "vault_archived" }
	| { readonly status: "limit_reached" }

/** The catalog service of a credential, and which of the service's keys or sign-ins it is. */
export interface CredentialCatalogSource {
	readonly service: string
	readonly credential: string
}

/** Which credentials a connect link may replace, besides those of its own service and kind. */
export interface ConnectMatch {
	/** Also one whose service is not known, when its whole stored authorization is the same. */
	readonly same_auth: boolean
	/** Credentials that a chat channel replies with. These are neither replaced nor doubled. */
	readonly channel_credential_ids: ReadonlyArray<string>
}

/** Outcome of updating, rotating, or archiving a vault credential. */
export type TenantCredentialMutationResult =
	| { readonly status: "updated"; readonly credential: TenantCredentialRecord }
	| { readonly status: "noop"; readonly credential: TenantCredentialRecord }
	| { readonly status: "not_found" }
	| { readonly status: "vault_archived" }
	| { readonly status: "credential_archived" }

// --- MCP Event Subscription Types ---

/** Lifecycle state of a durable MCP event subscription registration. */
type TenantMcpEventStatus = "ready" | "requesting" | "active" | "uncertain" | "revoked" | "erased"

/** Remote-unsubscribe cleanup state for a revoked MCP event subscription. */
type TenantMcpEventCleanup = "unclaimed" | "claimed" | "removed" | "uncertain"

/** Stored configuration binding an MCP event subscription to an automation and credential. */
export interface TenantMcpEventConfiguration {
	readonly workspace_id: string
	readonly automation_id: string
	readonly vault_id: string
	readonly credential_id: string
	readonly credential_revision: string
	readonly address: string
	readonly callback_url: string
	readonly event: string
	readonly arguments_json: string
	readonly reconcile_by_subscribe: boolean
}

/** Active remote subscription identifier and lease refresh deadline for an MCP event subscription. */
export interface TenantMcpEventLease {
	readonly remote_id: string
	readonly refresh_before: number
}

/** Persisted state row for an MCP event subscription and its lease/cleanup lifecycle. */
export interface TenantMcpEventSubscriptionRecord {
	readonly id: string
	readonly status: TenantMcpEventStatus
	readonly configuration: TenantMcpEventConfiguration | null
	readonly attempt: number
	readonly settle_by: number
	readonly reconciliations: number
	readonly lease: TenantMcpEventLease | null
	readonly cleanup: TenantMcpEventCleanup
	readonly cleanup_settle_by: number
	readonly created_at: number
	readonly updated_at: number
}

/** Authorization and deduplication outcome for an incoming MCP event callback delivery. */
export type TenantMcpEventAuthorizeResult =
	| {
			readonly status: "authorized"
			readonly workspace_id: string
			readonly automation_id: string
			readonly event_id: string
			readonly delivery_digest: string
	  }
	| { readonly status: "missing" }
	| { readonly status: "conflict" }

const decodeVaultStatus = (raw: string): TenantVaultStatus =>
	raw === "archived" || raw === "deleted" ? raw : "active"

const decodeCredentialStatus = (raw: string): TenantCredentialStatus =>
	raw === "archived" || raw === "deleted" ? raw : "active"

const decodeCredentialCustody = (raw: string): TenantCredentialCustody =>
	raw === "held" || raw === "erasing" || raw === "erased" ? raw : "storing"

const decodeMcpStatus = (raw: string): TenantMcpEventStatus =>
	raw === "requesting" ||
	raw === "active" ||
	raw === "uncertain" ||
	raw === "revoked" ||
	raw === "erased"
		? raw
		: "ready"

const decodeMcpCleanup = (raw: string): TenantMcpEventCleanup =>
	raw === "claimed" || raw === "removed" || raw === "uncertain" ? raw : "unclaimed"

const decodeCredentialRow = (row: SqlRow): TenantCredentialRecord => ({
	id: rowString(row, "id"),
	workspace_id: rowString(row, "workspace_id"),
	vault_id: rowString(row, "vault_id"),
	status: decodeCredentialStatus(rowString(row, "status")),
	custody: decodeCredentialCustody(rowString(row, "custody")),
	url_claim: rowString(row, "url_claim"),
	auth_json: rowString(row, "auth_json"),
	display_name: rowNullableString(row, "display_name"),
	metadata_json: rowString(row, "metadata_json"),
	created_at: rowNumber(row, "created_at"),
	updated_at: rowNumber(row, "updated_at"),
	archived_at: rowNullableNumber(row, "archived_at"),
})

const decodeMcpSubscriptionRow = (row: SqlRow): TenantMcpEventSubscriptionRecord => {
	const status = decodeMcpStatus(rowString(row, "status"))
	const leaseRemoteId = rowNullableString(row, "lease_remote_id")
	const leaseRefreshBefore = rowNullableNumber(row, "lease_refresh_before")
	const configuration: TenantMcpEventConfiguration | null =
		status === "erased"
			? null
			: {
					workspace_id: rowString(row, "workspace_id"),
					automation_id: rowString(row, "automation_id"),
					vault_id: rowString(row, "vault_id"),
					credential_id: rowString(row, "credential_id"),
					credential_revision: rowString(row, "credential_revision"),
					address: rowString(row, "address"),
					callback_url: rowString(row, "callback_url"),
					event: rowString(row, "event"),
					arguments_json: rowString(row, "arguments_json"),
					reconcile_by_subscribe: rowNumber(row, "reconcile_by_subscribe") !== 0,
				}
	return {
		id: rowString(row, "id"),
		status,
		configuration,
		attempt: rowNumber(row, "attempt"),
		settle_by: rowNumber(row, "settle_by"),
		reconciliations: rowNumber(row, "reconciliations"),
		lease:
			status === "erased" || leaseRemoteId === null || leaseRefreshBefore === null
				? null
				: { remote_id: leaseRemoteId, refresh_before: leaseRefreshBefore },
		cleanup: decodeMcpCleanup(rowString(row, "cleanup")),
		cleanup_settle_by: rowNumber(row, "cleanup_settle_by"),
		created_at: rowNumber(row, "created_at"),
		updated_at: rowNumber(row, "updated_at"),
	}
}

const mayRequestMcpLease = (sub: TenantMcpEventSubscriptionRecord): boolean =>
	sub.status === "ready" ||
	sub.status === "active" ||
	(sub.status === "uncertain" &&
		sub.configuration?.reconcile_by_subscribe === true &&
		sub.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS)

/** Creates the SQLite store managing tenant vaults, credentials, custody receipts, and MCP subscriptions. */
export const makeTenantVaultStore = (sql: DoSql, now: () => number = Date.now) => {
	// --- Custody counter calculation (exact SQLite aggregation) ---
	const custodyCountsForVault = (vaultId: string): TenantVaultCustodyCounts => {
		const rows = sqlAll(
			sql,
			"SELECT custody, status, COUNT(*) AS cnt FROM vault_credentials WHERE vault_id = ? GROUP BY custody, status",
			vaultId,
		)
		let storing = 0
		let held = 0
		let erasing = 0
		for (const row of rows) {
			const custody = rowString(row, "custody")
			const status = rowString(row, "status")
			const count = rowNumber(row, "cnt")
			if (status === "active" && custody === "storing") {
				storing += count
			} else if (status === "active" && custody === "held") {
				held += count
			} else if (custody === "erasing") {
				erasing += count
			}
		}
		return { storing, held, erasing }
	}

	const decodeVaultRow = (row: SqlRow): TenantVaultRecord => {
		const id = rowString(row, "id")
		return {
			id,
			workspace_id: rowString(row, "workspace_id"),
			status: decodeVaultStatus(rowString(row, "status")),
			display_name: rowString(row, "display_name"),
			metadata_json: rowString(row, "metadata_json"),
			configuration_version: rowNumber(row, "configuration_version"),
			sealed: rowNumber(row, "sealed") !== 0,
			custody: custodyCountsForVault(id),
			created_at: rowNumber(row, "created_at"),
			updated_at: rowNumber(row, "updated_at"),
			archived_at: rowNullableNumber(row, "archived_at"),
		}
	}

	// --- Directories (stored on default directory TenantDO) ---
	const registerVaultDirectory = (vaultId: string, workspaceId: string): void => {
		sql.exec(
			"INSERT INTO vault_directory (vault_id, workspace_id) VALUES (?, ?) ON CONFLICT(vault_id) DO UPDATE SET workspace_id = excluded.workspace_id",
			vaultId,
			workspaceId,
		)
	}

	const lookupVaultWorkspace = (vaultId: string): string | null => {
		const row = sqlOne(sql, "SELECT workspace_id FROM vault_directory WHERE vault_id = ?", vaultId)
		return row === undefined ? null : rowString(row, "workspace_id")
	}

	const registerMcpEventSubscriptionDirectory = (
		subscriptionId: string,
		workspaceId: string,
	): void => {
		sql.exec(
			"INSERT INTO mcp_event_subscription_directory (subscription_id, workspace_id) VALUES (?, ?) ON CONFLICT(subscription_id) DO UPDATE SET workspace_id = excluded.workspace_id",
			subscriptionId,
			workspaceId,
		)
	}

	const lookupMcpEventSubscriptionWorkspace = (subscriptionId: string): string | null => {
		const row = sqlOne(
			sql,
			"SELECT workspace_id FROM mcp_event_subscription_directory WHERE subscription_id = ?",
			subscriptionId,
		)
		return row === undefined ? null : rowString(row, "workspace_id")
	}

	// --- Vaults ---
	const getVault = (id: string): TenantVaultRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, workspace_id, status, display_name, metadata_json, configuration_version, sealed, created_at, updated_at, archived_at FROM vaults WHERE id = ?",
			id,
		)
		return row === undefined ? null : decodeVaultRow(row)
	}

	const insertVault = (
		input: {
			readonly id: string
			readonly workspace_id: string
			readonly display_name: string
			readonly metadata_json: string
		},
		ts: number,
	): void => {
		sql.exec(
			"INSERT INTO vaults (id, workspace_id, status, display_name, metadata_json, configuration_version, sealed, created_at, updated_at, archived_at) VALUES (?, ?, 'active', ?, ?, 0, 0, ?, ?, NULL)",
			input.id,
			input.workspace_id,
			input.display_name,
			input.metadata_json,
			ts,
			ts,
		)
	}

	const isErasing = (workspaceId: string): boolean =>
		sqlOne(sql, "SELECT 1 FROM workspace_byte_erasure WHERE workspace_id = ?", workspaceId) !==
		undefined

	const createVault = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly display_name: string
		readonly metadata_json: string
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
		readonly now_ms?: number
	}): TenantVaultCreateResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			if (isErasing(input.workspace_id)) {
				return { status: "erasing" as const }
			}
			if (input.idempotency_key_hash !== undefined) {
				const scope = `vault:create:${input.workspace_id}`
				const existingKey = sqlOne(
					sql,
					"SELECT fingerprint, resource_id FROM idempotency_keys WHERE scope = ? AND key_hash = ?",
					scope,
					input.idempotency_key_hash,
				)
				if (existingKey !== undefined) {
					const storedFp = rowString(existingKey, "fingerprint")
					if (storedFp !== (input.idempotency_fingerprint ?? "")) {
						return { status: "idempotency_conflict" as const }
					}
					const existingVault = getVault(rowString(existingKey, "resource_id"))
					if (existingVault !== null) {
						return { status: "idempotent" as const, vault: existingVault }
					}
					return { status: "already_exists" as const }
				}
			}
			const existing = getVault(input.id)
			if (existing !== null) {
				return { status: "already_exists" as const }
			}
			insertVault(input, ts)
			if (input.idempotency_key_hash !== undefined) {
				sql.exec(
					"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES (?, ?, ?, ?, '{}', ?)",
					`vault:create:${input.workspace_id}`,
					input.idempotency_key_hash,
					input.idempotency_fingerprint ?? "",
					input.id,
					ts,
				)
			}
			const vault = getVault(input.id)
			if (vault === null) {
				throw new Error(`Vault ${input.id} missing after insert`)
			}
			return { status: "created" as const, vault }
		})
	}

	const updateVault = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly expected_configuration_version?: number
		readonly display_name?: string
		readonly metadata_json?: string
		readonly now_ms?: number
	}): TenantVaultUpdateResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const existing = getVault(input.id)
			if (
				existing === null ||
				existing.status === "deleted" ||
				existing.workspace_id !== input.workspace_id
			) {
				return { status: "not_found" as const }
			}
			if (existing.status !== "active") {
				return { status: "archived" as const }
			}
			if (
				input.expected_configuration_version !== undefined &&
				input.expected_configuration_version !== existing.configuration_version
			) {
				return { status: "configuration_conflict" as const }
			}
			const nextName = input.display_name ?? existing.display_name
			const nextMetadata = input.metadata_json ?? existing.metadata_json
			if (nextName === existing.display_name && nextMetadata === existing.metadata_json) {
				return { status: "noop" as const, vault: existing }
			}
			sql.exec(
				"UPDATE vaults SET display_name = ?, metadata_json = ?, configuration_version = configuration_version + 1, updated_at = ? WHERE id = ?",
				nextName,
				nextMetadata,
				ts,
				input.id,
			)
			const updated = getVault(input.id)
			if (updated === null) {
				return { status: "not_found" as const }
			}
			return { status: "updated" as const, vault: updated }
		})
	}

	const archiveVault = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly expected_configuration_version?: number
		readonly now_ms?: number
	}): TenantVaultEndResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const existing = getVault(input.id)
			if (
				existing === null ||
				existing.status === "deleted" ||
				existing.workspace_id !== input.workspace_id
			) {
				return { status: "not_found" as const }
			}
			if (existing.status === "archived") {
				return { status: "noop" as const, vault: existing, retired_credential_ids: [] }
			}
			if (
				input.expected_configuration_version !== undefined &&
				input.expected_configuration_version !== existing.configuration_version
			) {
				return { status: "configuration_conflict" as const }
			}
			const activeCreds = sqlAll(
				sql,
				"SELECT id FROM vault_credentials WHERE vault_id = ? AND status = 'active'",
				input.id,
			).map((r) => rowString(r, "id"))
			sql.exec(
				"UPDATE vaults SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?",
				ts,
				ts,
				input.id,
			)
			sql.exec(
				"UPDATE vault_credentials SET status = 'archived', custody = CASE WHEN custody IN ('storing', 'held') THEN 'erasing' ELSE custody END, archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE vault_id = ? AND status = 'active'",
				ts,
				ts,
				input.id,
			)
			const updated = getVault(input.id)
			if (updated === null) {
				return { status: "not_found" as const }
			}
			return {
				status: "ended" as const,
				vault: updated,
				retired_credential_ids: activeCreds,
			}
		})
	}

	const deleteVault = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly now_ms?: number
	}): TenantVaultEndResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const existing = getVault(input.id)
			if (existing === null || existing.workspace_id !== input.workspace_id) {
				return { status: "not_found" as const }
			}
			if (existing.status === "deleted") {
				return { status: "noop" as const, vault: existing, retired_credential_ids: [] }
			}
			const liveCreds = sqlAll(
				sql,
				"SELECT id FROM vault_credentials WHERE vault_id = ? AND status IN ('active', 'archived')",
				input.id,
			).map((r) => rowString(r, "id"))
			sql.exec("UPDATE vaults SET status = 'deleted', updated_at = ? WHERE id = ?", ts, input.id)
			sql.exec(
				"UPDATE vault_credentials SET status = 'deleted', custody = CASE WHEN custody IN ('storing', 'held') THEN 'erasing' ELSE custody END, updated_at = ? WHERE vault_id = ? AND status IN ('active', 'archived')",
				ts,
				input.id,
			)
			const updated = getVault(input.id)
			if (updated === null) {
				return { status: "not_found" as const }
			}
			return {
				status: "ended" as const,
				vault: updated,
				retired_credential_ids: liveCreds,
			}
		})
	}

	const confirmVaultSealed = (id: string, nowMs?: number): TenantVaultRecord | null => {
		const ts = nowMs ?? now()
		return sql.transaction(() => {
			const existing = getVault(id)
			if (existing === null || existing.status === "active") {
				return existing
			}
			sql.exec("UPDATE vaults SET sealed = 1 WHERE id = ?", id)
			sql.exec(
				"UPDATE vault_credentials SET custody = 'erased', updated_at = ? WHERE vault_id = ? AND custody = 'erasing'",
				ts,
				id,
			)
			return getVault(id)
		})
	}

	const listVaults = (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly page?: string
	}): TenantVaultPage => {
		const limit = clampPageLimit(options.limit)
		const order = options.order ?? "desc"
		const clauses: Array<string> = ["workspace_id = ?"]
		const bindings: Array<SqlBinding> = [options.workspace_id]
		if (options.include_archived === true) {
			clauses.push("status IN ('active', 'archived')")
		} else {
			clauses.push("status = 'active'")
		}
		addAfterRow(clauses, bindings, order, options.page)
		const dir = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT rowid, id, workspace_id, status, display_name, metadata_json, configuration_version, sealed, created_at, updated_at, archived_at FROM vaults WHERE ${clauses.join(" AND ")} ORDER BY created_at ${dir}, rowid ${dir} LIMIT ?`,
			...bindings,
		)
		return {
			data: rows.slice(0, limit).map(decodeVaultRow),
			next_page: nextRowCursor(rows, limit, "rowid"),
		}
	}

	const listPendingVaultSeals = (): ReadonlyArray<TenantVaultRecord> =>
		sqlAll(
			sql,
			"SELECT id, workspace_id, status, display_name, metadata_json, configuration_version, sealed, created_at, updated_at, archived_at FROM vaults WHERE status IN ('archived', 'deleted') AND sealed = 0",
		).map(decodeVaultRow)

	// --- Credentials ---
	const getCredential = (id: string): TenantCredentialRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, workspace_id, vault_id, status, custody, url_claim, auth_json, display_name, metadata_json, created_at, updated_at, archived_at FROM vault_credentials WHERE id = ?",
			id,
		)
		return row === undefined ? null : decodeCredentialRow(row)
	}

	const getActiveCredentialByUrlClaim = (urlClaim: string): TenantCredentialRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, workspace_id, vault_id, status, custody, url_claim, auth_json, display_name, metadata_json, created_at, updated_at, archived_at FROM vault_credentials WHERE url_claim = ? AND status = 'active'",
			urlClaim,
		)
		return row === undefined ? null : decodeCredentialRow(row)
	}

	const listActiveCredentialsInVault = (vaultId: string): ReadonlyArray<TenantCredentialRecord> =>
		sqlAll(
			sql,
			"SELECT id, workspace_id, vault_id, status, custody, url_claim, auth_json, display_name, metadata_json, created_at, updated_at, archived_at FROM vault_credentials WHERE vault_id = ? AND status = 'active' ORDER BY created_at DESC, id DESC",
			vaultId,
		).map(decodeCredentialRow)

	const createCredential = (input: {
		readonly id: string
		readonly workspace_id: string
		readonly vault_id: string
		readonly auth_json: string
		readonly display_name: string | null
		readonly url_claim: string
		readonly metadata_json: string
		readonly max_credentials: number
		/** The catalog service, and its kind of key or sign-in, that the credential is for. */
		readonly catalog?: CredentialCatalogSource
		/** Creates nothing while the vault holds a credential that this one would replace. */
		readonly connect?: ConnectMatch
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
		readonly now_ms?: number
	}): TenantCredentialCreateResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			if (input.idempotency_key_hash !== undefined) {
				const scope = `vault_credential:create:${input.vault_id}`
				const existingKey = sqlOne(
					sql,
					"SELECT fingerprint, resource_id FROM idempotency_keys WHERE scope = ? AND key_hash = ?",
					scope,
					input.idempotency_key_hash,
				)
				if (existingKey !== undefined) {
					const storedFp = rowString(existingKey, "fingerprint")
					if (storedFp !== (input.idempotency_fingerprint ?? "")) {
						return { status: "idempotency_conflict" as const }
					}
					const existingCred = getCredential(rowString(existingKey, "resource_id"))
					if (existingCred !== null) {
						return { status: "idempotent" as const, credential: existingCred }
					}
					return { status: "already_exists" as const }
				}
			}
			const vault = getVault(input.vault_id)
			if (
				vault === null ||
				vault.status === "deleted" ||
				vault.workspace_id !== input.workspace_id
			) {
				return { status: "vault_not_found" as const }
			}
			if (vault.status !== "active") {
				return { status: "vault_archived" as const }
			}
			const existingCred = getCredential(input.id)
			if (existingCred !== null) {
				return { status: "already_exists" as const }
			}
			if (input.connect !== undefined) {
				const { same_auth, channel_credential_ids } = input.connect
				const held = sqlAll(
					sql,
					"SELECT id, auth_json, catalog_service, catalog_credential FROM vault_credentials WHERE vault_id = ? AND status = 'active' ORDER BY created_at DESC, id DESC",
					input.vault_id,
				)
					.map((row) => ({
						id: rowString(row, "id"),
						auth_json: rowString(row, "auth_json"),
						service: rowNullableString(row, "catalog_service"),
						credential: rowNullableString(row, "catalog_credential"),
					}))
					.filter(
						({ auth_json, service, credential }) =>
							sameCredentialTypeAndScope(auth_json, input.auth_json) &&
							(service === null ||
								(service === input.catalog?.service && credential === input.catalog.credential)),
					)
				const channel = held.filter(({ id }) => channel_credential_ids.includes(id))
				if (channel.length > 0) {
					return {
						status: "channel_credential" as const,
						credential_ids: channel.map(({ id }) => id),
					}
				}
				const replaced = held.filter(
					({ auth_json, service }) =>
						service !== null || (same_auth && sameStoredAuth(auth_json, input.auth_json)),
				)
				if (replaced.length > 0) {
					return { status: "same_service" as const, credential_ids: replaced.map(({ id }) => id) }
				}
			}
			const activeCount = vault.custody.storing + vault.custody.held
			if (activeCount >= input.max_credentials) {
				return { status: "limit_reached" as const }
			}
			const claimHolder = sqlOne(
				sql,
				"SELECT id FROM vault_credentials WHERE url_claim = ? AND status = 'active'",
				input.url_claim,
			)
			if (claimHolder !== undefined) {
				return { status: "claim_taken" as const, holder_id: rowString(claimHolder, "id") }
			}
			sql.exec(
				"INSERT INTO vault_credentials (id, workspace_id, vault_id, status, custody, url_claim, auth_json, display_name, metadata_json, created_at, updated_at, archived_at, catalog_service, catalog_credential) VALUES (?, ?, ?, 'active', 'storing', ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
				input.id,
				input.workspace_id,
				input.vault_id,
				input.url_claim,
				input.auth_json,
				input.display_name,
				input.metadata_json,
				ts,
				ts,
				input.catalog?.service ?? null,
				input.catalog?.credential ?? null,
			)
			if (input.idempotency_key_hash !== undefined) {
				sql.exec(
					"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES (?, ?, ?, ?, '{}', ?)",
					`vault_credential:create:${input.vault_id}`,
					input.idempotency_key_hash,
					input.idempotency_fingerprint ?? "",
					input.id,
					ts,
				)
			}
			const cred = getCredential(input.id)
			if (cred === null) {
				throw new Error(`Credential ${input.id} missing after insert`)
			}
			return { status: "created" as const, credential: cred }
		})
	}

	const confirmCredentialStored = (input: {
		readonly vault_id: string
		readonly credential_id: string
	}): TenantCredentialRecord | null =>
		sql.transaction(() => {
			const vault = getVault(input.vault_id)
			const cred = getCredential(input.credential_id)
			if (
				vault === null ||
				cred === null ||
				cred.vault_id !== input.vault_id ||
				vault.status !== "active" ||
				cred.status !== "active"
			) {
				return cred
			}
			if (cred.custody === "storing") {
				sql.exec(
					"UPDATE vault_credentials SET custody = 'held' WHERE id = ? AND status = 'active' AND custody = 'storing'",
					input.credential_id,
				)
			}
			return getCredential(input.credential_id)
		})

	const rotateCredential = (input: {
		readonly vault_id: string
		readonly credential_id: string
		readonly auth_json?: string
		readonly catalog?: CredentialCatalogSource
		readonly now_ms?: number
	}): TenantCredentialMutationResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const vault = getVault(input.vault_id)
			if (vault === null || vault.status === "deleted") {
				return { status: "not_found" as const }
			}
			if (vault.status !== "active") {
				return { status: "vault_archived" as const }
			}
			const cred = getCredential(input.credential_id)
			if (cred === null || cred.status === "deleted" || cred.vault_id !== input.vault_id) {
				return { status: "not_found" as const }
			}
			if (cred.status !== "active") {
				return { status: "credential_archived" as const }
			}
			sql.exec(
				"UPDATE vault_credentials SET auth_json = ?, catalog_service = COALESCE(?, catalog_service), catalog_credential = COALESCE(?, catalog_credential), updated_at = ? WHERE id = ?",
				input.auth_json ?? cred.auth_json,
				input.catalog?.service ?? null,
				input.catalog?.credential ?? null,
				ts,
				input.credential_id,
			)
			const updated = getCredential(input.credential_id)
			return updated === null
				? { status: "not_found" as const }
				: { status: "updated" as const, credential: updated }
		})
	}

	const updateCredential = (input: {
		readonly vault_id: string
		readonly credential_id: string
		readonly display_name?: string | null
		readonly metadata_json?: string
		readonly now_ms?: number
	}): TenantCredentialMutationResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const vault = getVault(input.vault_id)
			if (vault === null || vault.status === "deleted") {
				return { status: "not_found" as const }
			}
			if (vault.status !== "active") {
				return { status: "vault_archived" as const }
			}
			const cred = getCredential(input.credential_id)
			if (cred === null || cred.status === "deleted" || cred.vault_id !== input.vault_id) {
				return { status: "not_found" as const }
			}
			if (cred.status !== "active") {
				return { status: "credential_archived" as const }
			}
			const nextName = input.display_name === undefined ? cred.display_name : input.display_name
			const nextMeta = input.metadata_json === undefined ? cred.metadata_json : input.metadata_json
			if (nextName === cred.display_name && nextMeta === cred.metadata_json) {
				return { status: "noop" as const, credential: cred }
			}
			sql.exec(
				"UPDATE vault_credentials SET display_name = ?, metadata_json = ?, updated_at = ? WHERE id = ?",
				nextName,
				nextMeta,
				ts,
				input.credential_id,
			)
			const updated = getCredential(input.credential_id)
			return updated === null
				? { status: "not_found" as const }
				: { status: "updated" as const, credential: updated }
		})
	}

	const archiveCredential = (input: {
		readonly vault_id: string
		readonly credential_id: string
		readonly now_ms?: number
	}): TenantCredentialMutationResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const vault = getVault(input.vault_id)
			if (vault === null || vault.status === "deleted") {
				return { status: "not_found" as const }
			}
			const cred = getCredential(input.credential_id)
			if (cred === null || cred.status === "deleted" || cred.vault_id !== input.vault_id) {
				return { status: "not_found" as const }
			}
			if (cred.status === "archived") {
				return { status: "noop" as const, credential: cred }
			}
			sql.exec(
				"UPDATE vault_credentials SET status = 'archived', custody = CASE WHEN custody IN ('storing', 'held') THEN 'erasing' ELSE custody END, archived_at = ?, updated_at = ? WHERE id = ?",
				ts,
				ts,
				input.credential_id,
			)
			const updated = getCredential(input.credential_id)
			return updated === null
				? { status: "not_found" as const }
				: { status: "updated" as const, credential: updated }
		})
	}

	const deleteCredential = (input: {
		readonly vault_id: string
		readonly credential_id: string
		readonly now_ms?: number
	}): TenantCredentialMutationResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const vault = getVault(input.vault_id)
			if (vault === null) {
				return { status: "not_found" as const }
			}
			const cred = getCredential(input.credential_id)
			if (cred === null || cred.vault_id !== input.vault_id) {
				return { status: "not_found" as const }
			}
			if (cred.status === "deleted") {
				return { status: "noop" as const, credential: cred }
			}
			sql.exec(
				"UPDATE vault_credentials SET status = 'deleted', custody = CASE WHEN custody IN ('storing', 'held') THEN 'erasing' ELSE custody END, updated_at = ? WHERE id = ?",
				ts,
				input.credential_id,
			)
			const updated = getCredential(input.credential_id)
			return updated === null
				? { status: "not_found" as const }
				: { status: "updated" as const, credential: updated }
		})
	}

	const confirmCredentialErased = (input: {
		readonly vault_id: string
		readonly credential_id: string
		readonly now_ms?: number
	}): TenantCredentialRecord | null => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const cred = getCredential(input.credential_id)
			if (cred === null || cred.vault_id !== input.vault_id) {
				return cred
			}
			if (cred.custody === "erasing") {
				sql.exec(
					"UPDATE vault_credentials SET custody = 'erased', updated_at = ? WHERE id = ? AND custody = 'erasing'",
					ts,
					input.credential_id,
				)
			}
			return getCredential(input.credential_id)
		})
	}

	const listCredentials = (options: {
		readonly workspace_id: string
		readonly vault_id: string
		readonly include_archived?: boolean
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly page?: string
	}): TenantCredentialPage => {
		const limit = clampPageLimit(options.limit)
		const order = options.order ?? "desc"
		const clauses: Array<string> = ["workspace_id = ?", "vault_id = ?"]
		const bindings: Array<SqlBinding> = [options.workspace_id, options.vault_id]
		if (options.include_archived === true) {
			clauses.push("status IN ('active', 'archived')")
		} else {
			clauses.push("status = 'active'")
		}
		addAfterRow(clauses, bindings, order, options.page)
		const dir = order === "asc" ? "ASC" : "DESC"
		bindings.push(limit + 1)
		const rows = sqlAll(
			sql,
			`SELECT rowid, id, workspace_id, vault_id, status, custody, url_claim, auth_json, display_name, metadata_json, created_at, updated_at, archived_at FROM vault_credentials WHERE ${clauses.join(" AND ")} ORDER BY created_at ${dir}, rowid ${dir} LIMIT ?`,
			...bindings,
		)
		return {
			data: rows.slice(0, limit).map(decodeCredentialRow),
			next_page: nextRowCursor(rows, limit, "rowid"),
		}
	}

	// --- MCP Event Subscriptions ---
	const getMcpEventSubscription = (id: string): TenantMcpEventSubscriptionRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT id, workspace_id, automation_id, vault_id, credential_id, credential_revision, address, callback_url, event, arguments_json, reconcile_by_subscribe, status, attempt, settle_by, reconciliations, lease_remote_id, lease_refresh_before, cleanup, cleanup_settle_by, created_at, updated_at FROM mcp_event_subscriptions WHERE id = ?",
			id,
		)
		return row === undefined ? null : decodeMcpSubscriptionRow(row)
	}

	const configureMcpEventSubscription = (input: {
		readonly id: string
		readonly configuration: TenantMcpEventConfiguration
		readonly now_ms?: number
	}): {
		readonly configured: boolean
		/** Null when the workspace is being erased, which takes no new subscription. */
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	} => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const cfg = input.configuration
			if (isErasing(cfg.workspace_id)) {
				return { configured: false, subscription: null }
			}
			const existing = getMcpEventSubscription(input.id)
			if (existing !== null) {
				return { configured: false, subscription: existing }
			}
			sql.exec(
				"INSERT INTO mcp_event_subscriptions (id, workspace_id, automation_id, vault_id, credential_id, credential_revision, address, callback_url, event, arguments_json, reconcile_by_subscribe, status, attempt, settle_by, reconciliations, lease_remote_id, lease_refresh_before, cleanup, cleanup_settle_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', 0, 0, 0, NULL, NULL, 'unclaimed', 0, ?, ?)",
				input.id,
				cfg.workspace_id,
				cfg.automation_id,
				cfg.vault_id,
				cfg.credential_id,
				cfg.credential_revision,
				cfg.address,
				cfg.callback_url,
				cfg.event,
				cfg.arguments_json,
				cfg.reconcile_by_subscribe ? 1 : 0,
				ts,
				ts,
			)
			const created = getMcpEventSubscription(input.id)
			if (created === null) {
				throw new Error(`MCP event subscription ${input.id} missing after insert`)
			}
			return { configured: true, subscription: created }
		})
	}

	const listMcpEventSubscriptions = (options: {
		readonly workspace_id: string
		readonly automation_id?: string
	}): ReadonlyArray<TenantMcpEventSubscriptionRecord> => {
		const rows =
			options.automation_id === undefined
				? sqlAll(
						sql,
						"SELECT id, workspace_id, automation_id, vault_id, credential_id, credential_revision, address, callback_url, event, arguments_json, reconcile_by_subscribe, status, attempt, settle_by, reconciliations, lease_remote_id, lease_refresh_before, cleanup, cleanup_settle_by, created_at, updated_at FROM mcp_event_subscriptions WHERE workspace_id = ? AND status != 'erased' ORDER BY created_at DESC, id DESC",
						options.workspace_id,
					)
				: sqlAll(
						sql,
						"SELECT id, workspace_id, automation_id, vault_id, credential_id, credential_revision, address, callback_url, event, arguments_json, reconcile_by_subscribe, status, attempt, settle_by, reconciliations, lease_remote_id, lease_refresh_before, cleanup, cleanup_settle_by, created_at, updated_at FROM mcp_event_subscriptions WHERE workspace_id = ? AND automation_id = ? AND status != 'erased' ORDER BY created_at DESC, id DESC",
						options.workspace_id,
						options.automation_id,
					)
		return rows.map(decodeMcpSubscriptionRow)
	}

	const claimMcpEventLease = (input: {
		readonly id: string
		readonly expected_attempt: number
		readonly now_ms?: number
	}): {
		readonly claimed: boolean
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	} => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const current = getMcpEventSubscription(input.id)
			if (
				current === null ||
				current.attempt !== input.expected_attempt ||
				!mayRequestMcpLease(current)
			) {
				return { claimed: false, subscription: current }
			}
			const nextAttempt = current.attempt + 1
			const nextReconciliations = current.reconciliations + (current.status === "uncertain" ? 1 : 0)
			const settleBy = ts + RECEIPT_TIMEOUT_MS
			sql.exec(
				"UPDATE mcp_event_subscriptions SET status = 'requesting', attempt = ?, settle_by = ?, reconciliations = ?, updated_at = ? WHERE id = ?",
				nextAttempt,
				settleBy,
				nextReconciliations,
				ts,
				input.id,
			)
			return { claimed: true, subscription: getMcpEventSubscription(input.id) }
		})
	}

	const settleMcpEventLease = (input: {
		readonly id: string
		readonly attempt: number
		readonly lease: TenantMcpEventLease | null
		readonly now_ms?: number
	}): {
		readonly outcome: "noop" | "confirmed" | "uncertain" | "revoked_located"
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	} => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const current = getMcpEventSubscription(input.id)
			if (current === null || current.attempt !== input.attempt || current.attempt === 0) {
				return { outcome: "noop" as const, subscription: current }
			}
			const { lease } = input
			if (current.status === "revoked") {
				if (
					current.cleanup === "unclaimed" &&
					lease !== null &&
					(current.lease === null ||
						(current.settle_by !== 0 && current.lease.remote_id === lease.remote_id))
				) {
					sql.exec(
						"UPDATE mcp_event_subscriptions SET lease_remote_id = ?, lease_refresh_before = ?, settle_by = 0, updated_at = ? WHERE id = ?",
						lease.remote_id,
						lease.refresh_before,
						ts,
						input.id,
					)
					return {
						outcome: "revoked_located" as const,
						subscription: getMcpEventSubscription(input.id),
					}
				}
				return { outcome: "noop" as const, subscription: current }
			}
			if (current.status !== "requesting" && current.status !== "uncertain") {
				return { outcome: "noop" as const, subscription: current }
			}
			if (
				lease === null ||
				lease.refresh_before <= ts ||
				(current.lease !== null &&
					(lease.remote_id !== current.lease.remote_id ||
						lease.refresh_before <= current.lease.refresh_before))
			) {
				sql.exec(
					"UPDATE mcp_event_subscriptions SET status = 'uncertain', settle_by = 0, updated_at = ? WHERE id = ?",
					ts,
					input.id,
				)
				return { outcome: "uncertain" as const, subscription: getMcpEventSubscription(input.id) }
			}
			sql.exec(
				"UPDATE mcp_event_subscriptions SET status = 'active', lease_remote_id = ?, lease_refresh_before = ?, settle_by = 0, reconciliations = 0, updated_at = ? WHERE id = ?",
				lease.remote_id,
				lease.refresh_before,
				ts,
				input.id,
			)
			return { outcome: "confirmed" as const, subscription: getMcpEventSubscription(input.id) }
		})
	}

	const expireMcpEventLease = (input: {
		readonly id: string
		readonly attempt: number
		readonly now_ms?: number
	}): {
		readonly outcome: "noop" | "uncertain" | "revoked_elapsed"
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	} => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const current = getMcpEventSubscription(input.id)
			if (
				current === null ||
				current.attempt !== input.attempt ||
				current.settle_by === 0 ||
				current.settle_by > ts
			) {
				return { outcome: "noop" as const, subscription: current }
			}
			if (current.status === "revoked") {
				sql.exec(
					"UPDATE mcp_event_subscriptions SET settle_by = 0, updated_at = ? WHERE id = ?",
					ts,
					input.id,
				)
				return {
					outcome: "revoked_elapsed" as const,
					subscription: getMcpEventSubscription(input.id),
				}
			}
			if (current.status === "requesting") {
				sql.exec(
					"UPDATE mcp_event_subscriptions SET status = 'uncertain', settle_by = 0, updated_at = ? WHERE id = ?",
					ts,
					input.id,
				)
				return { outcome: "uncertain" as const, subscription: getMcpEventSubscription(input.id) }
			}
			return { outcome: "noop" as const, subscription: current }
		})
	}

	const revokeMcpEventSubscription = (input: {
		readonly id: string
		readonly now_ms?: number
	}): {
		readonly revoked: boolean
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	} => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const current = getMcpEventSubscription(input.id)
			if (current === null || current.status === "revoked" || current.status === "erased") {
				return { revoked: false, subscription: current }
			}
			sql.exec(
				"UPDATE mcp_event_subscriptions SET status = 'revoked', updated_at = ? WHERE id = ?",
				ts,
				input.id,
			)
			return { revoked: true, subscription: getMcpEventSubscription(input.id) }
		})
	}

	const claimMcpEventCleanup = (input: {
		readonly id: string
		readonly remote_id: string
		readonly now_ms?: number
	}): {
		readonly claimed: boolean
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	} => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const current = getMcpEventSubscription(input.id)
			if (
				current === null ||
				current.status !== "revoked" ||
				current.cleanup !== "unclaimed" ||
				current.settle_by !== 0 ||
				current.lease?.remote_id !== input.remote_id
			) {
				return { claimed: false, subscription: current }
			}
			sql.exec(
				"UPDATE mcp_event_subscriptions SET cleanup = 'claimed', cleanup_settle_by = ?, updated_at = ? WHERE id = ?",
				ts + RECEIPT_TIMEOUT_MS,
				ts,
				input.id,
			)
			return { claimed: true, subscription: getMcpEventSubscription(input.id) }
		})
	}

	const settleMcpEventCleanup = (input: {
		readonly id: string
		readonly remote_id: string
		readonly removed: boolean
		readonly now_ms?: number
	}): TenantMcpEventSubscriptionRecord | null => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const current = getMcpEventSubscription(input.id)
			if (
				current === null ||
				current.status === "erased" ||
				(current.cleanup !== "claimed" && !(current.cleanup === "uncertain" && input.removed)) ||
				current.lease?.remote_id !== input.remote_id
			) {
				return current
			}
			sql.exec(
				"UPDATE mcp_event_subscriptions SET cleanup = ?, cleanup_settle_by = 0, updated_at = ? WHERE id = ?",
				input.removed ? "removed" : "uncertain",
				ts,
				input.id,
			)
			return getMcpEventSubscription(input.id)
		})
	}

	const expireMcpEventCleanup = (input: {
		readonly id: string
		readonly remote_id: string
		readonly now_ms?: number
	}): TenantMcpEventSubscriptionRecord | null => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const current = getMcpEventSubscription(input.id)
			if (
				current === null ||
				current.status === "erased" ||
				current.cleanup !== "claimed" ||
				current.lease?.remote_id !== input.remote_id ||
				current.cleanup_settle_by > ts
			) {
				return current
			}
			sql.exec(
				"UPDATE mcp_event_subscriptions SET cleanup = 'uncertain', cleanup_settle_by = 0, updated_at = ? WHERE id = ?",
				ts,
				input.id,
			)
			return getMcpEventSubscription(input.id)
		})
	}

	const authorizeMcpEventDelivery = (input: {
		readonly subscription_id: string
		readonly vault_id: string
		readonly credential_id: string
		readonly credential_revision: string
		readonly remote_id: string
		readonly event: string
		readonly event_id: string
		readonly delivery_digest: string
		readonly now_ms?: number
	}): TenantMcpEventAuthorizeResult => {
		const ts = input.now_ms ?? now()
		return sql.transaction(() => {
			const sub = getMcpEventSubscription(input.subscription_id)
			if (
				sub === null ||
				sub.configuration === null ||
				sub.lease === null ||
				sub.status === "revoked" ||
				sub.status === "erased" ||
				sub.lease.refresh_before <= ts ||
				sub.lease.remote_id !== input.remote_id ||
				sub.configuration.event !== input.event ||
				sub.configuration.vault_id !== input.vault_id ||
				sub.configuration.credential_id !== input.credential_id ||
				sub.configuration.credential_revision !== input.credential_revision
			) {
				return { status: "missing" as const }
			}
			const vault = getVault(input.vault_id)
			if (
				vault === null ||
				vault.status !== "active" ||
				vault.workspace_id !== sub.configuration.workspace_id
			) {
				return { status: "missing" as const }
			}
			const cred = getCredential(input.credential_id)
			if (
				cred === null ||
				cred.status !== "active" ||
				cred.custody !== "held" ||
				cred.workspace_id !== sub.configuration.workspace_id ||
				cred.vault_id !== input.vault_id
			) {
				return { status: "missing" as const }
			}
			const existing = sqlOne(
				sql,
				"SELECT delivery_digest, workspace_id, automation_id FROM mcp_event_authorizations WHERE subscription_id = ? AND event_id = ?",
				input.subscription_id,
				input.event_id,
			)
			if (existing !== undefined) {
				const storedDigest = rowString(existing, "delivery_digest")
				if (storedDigest !== input.delivery_digest) {
					return { status: "conflict" as const }
				}
				return {
					status: "authorized" as const,
					workspace_id: rowString(existing, "workspace_id"),
					automation_id: rowString(existing, "automation_id"),
					event_id: input.event_id,
					delivery_digest: storedDigest,
				}
			}
			sql.exec(
				"INSERT INTO mcp_event_authorizations (subscription_id, event_id, delivery_digest, workspace_id, automation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
				input.subscription_id,
				input.event_id,
				input.delivery_digest,
				sub.configuration.workspace_id,
				sub.configuration.automation_id,
				ts,
			)
			return {
				status: "authorized" as const,
				workspace_id: sub.configuration.workspace_id,
				automation_id: sub.configuration.automation_id,
				event_id: input.event_id,
				delivery_digest: input.delivery_digest,
			}
		})
	}

	return {
		registerVaultDirectory,
		lookupVaultWorkspace,
		registerMcpEventSubscriptionDirectory,
		lookupMcpEventSubscriptionWorkspace,
		getVault,
		createVault,
		updateVault,
		archiveVault,
		deleteVault,
		confirmVaultSealed,
		listVaults,
		listPendingVaultSeals,
		getCredential,
		getActiveCredentialByUrlClaim,
		listActiveCredentialsInVault,
		createCredential,
		confirmCredentialStored,
		rotateCredential,
		updateCredential,
		archiveCredential,
		deleteCredential,
		confirmCredentialErased,
		listCredentials,
		getMcpEventSubscription,
		configureMcpEventSubscription,
		listMcpEventSubscriptions,
		claimMcpEventLease,
		settleMcpEventLease,
		expireMcpEventLease,
		revokeMcpEventSubscription,
		claimMcpEventCleanup,
		settleMcpEventCleanup,
		expireMcpEventCleanup,
		authorizeMcpEventDelivery,
	}
}
