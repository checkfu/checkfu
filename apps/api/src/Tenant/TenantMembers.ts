import { MemberRole } from "@checkfu/sdk/SchemaPrimitives"
import * as Schema from "effect/Schema"
import { rowNullableNumber, rowString, rowNumber, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { SqlRow, DoSql } from "../Sqlite/SqlStorage.ts"

import type { TenantNamedApiKeyRecord } from "./TenantControlPlaneStore.ts"

/** A member supplied by a directory sync, invite or direct creation. */
export interface TenantMemberInput {
	readonly id: string
	readonly identifier: string
	readonly display_name: string
	readonly role: MemberRole
}
type Change =
	| { readonly type: "create"; readonly member: TenantMemberInput }
	| { readonly type: "update"; readonly id: string; readonly role: MemberRole }
	| { readonly type: "delete"; readonly id: string }
	| {
			readonly type: "sync"
			readonly revision: number
			readonly watermark: number
			readonly members: ReadonlyArray<TenantMemberInput>
	  }

const role = Schema.decodeUnknownSync(MemberRole)
const decode = (row: SqlRow) => ({
	id: rowString(row, "id"),
	identifier: rowString(row, "identifier"),
	display_name: rowString(row, "display_name"),
	role: role(row["role"]),
	created_at: rowNumber(row, "created_at"),
})

const invite = (row: SqlRow) => ({
	...decode(row),
	workspace_id: rowString(row, "workspace_id"),
	created_by: rowString(row, "created_by"),
	expires_at: rowNumber(row, "expires_at"),
})

/** Membership revisions and source watermarks move with the directory rows in one transaction. */
export const makeMembership = (
	sql: DoSql,
	now: () => number,
	createKey: (
		input: Pick<
			TenantNamedApiKeyRecord,
			"id" | "name" | "secret_hash" | "hint" | "workspace_id" | "member_id"
		>,
	) => TenantNamedApiKeyRecord,
) => {
	const activeMember = (workspace: string, id: string) => {
		const row = sqlOne(
			sql,
			"SELECT * FROM workspace_members WHERE workspace_id=? AND id=? AND revoked_at IS NULL",
			workspace,
			id,
		)
		return row === undefined ? null : decode(row)
	}
	const activeWorkspace = (workspace: string) =>
		sqlOne(
			sql,
			"SELECT membership_revision,membership_watermark FROM workspaces WHERE id=? AND status='active'",
			workspace,
		)
	const membership = (workspace: string) => {
		const row = activeWorkspace(workspace)
		if (row === undefined) {
			return null
		}
		return {
			revision: rowNumber(row, "membership_revision"),
			watermark: rowNullableNumber(row, "membership_watermark"),
			members: sqlAll(
				sql,
				"SELECT * FROM workspace_members WHERE workspace_id=? AND revoked_at IS NULL ORDER BY created_at,id",
				workspace,
			).map(decode),
		}
	}
	const applyChange = (workspace: string, change: Change) => {
		const current = membership(workspace)
		if (current === null) {
			return "missing" as const
		}
		const ts = now()
		const insert = (member: TenantMemberInput) => {
			sql.exec(
				"UPDATE workspace_invites SET revoked_at=? WHERE workspace_id=? AND identifier=? AND accepted_at IS NULL AND revoked_at IS NULL",
				ts,
				workspace,
				member.identifier,
			)
			sql.exec(
				"INSERT INTO workspace_members(workspace_id,id,identifier,display_name,role,created_at) VALUES (?,?,?,?,?,?)",
				workspace,
				member.id,
				member.identifier,
				member.display_name,
				member.role,
				ts,
			)
		}
		const revoke = (id: string) =>
			sql.exec(
				"UPDATE workspace_members SET revoked_at=? WHERE workspace_id=? AND id=? AND revoked_at IS NULL",
				ts,
				workspace,
				id,
			)
		let watermark = current.watermark
		switch (change.type) {
			case "create": {
				if (
					current.members.length >= 100 ||
					current.members.some((m) => m.identifier === change.member.identifier)
				) {
					return "conflict" as const
				}
				insert(change.member)
				break
			}
			case "update":
			case "delete": {
				if (!current.members.some((m) => m.id === change.id)) {
					return "missing" as const
				}
				if (change.type === "delete") {
					revoke(change.id)
				} else {
					sql.exec(
						"UPDATE workspace_members SET role=? WHERE workspace_id=? AND id=?",
						change.role,
						workspace,
						change.id,
					)
				}
				break
			}
			case "sync": {
				if (
					current.revision !== change.revision ||
					(watermark !== null && change.watermark <= watermark)
				) {
					return "stale" as const
				}
				const incoming = new Map(change.members.map((m) => [m.identifier, m]))
				if (incoming.size !== change.members.length || incoming.size > 100) {
					return "conflict" as const
				}
				for (const member of current.members) {
					const next = incoming.get(member.identifier)
					if (!next) {
						revoke(member.id)
						continue
					}
					if (next.role !== member.role || next.display_name !== member.display_name) {
						sql.exec(
							"UPDATE workspace_members SET display_name=?,role=? WHERE workspace_id=? AND id=?",
							next.display_name,
							next.role,
							workspace,
							member.id,
						)
					}
					incoming.delete(member.identifier)
				}
				for (const member of incoming.values()) {
					insert(member)
				}
				watermark = change.watermark
				break
			}
		}
		sql.exec(
			"UPDATE workspaces SET membership_revision=membership_revision+1,membership_watermark=? WHERE id=?",
			watermark,
			workspace,
		)
		return membership(workspace)
	}
	const changeMembership = (workspace: string, change: Change) =>
		sql.transaction(() => applyChange(workspace, change))
	const pending = "accepted_at IS NULL AND revoked_at IS NULL AND expires_at>?"
	const pendingInvites = (workspace: string) =>
		sqlAll(
			sql,
			"SELECT * FROM workspace_invites WHERE workspace_id=? AND " +
				pending +
				" ORDER BY created_at DESC,id",
			workspace,
			now(),
		).map(invite)
	const listInvites = (workspace: string) =>
		activeWorkspace(workspace) === undefined ? null : pendingInvites(workspace)
	const createInvite = (workspace: string, input: TenantMemberInput, hash: string, actor: string) =>
		sql.transaction(() => {
			const directory = membership(workspace)
			if (!directory) {
				return "missing" as const
			}
			const invitations = pendingInvites(workspace)
			if (
				invitations.length + directory.members.length >= 100 ||
				[...invitations, ...directory.members].some((m) => m.identifier === input.identifier)
			) {
				return "conflict" as const
			}
			const ts = now()
			const expires_at = ts + 86_400_000
			sql.exec(
				"INSERT INTO workspace_invites(id,workspace_id,identifier,display_name,role,token_hash,created_by,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)",
				input.id,
				workspace,
				input.identifier,
				input.display_name,
				input.role,
				hash,
				actor,
				ts,
				expires_at,
			)
			return { ...input, workspace_id: workspace, created_by: actor, created_at: ts, expires_at }
		})
	const revokeInvite = (workspace: string, id: string) =>
		sqlOne(
			sql,
			"UPDATE workspace_invites SET revoked_at=? WHERE workspace_id=? AND id=? AND " +
				pending +
				" RETURNING id",
			now(),
			workspace,
			id,
			now(),
		) !== undefined
	const acceptInvite = (
		hash: string,
		memberId: string,
		key: Pick<TenantNamedApiKeyRecord, "id" | "hint" | "secret_hash">,
	) =>
		sql.transaction(() => {
			const row = sqlOne(
				sql,
				"SELECT * FROM workspace_invites WHERE token_hash=? AND " + pending,
				hash,
				now(),
			)
			if (!row) {
				return null
			}
			const found = invite(row)
			const workspace = found.workspace_id
			const directory = membership(workspace)
			if (
				!directory ||
				directory.members.length >= 100 ||
				directory.members.some((m) => m.identifier === found.identifier)
			) {
				return null
			}
			sql.exec("UPDATE workspace_invites SET accepted_at=? WHERE id=?", now(), found.id)
			const result = applyChange(workspace, {
				type: "create",
				member: {
					id: memberId,
					identifier: found.identifier,
					display_name: found.display_name,
					role: found.role,
				},
			})
			const member =
				result && typeof result === "object"
					? result.members.find((m) => m.id === memberId)
					: undefined
			if (!member) {
				throw new Error("Could not save the invited member.")
			}
			const created = createKey({
				...key,
				name: found.display_name,
				workspace_id: workspace,
				member_id: memberId,
			})
			if (created.member_id !== memberId || created.secret_hash !== key.secret_hash) {
				throw new Error("Could not issue the member key.")
			}
			return { id: found.id, member, key: created }
		})
	return {
		activeMember,
		membership,
		changeMembership,
		createInvite,
		listInvites,
		revokeInvite,
		acceptInvite,
	}
}
