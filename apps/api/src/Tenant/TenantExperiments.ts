import * as Schema from "effect/Schema"
import { rowString, rowNumber, sqlAll, sqlOne } from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"
import { moveFollowingProfiles } from "./TenantAgentProfiles.ts"

const state = Schema.decodeUnknownSync(
	Schema.Literals(["draft", "running", "promoted", "discarded"]),
)
const experiment = (r: SqlRow) => ({
	id: rowString(r, "id"),
	state: state(rowString(r, "state")),
	baseline: rowNumber(r, "baseline"),
	candidate: rowNumber(r, "baseline") + 1,
	share: rowNumber(r, "share"),
	confirmation: rowString(r, "confirmation"),
	draft_hash: rowString(r, "draft_hash"),
})

/** Checked as part of the same transaction that publishes or restores a version. */
export type ExperimentChange = { readonly confirmation: string; readonly next: string } & (
	| { readonly type: "apply"; readonly draft: string }
	| { readonly type: "discard" | "undo" }
)

/** Only the experiment that owns a running split can replace the head. */
export const admitPublication = (
	sql: DoSql,
	agent: string,
	version: number,
	draft: string,
	change?: ExperimentChange,
) => {
	if (change === undefined) {
		return !sqlOne(
			sql,
			"SELECT 1 FROM agent_experiments WHERE agent_id=? AND state='running'",
			agent,
		)
	}
	if (change.type === "apply" && change.draft !== draft) {
		return false
	}
	const from = change.type === "apply" ? "draft" : change.type === "undo" ? "promoted" : "running"
	return (
		sqlOne(
			sql,
			`UPDATE agent_experiments SET state=?,confirmation=? WHERE agent_id=? AND confirmation=? AND state=? AND baseline=? AND rowid=(SELECT MAX(rowid) FROM agent_experiments WHERE agent_id=?) RETURNING id`,
			change.type === "apply" ? "running" : "discarded",
			change.next,
			agent,
			change.confirmation,
			from,
			change.type === "apply" ? version : version - 1,
			agent,
		) !== undefined
	)
}

/** Store traffic assignments separately so explicitly pinned sessions never enter results. */
export const makeExperiments = (sql: DoSql) => ({
	planExperiment: (
		workspace: string,
		agent: string,
		version: number,
		draft: string,
		hash: string,
		share: number,
		id: string,
		token: string,
	) =>
		sqlOne(
			sql,
			`INSERT INTO agent_experiments(workspace_id,agent_id,baseline,share,id,state,confirmation,draft_hash)
 SELECT workspace_id,id,version,?,?, 'draft',?,? FROM agents_v2
 WHERE workspace_id=? AND id=? AND version=? AND draft_json=? AND status='active'
 AND NOT EXISTS(SELECT 1 FROM agent_experiments WHERE agent_id=? AND state IN ('draft','running')) RETURNING id`,
			share,
			id,
			token,
			hash,
			workspace,
			agent,
			version,
			draft,
			agent,
		) !== undefined,
	getExperiment: (workspace: string, agent: string, id?: string) => {
		const row = sqlOne(
			sql,
			"SELECT * FROM agent_experiments WHERE workspace_id=? AND agent_id=? AND (? IS NULL OR id=?) ORDER BY rowid DESC LIMIT 1",
			workspace,
			agent,
			id ?? null,
			id ?? null,
		)
		return row ? experiment(row) : null
	},
	finishExperiment: (
		workspace: string,
		agent: string,
		action: "promote" | "discard",
		confirmation: string,
		next: string,
	) =>
		sql.transaction(() => {
			const finished = sqlOne(
				sql,
				`UPDATE agent_experiments SET state=?,confirmation=? WHERE workspace_id=? AND agent_id=? AND confirmation=? AND state=? RETURNING *`,
				action === "promote" ? "promoted" : "discarded",
				next,
				workspace,
				agent,
				confirmation,
				action === "promote" ? "running" : "draft",
			)
			if (finished === undefined) {
				return false
			}
			if (action === "promote") {
				moveFollowingProfiles(sql, workspace, agent, experiment(finished).candidate)
			}
			return true
		}),
	recordExperimentSession: (experimentId: string, session: string, version: number) => {
		sql.exec(
			"INSERT OR REPLACE INTO experiment_sessions(experiment_id,session_id,version) VALUES(?,?,?)",
			experimentId,
			session,
			version,
		)
	},
	experimentGoals: (workspace: string, id: string) =>
		sqlAll(
			sql,
			`SELECT r.agent_version AS version, j.key AS goal, COUNT(*) AS runs,SUM(j.value) AS hits
 FROM experiment_sessions s JOIN runs_index r ON s.session_id=r.session_id AND s.version=r.agent_version,json_each(r.goal_results) j
 WHERE s.experiment_id=? AND r.workspace_id=? AND r.turn>=1 GROUP BY r.agent_version,j.key ORDER BY j.key,r.agent_version`,
			id,
			workspace,
		).map((row) => ({
			version: rowNumber(row, "version"),
			goal_id: rowString(row, "goal"),
			runs: rowNumber(row, "runs"),
			hits: rowNumber(row, "hits"),
		})),
})
