import { rowNumber, rowString, rowNullableString, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"

/** Sessions belong to the signing-in credential. Only the digest of each bearer is retained. */
export const makeDashboardStore = (sql: DoSql, now: () => number) => {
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
			"SELECT id,principal,member_id,workspace_id FROM dashboard_sessions WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?",
			hash,
			now(),
		)
		return row === undefined
			? null
			: {
					id: rowString(row, "id"),
					principal: rowString(row, "principal"),
					member: rowNullableString(row, "member_id"),
					workspace: rowNullableString(row, "workspace_id"),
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
	return { openDashboard, getDashboard, listDashboards, revokeDashboard }
}
