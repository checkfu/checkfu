import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"
import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"

/** One version of an eval set as stored: its cases and graders are JSON the handlers decode. */
export interface EvalSetRow {
	readonly id: string
	readonly name: string
	readonly version: number
	readonly case_count: number
	readonly body_json: string
	readonly created_at: number
	readonly updated_at: number
}

/** An eval set in a list, without its cases. */
export type EvalSetSummaryRow = Omit<EvalSetRow, "body_json">

/** An Idempotency-Key as stored: its hash, and the hash of the request it was first sent with. */
export interface EvalRunKey {
	readonly key_hash: string
	readonly fingerprint: string
}

/** The run a key already started, null when it started none, or that the key belongs to another request. */
export type EvalRunClaim =
	| { readonly ok: true; readonly id: string | null }
	| { readonly ok: false; readonly error: "idempotency_reused" }

/** An eval run as stored: the session each case started in, and its graded results once every case settled. */
export interface EvalRunRow {
	readonly id: string
	readonly eval_set_id: string
	readonly eval_set_version: number
	readonly agent_id: string
	readonly agent_version: number
	/** The instructions each case ran with in place of the agent version's, or null for the version's own. */
	readonly system_override: string | null
	readonly cases_json: string
	readonly results_json: string | null
	readonly created_at: number
	readonly completed_at: number | null
}

const summaryOf = (row: SqlRow): EvalSetSummaryRow => ({
	id: rowString(row, "id"),
	name: rowString(row, "name"),
	version: rowNumber(row, "version"),
	case_count: rowNumber(row, "case_count"),
	created_at: rowNumber(row, "created_at"),
	updated_at: rowNumber(row, "updated_at"),
})

const runOf = (row: SqlRow): EvalRunRow => ({
	id: rowString(row, "id"),
	eval_set_id: rowString(row, "eval_set_id"),
	eval_set_version: rowNumber(row, "eval_set_version"),
	agent_id: rowString(row, "agent_id"),
	agent_version: rowNumber(row, "agent_version"),
	system_override: rowNullableString(row, "system_override"),
	cases_json: rowString(row, "cases_json"),
	results_json: rowNullableString(row, "results_json"),
	created_at: rowNumber(row, "created_at"),
	completed_at: rowNullableNumber(row, "completed_at"),
})

const SET_COLUMNS = "s.id, s.name, v.version, v.case_count, v.body_json, s.created_at, s.updated_at"

const LISTED_RUN_COLUMNS = `id, eval_set_id, eval_set_version, agent_id, agent_version, system_override, cases_json, created_at, completed_at,
	CASE WHEN results_json IS NULL THEN NULL ELSE (
		SELECT json_group_array(json_set(value, '$.text', NULL, '$.grades', json('[]'))) FROM json_each(results_json)
	) END AS results_json`

