import { encodeResourceMetadata, mergeResourceMetadata } from "@checkfu/domain/ResourceMetadata"
import { OAuthSignInFailure, ResourceMetadata } from "@checkfu/sdk/Schemas"
import type { OAuthClientId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { defaultCustodyEncryption } from "./CustodyCipher.ts"
import type {
	CustodyEncryption,
	CustodyRewrapDirection,
	CustodyRewrapResult,
} from "./CustodyCipher.ts"
import { ConnectSignIn, StoredOAuthClient } from "./OAuthClientRegistry.ts"
import type {
	ConnectSignInOutcome,
	OAuthClientChange,
	OAuthClientInput,
} from "./OAuthClientRegistry.ts"
import { rewrapRows } from "./RewrapRows.ts"
import type { CustodySql } from "./SecretCustody.ts"

const OAUTH_CLIENTS_TABLE = `
	CREATE TABLE IF NOT EXISTS oauth_clients_v1 (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		service TEXT NOT NULL,
		client_id TEXT NOT NULL,
		settings TEXT NOT NULL,
		scopes TEXT,
		display_name TEXT,
		metadata TEXT NOT NULL,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		request_fingerprint TEXT,
		active INTEGER NOT NULL,
		secret TEXT
	)
`
const OAUTH_CLIENTS_SERVICE_INDEX =
	"CREATE UNIQUE INDEX IF NOT EXISTS oauth_clients_v1_service ON oauth_clients_v1 (workspace_id, service) WHERE active = 1"
const OAUTH_CLIENTS_LIST_INDEX =
	"CREATE INDEX IF NOT EXISTS oauth_clients_v1_list ON oauth_clients_v1 (workspace_id, created_at DESC, id) WHERE active = 1"

const SIGN_IN_FAILURES_TABLE =
	"CREATE TABLE IF NOT EXISTS oauth_client_sign_in_failures_v1 (id TEXT PRIMARY KEY, reason TEXT NOT NULL, at TEXT NOT NULL)"

const columns = `id, 'oauth_client' AS type, service, client_id, settings, scopes, display_name,
	metadata, created_at, updated_at,
	(SELECT json_object('reason', failure.reason, 'at', failure.at)
	 FROM oauth_client_sign_in_failures_v1 AS failure
	 WHERE failure.id = oauth_clients_v1.id) AS last_sign_in_failure`

const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))
const decodeRow = Schema.decodeUnknownOption(
	Schema.Struct({
		...StoredOAuthClient.fields,
		settings: Schema.fromJsonString(StoredOAuthClient.fields.settings),
		scopes: Schema.NullOr(Schema.fromJsonString(Schema.Array(Schema.String))),
		metadata: Schema.fromJsonString(ResourceMetadata),
		last_sign_in_failure: Schema.NullOr(Schema.fromJsonString(OAuthSignInFailure)),
	}),
)
const decodeSecret = Schema.decodeUnknownOption(
	Schema.Struct({ id: Schema.String, secret: Schema.NullOr(Schema.String) }),
)
const read = (row: unknown): StoredOAuthClient | null => Option.getOrNull(decodeRow(row))

export type OAuthClientCreate =
	| { readonly status: "created"; readonly client: StoredOAuthClient }
	| { readonly status: "replayed"; readonly client: StoredOAuthClient }
	| { readonly status: "service_taken"; readonly holder: OAuthClientId }
	| { readonly status: "reused_key" }

export type OAuthClientUpdate =
	| { readonly status: "updated"; readonly client: StoredOAuthClient }
	| { readonly status: "missing" }
	| { readonly status: "metadata_limit" }

const NO_SECRET = ""

