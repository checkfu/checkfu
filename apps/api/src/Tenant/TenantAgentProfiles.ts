import { rowString, rowNumber, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"

const profile = (row: SqlRow) => ({
	name: rowString(row, "name"),
	version: rowNumber(row, "version"),
	generation: rowNumber(row, "generation"),
	...(rowNumber(row, "follow_latest") === 1 ? { follow: "latest" as const } : {}),
})

/** Moves the profiles that follow the latest version. A candidate is not the latest until its experiment promotes it. */
export const moveFollowingProfiles = (
	sql: DoSql,
	workspace: string,
	agent: string,
	version: number,
) =>
	sql.exec(
		"UPDATE agent_profiles SET version=?,generation=generation+1 WHERE workspace_id=? AND agent_id=? AND follow_latest=1 AND version<>?",
		version,
		workspace,
		agent,
		version,
	)

/** Named pins change atomically with an explicit move or a followed publication. */
export const makeAgentProfiles = (sql: DoSql) => ({
	agentProfiles: (workspace: string, agent: string, name: string | null) =>
		sqlAll(
			sql,
			"SELECT * FROM agent_profiles WHERE workspace_id=? AND agent_id=? AND (? IS NULL OR name=?) ORDER BY name",
			workspace,
			agent,
			name,
			name,
		).map(profile),
	saveAgentProfile: (
		workspace: string,
		agent: string,
		name: string,
		version: number | null,
		generation: number | null,
	) =>
		sql.transaction(() => {
			const head = sqlOne(
				sql,
				"SELECT COALESCE((SELECT baseline FROM agent_experiments WHERE agent_id=agents_v2.id AND state='running'),version) AS version FROM agents_v2 WHERE workspace_id=? AND id=? AND status='active'",
				workspace,
				agent,
			)
			if (head === undefined) {
				return { status: "missing" as const }
			}
			const pinned = version ?? rowNumber(head, "version")
			if (
				!sqlOne(
					sql,
					"SELECT 1 FROM agent_versions_v2 WHERE workspace_id=? AND agent_id=? AND version=?",
					workspace,
					agent,
					pinned,
				)
			) {
				return { status: "missing" as const }
			}
			const latest = version === null ? 1 : 0
			const saved =
				generation === null
					? sqlOne(
							sql,
							"INSERT OR IGNORE INTO agent_profiles(workspace_id,agent_id,name,version,generation,follow_latest) SELECT ?,?,?,?,1,? WHERE (SELECT COUNT(*) FROM agent_profiles WHERE workspace_id=? AND agent_id=?)<50 RETURNING *",
							workspace,
							agent,
							name,
							pinned,
							latest,
							workspace,
							agent,
						)
					: sqlOne(
							sql,
							"UPDATE agent_profiles SET version=?,follow_latest=?,generation=generation+1 WHERE workspace_id=? AND agent_id=? AND name=? AND generation=? RETURNING *",
							pinned,
							latest,
							workspace,
							agent,
							name,
							generation,
						)
			return saved === undefined
				? { status: "conflict" as const }
				: { status: "ok" as const, profile: profile(saved) }
		}),
})
