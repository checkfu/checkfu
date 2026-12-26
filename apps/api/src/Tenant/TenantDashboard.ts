import { rowNumber, rowString, rowNullableString, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import type { makeMembership } from "./TenantMembers.ts"
import type { TenantNamedApiKeyRecord } from "./TenantStore.ts"

type GrantCommand =
	| {
			readonly type: "issue"
			readonly session: string
			readonly hash: string
			readonly binding: string
			readonly proof: string
	  }
	| {
			readonly type: "exchange"
			readonly hash: string
			readonly binding: string
			readonly proof: string | null
			readonly access: string
			readonly refresh: string
	  }
	| { readonly type: "resolve" | "revoke" | "standing"; readonly hash: string }

/** Sessions belong to the signing-in credential. Only the digest of each bearer is retained. */
export const makeDashboardStore = (
	sql: DoSql,
	now: () => number,
	getNamedApiKey: (id: string) => TenantNamedApiKeyRecord | null,
	activeMember: ReturnType<typeof makeMembership>["activeMember"],
) => {
	const openDashboard = (
		tokenHash: string,
		principal: string,
		workspace: string | null,
		member: string | null,
		expires: number,
	) =>
		sql.transaction(() => {
			const ts = now()
			const id = "dash_" + tokenHash.slice(0, 24)
			sql.exec("DELETE FROM dashboard_sessions WHERE expires_at<=?", ts)
			sql.exec(
				"INSERT INTO dashboard_sessions(id,token_hash,principal,workspace_id,member_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)",
				id,
				tokenHash,
				principal,
				workspace,
				member,
				ts,
				expires,
			)
			sql.exec(
				"UPDATE dashboard_sessions SET revoked_at=? WHERE id IN (SELECT id FROM dashboard_sessions WHERE principal=? AND revoked_at IS NULL AND id<>? ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET 31)",
				ts,
				principal,
				id,
			)
			return id
		})
	const getDashboard = (hash: string) => {
		const row = sqlOne(
			sql,
			"SELECT id,principal,member_id,workspace_id,expires_at FROM dashboard_sessions WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?",
			hash,
			now(),
		)
		if (row === undefined) {
			return null
		}
		const principal = rowString(row, "principal")
		const member = rowNullableString(row, "member_id")
		const workspace = rowNullableString(row, "workspace_id")
		return {
			id: rowString(row, "id"),
			principal,
			member,
			workspace,
			expires_at: rowNumber(row, "expires_at"),
			// A member's sign-in answers with the key and the member it stands on now, so one read checks all three.
			...(member === null || workspace === null
				? {}
				: { access: { key: getNamedApiKey(principal), member: activeMember(workspace, member) } }),
		}
	}
	const listDashboards = (principal: string) =>
		sqlAll(
			sql,
			"SELECT id,created_at,expires_at FROM dashboard_sessions WHERE principal=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC,id DESC",
			principal,
			now(),
		).map((row) => ({
			id: rowString(row, "id"),
			created_at: rowNumber(row, "created_at"),
			expires_at: rowNumber(row, "expires_at"),
		}))
	const revokeDashboard = (principal: string, id: string) =>
		sqlOne(
			sql,
			"UPDATE dashboard_sessions SET revoked_at=? WHERE principal=? AND id=? AND revoked_at IS NULL RETURNING id",
			now(),
			principal,
			id,
		) !== undefined
	const oauthGrant = (command: GrantCommand) =>
		sql.transaction(() => {
			const ts = now()
			const { hash } = command
			if (command.type === "issue") {
				return sqlOne(
					sql,
					"INSERT INTO oauth_grants SELECT ?,token_hash,?,?,?,'code',? FROM dashboard_sessions WHERE token_hash=? AND member_id IS NOT NULL AND revoked_at IS NULL AND expires_at>? RETURNING session",
					hash,
					hash,
					command.binding,
					command.proof,
					ts + 60_000,
					command.session,
					ts,
				)
					? command.session
					: null
			}
			const row = sqlOne(
				sql,
				"SELECT * FROM oauth_grants JOIN dashboard_sessions ON token_hash=session WHERE hash=? AND revoked_at IS NULL AND expires_at>?",
				hash,
				ts,
			)
			if (!row) {
				return null
			}
			const family = rowString(row, "family")
			const kind = rowString(row, "kind")
			const session = rowString(row, "session")
			const revoke = () => {
				sql.exec("DELETE FROM oauth_grants WHERE family=?", family)
				return null
			}
			switch (command.type) {
				case "revoke":
					return revoke()
				// An app keeps its access while it renews it, so an access past its own five minutes still stands.
				case "standing":
					return session
				case "resolve":
					return kind === "access" && rowNumber(row, "expires") > ts ? session : null
				case "exchange": {
					if (
						command.binding !== rowString(row, "binding") ||
						command.proof !== rowNullableString(row, "proof")
					) {
						return null
					}
					if (kind === "used") {
						return revoke()
					}
					if (
						kind !== (command.proof === null ? "refresh" : "code") ||
						rowNumber(row, "expires") <= ts
					) {
						return null
					}
					sql.exec("UPDATE oauth_grants SET kind='used' WHERE hash=?", hash)
					sql.exec(
						"INSERT INTO oauth_grants VALUES (?,?,?,?,NULL,'access',?),(?,?,?,?,NULL,'refresh',?)",
						command.access,
						session,
						family,
						command.binding,
						ts + 300_000,
						command.refresh,
						session,
						family,
						command.binding,
						rowNumber(row, "expires_at"),
					)
					return session
				}
			}
		})
	return { oauthGrant, openDashboard, getDashboard, listDashboards, revokeDashboard }
}