/** Eval sets, their versions and eval runs in a workspace's tenant SQLite. */
export const makeTenantEvalStore = (sql: DoSql, now: () => number) => {
	const readEvalSet = (workspaceId: string, id: string, version?: number): EvalSetRow | null => {
		const row = sqlOne(
			sql,
			`SELECT ${SET_COLUMNS} FROM eval_sets s JOIN eval_set_versions v ON v.eval_set_id = s.id
			WHERE s.workspace_id = ? AND s.id = ? AND v.version = COALESCE(?, s.version)`,
			workspaceId,
			id,
			version ?? null,
		)
		return row === undefined ? null : { ...summaryOf(row), body_json: rowString(row, "body_json") }
	}

	const createEvalSet = (input: {
		readonly workspace_id: string
		readonly id: string
		readonly name: string
		readonly case_count: number
		readonly body_json: string
	}): EvalSetRow => {
		const at = now()
		sql.exec(
			"INSERT INTO eval_sets (id, workspace_id, name, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
			input.id,
			input.workspace_id,
			input.name,
			at,
			at,
		)
		sql.exec(
			"INSERT INTO eval_set_versions (eval_set_id, version, case_count, body_json, created_at) VALUES (?, 1, ?, ?, ?)",
			input.id,
			input.case_count,
			input.body_json,
			at,
		)
		return {
			id: input.id,
			name: input.name,
			version: 1,
			case_count: input.case_count,
			body_json: input.body_json,
			created_at: at,
			updated_at: at,
		}
	}

	// A new body makes the next version; a rename alone keeps the version.
	const updateEvalSet = (input: {
		readonly workspace_id: string
		readonly id: string
		readonly name?: string
		readonly body?: {
			readonly expected_version: number
			readonly case_count: number
			readonly body_json: string
		}
	}) =>
		sql.transaction(() => {
			const current = readEvalSet(input.workspace_id, input.id)
			if (current === null) {
				return { status: "missing" } as const
			}
			if (input.body !== undefined && input.body.expected_version !== current.version) {
				return { status: "changed" } as const
			}
			const at = now()
			const version = input.body === undefined ? current.version : current.version + 1
			if (input.body !== undefined) {
				sql.exec(
					"INSERT INTO eval_set_versions (eval_set_id, version, case_count, body_json, created_at) VALUES (?, ?, ?, ?, ?)",
					input.id,
					version,
					input.body.case_count,
					input.body.body_json,
					at,
				)
			}
			sql.exec(
				"UPDATE eval_sets SET name = ?, version = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
				input.name ?? current.name,
				version,
				at,
				input.workspace_id,
				input.id,
			)
			return {
				status: "saved",
				row: {
					...current,
					name: input.name ?? current.name,
					version,
					updated_at: at,
					case_count: input.body?.case_count ?? current.case_count,
					body_json: input.body?.body_json ?? current.body_json,
				},
			} as const
		})

	// The runs of a deleted set keep only their session ids, which `without_eval_cases` reads to tell their traffic from users'.
	const stripEvalRuns = (workspaceId: string, evalSetId: string): void => {
		sql.exec(
			`UPDATE eval_runs SET results_json = NULL, system_override = NULL, completed_at = COALESCE(completed_at, ?),
			cases_json = (SELECT json_group_array(json_object('session_id', json_extract(value, '$.session_id'))) FROM json_each(cases_json))
			WHERE workspace_id = ? AND eval_set_id = ?`,
			now(),
			workspaceId,
			evalSetId,
		)
	}

	const deleteEvalSet = (workspaceId: string, id: string): boolean =>
		sql.transaction(() => {
			if (readEvalSet(workspaceId, id) === null) {
				return false
			}
			stripEvalRuns(workspaceId, id)
			sql.exec("DELETE FROM eval_set_versions WHERE eval_set_id = ?", id)
			sql.exec("DELETE FROM eval_sets WHERE workspace_id = ? AND id = ?", workspaceId, id)
			return true
		})

	// Newest first; the page token is the last row's created_at and id.
	const listEvalSets = (
		workspaceId: string,
		options: {
			readonly after?: { readonly created_at: number; readonly id: string }
			readonly limit: number
		},
	): ReadonlyArray<EvalSetSummaryRow> =>
		sqlAll(
			sql,
			`SELECT s.id, s.name, s.version, v.case_count, s.created_at, s.updated_at
			FROM eval_sets s JOIN eval_set_versions v ON v.eval_set_id = s.id AND v.version = s.version
			WHERE s.workspace_id = ? AND (? IS NULL OR s.created_at < ? OR (s.created_at = ? AND s.id < ?))
			ORDER BY s.created_at DESC, s.id DESC LIMIT ?`,
			workspaceId,
			options.after?.created_at ?? null,
			options.after?.created_at ?? null,
			options.after?.created_at ?? null,
			options.after?.id ?? null,
			options.limit,
		).map(summaryOf)

	const claimedEvalRun = (key: EvalRunKey): EvalRunClaim => {
		const claim = sqlOne(
			sql,
			"SELECT fingerprint, resource_id FROM idempotency_keys WHERE scope = 'eval_run.create' AND key_hash = ?",
			key.key_hash,
		)
		if (claim === undefined) {
			return { ok: true, id: null }
		}
		return rowString(claim, "fingerprint") === key.fingerprint
			? { ok: true, id: rowString(claim, "resource_id") }
			: { ok: false, error: "idempotency_reused" }
	}

	const insertEvalRun = (input: {
		readonly created_at: number
		readonly workspace_id: string
		readonly id: string
		readonly eval_set_id: string
		readonly eval_set_version: number
		readonly agent_id: string
		readonly agent_version: number
		readonly system_override: string | null
		readonly cases_json: string
	}) => {
		sql.exec(
			"INSERT INTO eval_runs (id, workspace_id, eval_set_id, eval_set_version, agent_id, agent_version, system_override, cases_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			input.id,
			input.workspace_id,
			input.eval_set_id,
			input.eval_set_version,
			input.agent_id,
			input.agent_version,
			input.system_override,
			input.cases_json,
			input.created_at,
		)
		// The set can be deleted while the run's cases are being launched.
		if (readEvalSet(input.workspace_id, input.eval_set_id) === null) {
			stripEvalRuns(input.workspace_id, input.eval_set_id)
		}
	}

	// Of two requests with one key, the second is told the first one's run and stores none.
	const createEvalRun = (
		input: Parameters<typeof insertEvalRun>[0],
		key?: EvalRunKey,
	): EvalRunClaim =>
		sql.transaction(() => {
			const claim = key === undefined ? undefined : claimedEvalRun(key)
			if (claim !== undefined && (!claim.ok || claim.id !== null)) {
				return claim
			}
			insertEvalRun(input)
			if (key !== undefined) {
				sql.exec(
					"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES ('eval_run.create', ?, ?, ?, '{}', ?)",
					key.key_hash,
					key.fingerprint,
					input.id,
					input.created_at,
				)
			}
			return { ok: true, id: input.id }
		})

	const getEvalRun = (
		workspaceId: string,
		id: string,
		settledSessionId?: string,
	): EvalRunRow | null => {
		if (
			settledSessionId !== undefined &&
			sqlOne(
				sql,
				`
			SELECT 1 FROM eval_runs WHERE workspace_id = ? AND id = ? AND results_json IS NULL
			AND (EXISTS (
				SELECT 1 FROM json_each(cases_json) AS launch
				WHERE json_extract(launch.value, '$._tag') = 'Refused' AND json_extract(launch.value, '$.session_id') = ?
			) OR ? = (
				SELECT done.session_id FROM json_each(cases_json) AS launch
				JOIN runs_index AS done ON done.session_id = json_extract(launch.value, '$.session_id') AND done.workspace_id = eval_runs.workspace_id
				WHERE json_extract(launch.value, '$._tag') = 'Started'
				ORDER BY done.rowid DESC LIMIT 1
			))
			AND NOT EXISTS (
				SELECT 1 FROM json_each(cases_json) AS launch
				WHERE json_extract(launch.value, '$._tag') = 'Started'
				AND NOT EXISTS (SELECT 1 FROM runs_index WHERE session_id = json_extract(launch.value, '$.session_id') AND workspace_id = eval_runs.workspace_id)
			)`,
				workspaceId,
				id,
				settledSessionId,
				settledSessionId,
			) === undefined
		) {
			return null
		}
		const row = sqlOne(
			sql,
			"SELECT id, eval_set_id, eval_set_version, agent_id, agent_version, system_override, cases_json, results_json, created_at, completed_at FROM eval_runs WHERE workspace_id = ? AND id = ?",
			workspaceId,
			id,
		)
		return row === undefined ? null : runOf(row)
	}

	// Results are written once, when every case has settled; a later write is ignored.
	const completeEvalRun = (input: {
		readonly workspace_id: string
		readonly id: string
		readonly completed_at: number
		readonly results_json: string
	}): void => {
		sql.exec(
			"UPDATE eval_runs SET results_json = ?, completed_at = ? WHERE workspace_id = ? AND id = ? AND completed_at IS NULL",
			input.results_json,
			input.completed_at,
			input.workspace_id,
			input.id,
		)
	}

	// One set's runs, newest first; the page token is the last row's created_at and id. A result comes without its
	// reply and grades: a page of runs with long replies would not fit in one call between Durable Objects.
	const listEvalRuns = (
		workspaceId: string,
		evalSetId: string,
		options: {
			readonly after?: { readonly created_at: number; readonly id: string }
			readonly limit: number
			readonly suggestion?: {
				readonly agent_id: string
				readonly agent_version: number
				readonly eval_set_version: number
				readonly systems: ReadonlyArray<string>
			}
		},
	): ReadonlyArray<EvalRunRow> => {
		const scope = options.suggestion
		if (scope) {
			return [null, ...scope.systems].slice(0, options.limit).flatMap((system) =>
				sqlAll(
					sql,
					`SELECT ${LISTED_RUN_COLUMNS} FROM eval_runs WHERE workspace_id = ? AND eval_set_id = ?
					AND eval_set_version = ? AND agent_id = ? AND agent_version = ? AND system_override IS ?
					ORDER BY created_at DESC, id DESC LIMIT 1`,
					workspaceId,
					evalSetId,
					scope.eval_set_version,
					scope.agent_id,
					scope.agent_version,
					system,
				).map(runOf),
			)
		}
		return sqlAll(
			sql,
			`SELECT ${LISTED_RUN_COLUMNS}
			FROM eval_runs WHERE workspace_id = ? AND eval_set_id = ?
			AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
			ORDER BY created_at DESC, id DESC LIMIT ?`,
			workspaceId,
			evalSetId,
			options.after?.created_at ?? null,
			options.after?.created_at ?? null,
			options.after?.created_at ?? null,
			options.after?.id ?? null,
			options.limit,
		).map(runOf)
	}

	// The first read to grade a settled case keeps its grades; a read that started from older launches writes nothing.
	const keepEvalCaseGrades = (input: {
		readonly workspace_id: string
		readonly id: string
		readonly before: string
		readonly after: string
	}): boolean => {
		return (
			sqlOne(
				sql,
				"UPDATE eval_runs SET cases_json = ? WHERE workspace_id = ? AND id = ? AND cases_json = ? AND completed_at IS NULL RETURNING 1",
				input.after,
				input.workspace_id,
				input.id,
				input.before,
			) !== undefined
		)
	}

	return {
		createEvalSet,
		getEvalSet: readEvalSet,
		updateEvalSet,
		deleteEvalSet,
		listEvalSets,
		claimedEvalRun,
		createEvalRun,
		getEvalRun,
		listEvalRuns,
		completeEvalRun,
		keepEvalCaseGrades,
	}
}

/** The eval set and run operations a workspace's tenant store answers. */
export type TenantEvalStore = ReturnType<typeof makeTenantEvalStore>