export const makeOAuthClients = (
	sql: CustodySql,
	now: () => number,
	encryption: CustodyEncryption = defaultCustodyEncryption,
) => {
	sql.transaction(() => {
		sql.exec(OAUTH_CLIENTS_TABLE)
		sql.exec(OAUTH_CLIENTS_SERVICE_INDEX)
		sql.exec(OAUTH_CLIENTS_LIST_INDEX)
		sql.exec(SIGN_IN_FAILURES_TABLE)
	})
	const { cipher, scope } = encryption
	const aad = (id: string) => `oauth_client:${scope}:${id}`
	const seal = (id: string, secret: string | null) => cipher.seal(secret ?? NO_SECRET, aad(id))
	const first = (query: string, ...bindings: ReadonlyArray<string | number | null>) =>
		Array.from(sql.exec(query, ...bindings))[0]
	const get = (workspaceId: WorkspaceId, id: OAuthClientId) =>
		read(
			first(
				`SELECT ${columns} FROM oauth_clients_v1 WHERE id = ? AND workspace_id = ? AND active = 1`,
				id,
				workspaceId,
			),
		)
	const stamp = () => new Date(now()).toISOString()
	const forgetFailure = (id: string) => {
		sql.exec("DELETE FROM oauth_client_sign_in_failures_v1 WHERE id = ?", id)
	}

	return {
		get,
		list: (
			workspaceId: WorkspaceId,
			cursor: string | null,
			limit: number,
			service: string | null,
		) => {
			const split = cursor === null ? -1 : cursor.indexOf(":")
			const after =
				cursor === null || split < 0
					? null
					: {
							created_at: new Date(Number(cursor.slice(0, split))).toISOString(),
							id: cursor.slice(split + 1),
						}
			const filters = ["workspace_id = ?", "active = 1"]
			const bindings: Array<string | number> = [workspaceId]
			if (service !== null) {
				filters.push("service = ?")
				bindings.push(service)
			}
			if (after !== null) {
				filters.push("(created_at < ? OR (created_at = ? AND id > ?))")
				bindings.push(after.created_at, after.created_at, after.id)
			}
			const rows = Array.from(
				sql.exec(
					`SELECT ${columns} FROM oauth_clients_v1 WHERE ${filters.join(" AND ")}
					 ORDER BY created_at DESC, id LIMIT ?`,
					...bindings,
					limit + 1,
				),
				read,
			).filter((row) => row !== null)
			const data = rows.slice(0, limit)
			const last = data.at(-1)
			return {
				data,
				next_page:
					rows.length > limit && last !== undefined
						? `${Date.parse(last.created_at)}:${last.id}`
						: null,
			}
		},
		create: (
			workspaceId: WorkspaceId,
			id: OAuthClientId,
			input: OAuthClientInput,
			fingerprint: string | null,
		): OAuthClientCreate =>
			sql.transaction(() => {
				const existing = first(
					"SELECT workspace_id, request_fingerprint FROM oauth_clients_v1 WHERE id = ?",
					id,
				)
				if (existing !== undefined) {
					const replay =
						fingerprint !== null &&
						"workspace_id" in existing &&
						existing.workspace_id === workspaceId &&
						"request_fingerprint" in existing &&
						existing.request_fingerprint === fingerprint
							? get(workspaceId, id)
							: null
					return replay === null ? { status: "reused_key" } : { status: "replayed", client: replay }
				}
				const holder = first(
					"SELECT id FROM oauth_clients_v1 WHERE workspace_id = ? AND service = ? AND active = 1",
					workspaceId,
					input.service,
				)
				if (holder !== undefined && "id" in holder && typeof holder.id === "string") {
					return { status: "service_taken", holder: holder.id }
				}
				const at = stamp()
				const created = read(
					first(
						`INSERT INTO oauth_clients_v1
						 (id, workspace_id, service, client_id, settings, scopes, display_name, metadata,
						  created_at, updated_at, request_fingerprint, active, secret)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?) RETURNING ${columns}`,
						id,
						workspaceId,
						input.service,
						input.client_id,
						JSON.stringify(input.settings),
						input.scopes === null ? null : JSON.stringify(input.scopes),
						input.display_name,
						encodeResourceMetadata(input.metadata),
						at,
						at,
						fingerprint,
						seal(id, input.client_secret),
					),
				)
				if (created === null) {
					throw new Error("The OAuth client could not be read back.")
				}
				return { status: "created", client: created }
			}),
		update: (
			workspaceId: WorkspaceId,
			id: OAuthClientId,
			change: OAuthClientChange,
		): OAuthClientUpdate =>
			sql.transaction(() => {
				const current = get(workspaceId, id)
				if (current === null) {
					return { status: "missing" }
				}
				const stored = encodeResourceMetadata(current.metadata)
				const metadata =
					change.metadata === undefined ? stored : mergeResourceMetadata(stored, change.metadata)
				if (metadata === undefined) {
					return { status: "metadata_limit" }
				}
				const scopes = change.scopes === undefined ? current.scopes : change.scopes
				if (change.client_secret !== undefined) {
					sql.exec(
						"UPDATE oauth_clients_v1 SET secret = ? WHERE id = ?",
						seal(id, change.client_secret),
						id,
					)
				}
				sql.exec(
					`UPDATE oauth_clients_v1 SET client_id = ?, settings = ?, scopes = ?, display_name = ?,
					 metadata = ?, updated_at = ? WHERE id = ?`,
					change.client_id ?? current.client_id,
					JSON.stringify(change.settings ?? current.settings),
					scopes === null ? null : JSON.stringify(scopes),
					change.display_name === undefined ? current.display_name : change.display_name,
					metadata,
					stamp(),
					id,
				)
				if (
					change.client_id !== undefined ||
					change.client_secret !== undefined ||
					change.settings !== undefined ||
					change.scopes !== undefined
				) {
					forgetFailure(id)
				}
				const client = get(workspaceId, id)
				return client === null ? { status: "missing" } : { status: "updated", client }
			}),
		remove: (workspaceId: WorkspaceId, id: OAuthClientId): boolean =>
			sql.transaction(() => {
				if (
					first(
						"SELECT id FROM oauth_clients_v1 WHERE id = ? AND workspace_id = ?",
						id,
						workspaceId,
					) === undefined
				) {
					return false
				}
				sql.exec(
					`UPDATE oauth_clients_v1 SET active = 0, secret = NULL, client_id = '', settings = '{}',
					 scopes = NULL, display_name = NULL, metadata = '{}', updated_at = ? WHERE id = ? AND active = 1`,
					stamp(),
					id,
				)
				forgetFailure(id)
				return true
			}),
		eraseWorkspace: (workspaceId: WorkspaceId, limit: number): number =>
			sql.transaction(() => {
				const erased = Array.from(
					sql.exec(
						"SELECT id FROM oauth_clients_v1 WHERE workspace_id = ? LIMIT ?",
						workspaceId,
						limit,
					),
				).map((row) => decodeId(row))
				for (const { id } of erased) {
					forgetFailure(id)
					sql.exec("DELETE FROM oauth_clients_v1 WHERE id = ?", id)
				}
				return erased.length
			}),
		/** Keeps how the last sign-in ended, unless the client was updated since that sign-in read it. */
		recordSignIn: (
			workspaceId: WorkspaceId,
			id: OAuthClientId,
			{ failure, updated_at }: ConnectSignInOutcome,
		): void =>
			sql.transaction(() => {
				const client = get(workspaceId, id)
				if (client === null || (updated_at !== null && updated_at !== client.updated_at)) {
					return
				}
				forgetFailure(id)
				if (failure !== null) {
					sql.exec(
						"INSERT INTO oauth_client_sign_in_failures_v1 (id, reason, at) VALUES (?, ?, ?)",
						id,
						failure,
						stamp(),
					)
				}
			}),
		forService: (workspaceId: WorkspaceId, service: string) => {
			const row = first(
				`SELECT ${columns}, secret FROM oauth_clients_v1 WHERE workspace_id = ? AND service = ? AND active = 1`,
				workspaceId,
				service,
			)
			const client = read(row)
			const held = Option.getOrNull(decodeSecret(row))
			if (client === null || held === null || held.secret === null) {
				return null
			}
			const opened = cipher.open(held.secret, aad(client.id))
			if (!opened.ok) {
				return null
			}
			return { client, client_secret: opened.value === NO_SECRET ? null : opened.value }
		},
		rewrap: (direction: CustodyRewrapDirection): CustodyRewrapResult =>
			rewrapRows(sql, cipher, aad, direction, {
				name: "oauth_clients_v1",
				id: "id",
				sealed: "secret",
			}),
	}
}

