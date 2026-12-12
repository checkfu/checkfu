import { rowNullableString, rowNumber, rowString, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"

export type TenantChannelType = "http" | "email" | "slack" | "telegram"
export type TenantChannelStatus = "active" | "paused"
export type TenantChannelMode = "continue" | "alongside" | "fresh"

export interface TenantChannelRecord {
	readonly id: string
	readonly workspace_id: string
	readonly channel_type: TenantChannelType
	readonly name: string
	readonly agent_id: string
	readonly session_key_template: string
	readonly mode: TenantChannelMode
	readonly signing_secret: string | null
	readonly allowed_senders_json: string
	readonly prompt_prefix: string | null
	readonly status: TenantChannelStatus
	readonly metadata_json: string
	readonly created_at: number
	readonly updated_at: number
}

export interface TenantChannelPage {
	readonly data: ReadonlyArray<TenantChannelRecord>
	readonly has_more: boolean
}

export interface CreateTenantChannelInput {
	readonly id: string
	readonly workspace_id: string
	readonly channel_type: TenantChannelType
	readonly name: string
	readonly agent_id: string
	readonly session_key_template: string
	readonly mode: TenantChannelMode
	readonly signing_secret: string | null
	readonly allowed_senders_json: string
	readonly prompt_prefix: string | null
	readonly metadata_json: string
	readonly now_ms: number
}

export interface UpdateTenantChannelInput {
	readonly id: string
	readonly workspace_id: string
	readonly name?: string
	readonly agent_id?: string
	readonly session_key_template?: string
	readonly mode?: TenantChannelMode
	readonly signing_secret?: string | null
	readonly allowed_senders_json?: string
	readonly prompt_prefix?: string | null
	readonly status?: TenantChannelStatus
	readonly metadata_json?: string
	readonly now_ms: number
}

const decodeChannelType = (raw: string): TenantChannelType =>
	raw === "email" || raw === "slack" || raw === "telegram" ? raw : "http"

const decodeChannelMode = (raw: string): TenantChannelMode =>
	raw === "alongside" || raw === "fresh" ? raw : "continue"

const decodeChannelStatus = (raw: string): TenantChannelStatus =>
	raw === "paused" ? "paused" : "active"

const decodeRow = (row: SqlRow): TenantChannelRecord => ({
	id: rowString(row, "id"),
	workspace_id: rowString(row, "workspace_id"),
	channel_type: decodeChannelType(rowString(row, "channel_type")),
	name: rowString(row, "name"),
	agent_id: rowString(row, "agent_id"),
	session_key_template: rowString(row, "session_key_template"),
	mode: decodeChannelMode(rowString(row, "mode")),
	signing_secret: rowNullableString(row, "signing_secret"),
	allowed_senders_json: rowString(row, "allowed_senders_json"),
	prompt_prefix: rowNullableString(row, "prompt_prefix"),
	status: decodeChannelStatus(rowString(row, "status")),
	metadata_json: rowString(row, "metadata_json"),
	created_at: rowNumber(row, "created_at"),
	updated_at: rowNumber(row, "updated_at"),
})

export const makeTenantChannelStore = (sql: DoSql) => {
	const registerChannelDirectory = (channelId: string, workspaceId: string): void => {
		sql.exec(
			"INSERT INTO channel_directory (channel_id, workspace_id) VALUES (?, ?) ON CONFLICT(channel_id) DO UPDATE SET workspace_id = excluded.workspace_id",
			channelId,
			workspaceId,
		)
	}

	const lookupChannelWorkspace = (channelId: string): string | null => {
		const row = sqlOne(
			sql,
			"SELECT workspace_id FROM channel_directory WHERE channel_id = ?",
			channelId,
		)
		return row === undefined ? null : rowString(row, "workspace_id")
	}

	const deleteChannelDirectory = (channelId: string): void => {
		sql.exec("DELETE FROM channel_directory WHERE channel_id = ?", channelId)
	}

	const getChannel = (id: string, workspaceId?: string): TenantChannelRecord | null => {
		const row =
			workspaceId === undefined
				? sqlOne(sql, "SELECT * FROM channels WHERE id = ?", id)
				: sqlOne(sql, "SELECT * FROM channels WHERE id = ? AND workspace_id = ?", id, workspaceId)
		return row === undefined ? null : decodeRow(row)
	}

	const createChannel = (input: CreateTenantChannelInput): TenantChannelRecord => {
		sql.transaction(() => {
			sql.exec(
				`INSERT INTO channels (
					id, workspace_id, channel_type, name, agent_id, session_key_template,
					mode, signing_secret, allowed_senders_json, prompt_prefix, status,
					metadata_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
				input.id,
				input.workspace_id,
				input.channel_type,
				input.name,
				input.agent_id,
				input.session_key_template,
				input.mode,
				input.signing_secret,
				input.allowed_senders_json,
				input.prompt_prefix,
				input.metadata_json,
				input.now_ms,
				input.now_ms,
			)
			registerChannelDirectory(input.id, input.workspace_id)
		})
		const created = getChannel(input.id, input.workspace_id)
		if (created === null) {
			throw new Error(`Failed to create channel ${input.id}`)
		}
		return created
	}

	const listChannels = (options: {
		readonly workspace_id: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly after?: { readonly created_at: number; readonly id: string } | null
	}): TenantChannelPage => {
		const limit = Math.max(1, Math.min(100, options.limit ?? 20))
		const order = options.order === "asc" ? "ASC" : "DESC"
		const cmp = order === "ASC" ? ">" : "<"
		const rows =
			options.after === undefined || options.after === null
				? sqlAll(
						sql,
						`SELECT * FROM channels WHERE workspace_id = ? ORDER BY created_at ${order}, id ${order} LIMIT ?`,
						options.workspace_id,
						limit + 1,
					)
				: sqlAll(
						sql,
						`SELECT * FROM channels WHERE workspace_id = ? AND (created_at ${cmp} ? OR (created_at = ? AND id ${cmp} ?)) ORDER BY created_at ${order}, id ${order} LIMIT ?`,
						options.workspace_id,
						options.after.created_at,
						options.after.created_at,
						options.after.id,
						limit + 1,
					)
		const hasMore = rows.length > limit
		const slice = hasMore ? rows.slice(0, limit) : rows
		return {
			data: slice.map(decodeRow),
			has_more: hasMore,
		}
	}

	const updateChannel = (input: UpdateTenantChannelInput): TenantChannelRecord | null => {
		const existing = getChannel(input.id, input.workspace_id)
		if (existing === null) {
			return null
		}
		sql.exec(
			`UPDATE channels SET
				name = ?,
				agent_id = ?,
				session_key_template = ?,
				mode = ?,
				signing_secret = ?,
				allowed_senders_json = ?,
				prompt_prefix = ?,
				status = ?,
				metadata_json = ?,
				updated_at = ?
			WHERE id = ? AND workspace_id = ?`,
			input.name ?? existing.name,
			input.agent_id ?? existing.agent_id,
			input.session_key_template ?? existing.session_key_template,
			input.mode ?? existing.mode,
			input.signing_secret !== undefined ? input.signing_secret : existing.signing_secret,
			input.allowed_senders_json ?? existing.allowed_senders_json,
			input.prompt_prefix !== undefined ? input.prompt_prefix : existing.prompt_prefix,
			input.status ?? existing.status,
			input.metadata_json ?? existing.metadata_json,
			input.now_ms,
			input.id,
			input.workspace_id,
		)
		return getChannel(input.id, input.workspace_id)
	}

	const deleteChannel = (id: string, workspaceId: string): boolean => {
		const existing = getChannel(id, workspaceId)
		if (existing === null) {
			return false
		}
		sql.transaction(() => {
			sql.exec("DELETE FROM channels WHERE id = ? AND workspace_id = ?", id, workspaceId)
			sql.exec("DELETE FROM channel_deliveries WHERE channel_id = ?", id)
			deleteChannelDirectory(id)
		})
		return true
	}

	const claimChannelDelivery = (input: {
		readonly channel_id: string
		readonly delivery_id: string
		readonly ttl_ms: number
		readonly now_ms: number
	}): { readonly duplicate: boolean } =>
		sql.transaction(() => {
			sql.exec("DELETE FROM channel_deliveries WHERE expires_at <= ?", input.now_ms)
			const existing = sqlOne(
				sql,
				"SELECT delivery_id FROM channel_deliveries WHERE channel_id = ? AND delivery_id = ?",
				input.channel_id,
				input.delivery_id,
			)
			if (existing !== undefined) {
				return { duplicate: true }
			}
			sql.exec(
				"INSERT INTO channel_deliveries (channel_id, delivery_id, received_at, expires_at) VALUES (?, ?, ?, ?)",
				input.channel_id,
				input.delivery_id,
				input.now_ms,
				input.now_ms + input.ttl_ms,
			)
			return { duplicate: false }
		})

	const getChannelSession = (workspaceId: string, sessionKey: string): string | null => {
		const row = sqlOne(
			sql,
			"SELECT session_id FROM channel_sessions WHERE workspace_id = ? AND session_key = ?",
			workspaceId,
			sessionKey,
		)
		return row === undefined ? null : rowString(row, "session_id")
	}

	const bindChannelSession = (input: {
		readonly workspace_id: string
		readonly session_key: string
		readonly session_id: string
		readonly now_ms: number
	}): void => {
		sql.exec(
			`INSERT INTO channel_sessions (workspace_id, session_key, session_id, updated_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(workspace_id, session_key) DO UPDATE SET
				session_id = excluded.session_id,
				updated_at = excluded.updated_at`,
			input.workspace_id,
			input.session_key,
			input.session_id,
			input.now_ms,
		)
	}

	return {
		registerChannelDirectory,
		lookupChannelWorkspace,
		deleteChannelDirectory,
		createChannel,
		getChannel,
		listChannels,
		updateChannel,
		deleteChannel,
		claimChannelDelivery,
		getChannelSession,
		bindChannelSession,
	}
}
