import { RunGoalConfig } from "@checkfu/sdk/RunGoal"
import * as Schema from "effect/Schema"
import { rowString, rowNumber, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import { NOT_AN_EVAL_CASE } from "./TenantRunIndex.ts"

const config = Schema.fromJsonString(RunGoalConfig)
const decode = Schema.decodeUnknownSync(config)
const encode = Schema.encodeSync(config)
const dayMs = 86_400_000
const pageSize = 100

/** Workspace goal definitions and daily measurements over retained runs. */
export const makeTenantGoals = (sql: DoSql) => ({
	createGoal: (workspace: string, id: string, goal: RunGoalConfig, now: number) =>
		sqlOne(
			sql,
			"INSERT INTO goals (workspace_id,id,agent_id,config,created_at) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM goals WHERE workspace_id=?) < 50 RETURNING id",
			workspace,
			id,
			goal.agent_id,
			encode(goal),
			now,
			workspace,
		) !== undefined,
	listGoals: (workspace: string, agent?: string) =>
		sqlAll(
			sql,
			"SELECT id,config,created_at FROM goals WHERE workspace_id=? AND (? IS NULL OR agent_id=?) ORDER BY created_at,id",
			workspace,
			agent ?? null,
			agent ?? null,
		).map((row) => ({
			id: rowString(row, "id"),
			created_at: rowNumber(row, "created_at"),
			...decode(rowString(row, "config")),
		})),
	deleteGoal: (workspace: string, id: string) =>
		sqlOne(sql, "DELETE FROM goals WHERE workspace_id=? AND id=? RETURNING id", workspace, id) !==
		undefined,
	goalRate: (
		workspace: string,
		id: string,
		after: { readonly day: number; readonly version: number } | null,
	) => {
		const goal = sqlOne(
			sql,
			"SELECT agent_id FROM goals WHERE workspace_id=? AND id=?",
			workspace,
			id,
		)
		if (goal === undefined) {
			return null
		}
		const rows = sqlAll(
			sql,
			`WITH measured AS (
 SELECT finished_at / ${dayMs} AS day, agent_version, json_extract(goal_results, ?) AS hit FROM runs_index
 WHERE workspace_id=? AND agent_id=? AND turn>=1 AND ${NOT_AN_EVAL_CASE}
 )
 SELECT day,agent_version,COUNT(*) AS runs,SUM(hit) AS hits FROM measured
 WHERE hit IS NOT NULL AND (day,agent_version)<(?,?)
 GROUP BY day,agent_version ORDER BY day DESC,agent_version DESC LIMIT ?`,
			`$.${id}`,
			workspace,
			rowString(goal, "agent_id"),
			workspace,
			after?.day ?? Number.MAX_SAFE_INTEGER,
			after?.version ?? Number.MAX_SAFE_INTEGER,
			pageSize + 1,
		)
		const data = rows.slice(0, pageSize).map((row) => {
			const runs = rowNumber(row, "runs")
			const hits = rowNumber(row, "hits")
			return {
				day: rowNumber(row, "day"),
				agent_version: rowNumber(row, "agent_version"),
				runs,
				hits,
				rate: hits / runs,
			}
		})
		return { data, more: rows.length > pageSize }
	},
})