const CONNECT_SIGN_INS_TABLE =
	"CREATE TABLE IF NOT EXISTS connect_sign_ins_v1 (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, record TEXT NOT NULL)"
const MAX_CONNECT_SIGN_INS = 64
const decodeSignIn = Schema.decodeUnknownOption(Schema.fromJsonString(ConnectSignIn))
const decodeStoredSignIn = Schema.decodeUnknownOption(
	Schema.Struct({ id: Schema.String, record: Schema.String }),
)

/** Single-use connect page sign-in attempts, sealed with the vault's custody key. */
export const makeConnectSignIns = (
	sql: CustodySql,
	now: () => number,
	encryption: CustodyEncryption = defaultCustodyEncryption,
) => {
	sql.exec(CONNECT_SIGN_INS_TABLE)
	const { cipher, scope } = encryption
	const aad = (id: string) => `connect_sign_in:${scope}:${id}`
	const expire = () => {
		sql.exec("DELETE FROM connect_sign_ins_v1 WHERE expires <= ?", now())
	}
	return {
		begin: (attempt: ConnectSignIn): boolean =>
			sql.transaction(() => {
				expire()
				const held = Array.from(
					sql.exec("SELECT id FROM connect_sign_ins_v1 LIMIT ?", MAX_CONNECT_SIGN_INS),
				)
				if (held.length >= MAX_CONNECT_SIGN_INS || attempt.expires_at <= now()) {
					return false
				}
				sql.exec(
					"INSERT INTO connect_sign_ins_v1 (id, expires, record) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
					attempt.id,
					attempt.expires_at,
					cipher.seal(JSON.stringify(attempt), aad(attempt.id)),
				)
				return true
			}),
		take: (id: string, nonce: string): ConnectSignIn | null =>
			sql.transaction(() => {
				expire()
				const row = Option.getOrNull(
					decodeStoredSignIn(
						Array.from(sql.exec("SELECT id, record FROM connect_sign_ins_v1 WHERE id = ?", id))[0],
					),
				)
				if (row === null) {
					return null
				}
				const opened = cipher.open(row.record, aad(id))
				const attempt = opened.ok ? Option.getOrNull(decodeSignIn(opened.value)) : null
				if (attempt === null || attempt.id !== id || attempt.nonce !== nonce) {
					return null
				}
				sql.exec("DELETE FROM connect_sign_ins_v1 WHERE id = ?", id)
				return attempt
			}),
		/** Runs inside the transaction that seals the vault. */
		sealed: (): void => {
			sql.exec("DELETE FROM connect_sign_ins_v1")
		},
		rewrap: (direction: CustodyRewrapDirection): CustodyRewrapResult => {
			expire()
			return rewrapRows(sql, cipher, aad, direction, {
				name: "connect_sign_ins_v1",
				id: "id",
				sealed: "record",
			})
		},
	}
}
