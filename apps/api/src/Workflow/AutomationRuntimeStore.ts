import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import {
	addDecisionAnswers,
	decisionAnswersKey,
	isDecisionAnswersKey,
	keepLabelledAnswers,
	parseDecisionAnswers,
	parseDecisionLabels,
} from "./DecisionAnswers.ts"
import type { RunAnswers } from "./DecisionAnswers.ts"

const STATE_REVISION_KEY = "$checkfu:rev"
const STATE_APPLIED_KEY = "$checkfu:applied"
const MAX_STATE_APPLIED = 64
const decodeApplied = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

export interface ReplaceStateInput {
	/** Every key the state holds afterwards, each value as JSON. */
	readonly values: Readonly<Record<string, string>>
	/** Left out, the state is replaced whatever its revision. */
	readonly expected_revision?: number
	/** Names the change, so that a second try of an applied one changes nothing. */
	readonly call_id?: string
}

export interface ReplacedState {
	/** False when the state was at another revision than the one expected. */
	readonly replaced: boolean
	readonly revision: number
}

export const stateRevision = (stored: Readonly<Record<string, string>>): number => {
	const revision = Number(stored[STATE_REVISION_KEY] ?? 0)
	return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0
}

interface StateReplacementPlan {
	readonly answer: ReplacedState
	/** The rows the state holds afterwards, or null when there is nothing to write. */
	readonly rows: Readonly<Record<string, string>> | null
}

export const planStateReplacement = (
	stored: Readonly<Record<string, string>>,
	{ values, expected_revision, call_id }: ReplaceStateInput,
): StateReplacementPlan => {
	const revision = stateRevision(stored)
	const applied = Option.getOrElse(
		decodeApplied(stored[STATE_APPLIED_KEY]),
		(): ReadonlyArray<string> => [],
	)
	if (call_id !== undefined && applied.includes(call_id)) {
		return { answer: { replaced: true, revision }, rows: null }
	}
	if (expected_revision !== undefined && expected_revision !== revision) {
		return { answer: { replaced: false, revision }, rows: null }
	}
	const calls = call_id === undefined ? applied : [...applied, call_id]
	return {
		answer: { replaced: true, revision: revision + 1 },
		rows: {
			...values,
			...(calls.length === 0
				? {}
				: { [STATE_APPLIED_KEY]: JSON.stringify(calls.slice(-MAX_STATE_APPLIED)) }),
			[STATE_REVISION_KEY]: String(revision + 1),
		},
	}
}

export interface AutomationDetailsRecord {
	readonly description: string | null
	readonly agent_id: string
	readonly agent_version: number
	readonly agent_profile?: string | null
	readonly environment_id: string
	readonly text: string
	readonly schedule_json: string | null
	readonly polling_json: string | null
	readonly platform_config_json: string | null
	readonly session_inputs_json: string
	readonly metadata_json: string
	readonly parent_session_id: string | null
	readonly runs_count: number
	readonly revision: number
	readonly pause_reason: string | null
	readonly archived_at: number | null
	/** When a one-time schedule refused for capacity tries its slot again. */
	readonly schedule_retry_at: number | null
}

export interface AutomationVersionRecord {
	readonly version: number
	readonly name: string
	readonly description: string | null
	readonly agent_id: string
	readonly agent_version: number
	readonly agent_profile?: string | null
	readonly environment_id: string
	readonly text: string
	readonly schedule_json: string | null
	readonly graph_json: string
	readonly polling_json: string | null
	readonly platform_config_json: string | null
	readonly session_inputs_json: string
	readonly created_at: number
}

export interface AutomationDraftRecord {
	readonly base_version: number
	readonly definition_json: string
	readonly updated_at: number
}

export interface McpEventFiringRecord {
	readonly firing_id: string
	readonly subscription_id: string
	readonly event_id: string
	readonly run_id: string | null
	readonly payload_json: string
	readonly status: string
	readonly created_at: number
}

export interface AutomationRunDetailsRecord {
	readonly automation_version: number
	readonly trigger_type: string
	readonly delivery_body: string | null
	readonly delivery_sealed: boolean
	readonly delivery_erased: boolean
	readonly cancel_requested: boolean
	/** Set once a request of the run took a budget's spend to twice its limit; the run stops at its next step. */
	readonly spend_stopped: boolean
	readonly position_json: string
	readonly progress_json: string
	readonly recovery_json: string | null
}

const DEFAULT_AUTOMATION_DETAILS: AutomationDetailsRecord = {
	description: null,
	agent_id: "",
	agent_version: 0,
	environment_id: "",
	text: "",
	schedule_json: null,
	polling_json: null,
	platform_config_json: null,
	session_inputs_json: "{}",
	metadata_json: "{}",
	parent_session_id: null,
	runs_count: 0,
	revision: 1,
	pause_reason: null,
	archived_at: null,
	schedule_retry_at: null,
}

const DEFAULT_RUN_DETAILS: AutomationRunDetailsRecord = {
	automation_version: 1,
	trigger_type: "manual",
	delivery_body: null,
	delivery_sealed: false,
	delivery_erased: false,
	cancel_requested: false,
	spend_stopped: false,
	position_json: "{}",
	progress_json: "{}",
	recovery_json: null,
}

const decodeDetails = (row: SqlRow): AutomationDetailsRecord => ({
	description: rowNullableString(row, "description"),
	agent_id: rowString(row, "agent_id"),
	agent_version: rowNumber(row, "agent_version"),
	agent_profile: rowNullableString(row, "agent_profile"),
	environment_id: rowString(row, "environment_id"),
	text: rowString(row, "text"),
	schedule_json: rowNullableString(row, "schedule_json"),
	polling_json: rowNullableString(row, "polling_json"),
	platform_config_json: rowNullableString(row, "platform_config_json"),
	session_inputs_json: rowString(row, "session_inputs_json"),
	metadata_json: rowString(row, "metadata_json"),
	parent_session_id: rowNullableString(row, "parent_session_id"),
	runs_count: rowNumber(row, "runs_count"),
	revision: rowNumber(row, "revision"),
	pause_reason: rowNullableString(row, "pause_reason"),
	archived_at: rowNullableNumber(row, "archived_at"),
	schedule_retry_at: rowNullableNumber(row, "schedule_retry_at"),
})

const decodeVersion = (row: SqlRow): AutomationVersionRecord => ({
	version: rowNumber(row, "version"),
	name: rowString(row, "name"),
	description: rowNullableString(row, "description"),
	agent_id: rowString(row, "agent_id"),
	agent_version: rowNumber(row, "agent_version"),
	agent_profile: rowNullableString(row, "agent_profile"),
	environment_id: rowString(row, "environment_id"),
	text: rowString(row, "text"),
	schedule_json: rowNullableString(row, "schedule_json"),
	graph_json: rowString(row, "graph_json"),
	polling_json: rowNullableString(row, "polling_json"),
	platform_config_json: rowNullableString(row, "platform_config_json"),
	session_inputs_json: rowString(row, "session_inputs_json"),
	created_at: rowNumber(row, "created_at"),
})

const decodeFiring = (row: SqlRow): McpEventFiringRecord => ({
	firing_id: rowString(row, "firing_id"),
	subscription_id: rowString(row, "subscription_id"),
	event_id: rowString(row, "event_id"),
	run_id: rowNullableString(row, "run_id"),
	payload_json: rowString(row, "payload_json"),
	status: rowString(row, "status"),
	created_at: rowNumber(row, "created_at"),
})

const decodeRunDetails = (row: SqlRow): AutomationRunDetailsRecord => ({
	automation_version: rowNumber(row, "automation_version"),
	trigger_type: rowString(row, "trigger_type"),
	delivery_body: rowNullableString(row, "delivery_body"),
	delivery_sealed: rowNumber(row, "delivery_sealed") !== 0,
	delivery_erased: rowNumber(row, "delivery_erased") !== 0,
	cancel_requested: rowNumber(row, "cancel_requested") !== 0,
	spend_stopped: rowNumber(row, "spend_stopped") !== 0,
	position_json: rowString(row, "position_json"),
	progress_json: rowString(row, "progress_json"),
	recovery_json: rowNullableString(row, "recovery_json"),
})

export const makeAutomationRuntimeStore = (sql: DoSql, now: () => number) => {
	const ensureDetailsRow = () => {
		sql.exec("INSERT OR IGNORE INTO automation_details (id) VALUES (1)")
	}

	const getDetails = (): AutomationDetailsRecord => {
		const row = sqlOne(sql, "SELECT * FROM automation_details WHERE id = 1")
		return row === undefined ? DEFAULT_AUTOMATION_DETAILS : decodeDetails(row)
	}

	const patchDetailsInTransaction = (
		patch: Partial<AutomationDetailsRecord>,
	): AutomationDetailsRecord => {
		ensureDetailsRow()
		const current = getDetails()
		const next: AutomationDetailsRecord = {
			description: patch.description === undefined ? current.description : patch.description,
			agent_id: patch.agent_id ?? current.agent_id,
			agent_version: patch.agent_version ?? current.agent_version,
			agent_profile:
				patch.agent_profile === undefined ? (current.agent_profile ?? null) : patch.agent_profile,
			environment_id: patch.environment_id ?? current.environment_id,
			text: patch.text ?? current.text,
			schedule_json:
				patch.schedule_json === undefined ? current.schedule_json : patch.schedule_json,
			polling_json: patch.polling_json === undefined ? current.polling_json : patch.polling_json,
			platform_config_json:
				patch.platform_config_json === undefined
					? current.platform_config_json
					: patch.platform_config_json,
			session_inputs_json: patch.session_inputs_json ?? current.session_inputs_json,
			metadata_json: patch.metadata_json ?? current.metadata_json,
			parent_session_id:
				patch.parent_session_id === undefined ? current.parent_session_id : patch.parent_session_id,
			runs_count: patch.runs_count ?? current.runs_count,
			revision: patch.revision ?? current.revision,
			pause_reason: patch.pause_reason === undefined ? current.pause_reason : patch.pause_reason,
			archived_at: patch.archived_at === undefined ? current.archived_at : patch.archived_at,
			// A retry belongs to the schedule it was armed for.
			schedule_retry_at:
				patch.schedule_retry_at !== undefined
					? patch.schedule_retry_at
					: patch.schedule_json !== undefined && patch.schedule_json !== current.schedule_json
						? null
						: current.schedule_retry_at,
		}
		sql.exec(
			"UPDATE automation_details SET description = ?, agent_id = ?, agent_version = ?, agent_profile=?, environment_id = ?, text = ?, schedule_json = ?, polling_json = ?, platform_config_json = ?, session_inputs_json = ?, metadata_json = ?, parent_session_id = ?, runs_count = ?, revision = ?, pause_reason = ?, archived_at = ?, schedule_retry_at = ? WHERE id = 1",
			next.description,
			next.agent_id,
			next.agent_version,
			next.agent_profile ?? null,
			next.environment_id,
			next.text,
			next.schedule_json,
			next.polling_json,
			next.platform_config_json,
			next.session_inputs_json,
			next.metadata_json,
			next.parent_session_id,
			next.runs_count,
			next.revision,
			next.pause_reason,
			next.archived_at,
			next.schedule_retry_at,
		)
		return next
	}
	const patchDetails = (patch: Partial<AutomationDetailsRecord>) =>
		sql.transaction(() => patchDetailsInTransaction(patch))
	const recordVersion = (
		input: Omit<AutomationVersionRecord, "created_at">,
	): AutomationVersionRecord => {
		const ts = now()
		sql.exec(
			"INSERT OR REPLACE INTO automation_versions (version, name, description, agent_id, agent_version, agent_profile,environment_id, text, schedule_json, graph_json, polling_json, platform_config_json, session_inputs_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			input.version,
			input.name,
			input.description,
			input.agent_id,
			input.agent_version,
			input.agent_profile ?? null,
			input.environment_id,
			input.text,
			input.schedule_json,
			input.graph_json,
			input.polling_json,
			input.platform_config_json,
			input.session_inputs_json,
			ts,
		)
		return { ...input, created_at: ts }
	}

	const getVersion = (version: number): AutomationVersionRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM automation_versions WHERE version = ?", version)
		return row === undefined ? null : decodeVersion(row)
	}

	const listVersions = (limit = 50): ReadonlyArray<AutomationVersionRecord> =>
		sqlAll(
			sql,
			"SELECT * FROM automation_versions ORDER BY version DESC LIMIT ?",
			Math.max(1, Math.min(limit, 200)),
		).map(decodeVersion)

	const getDraft = (): AutomationDraftRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM automation_draft WHERE id = 1")
		return row === undefined
			? null
			: {
					base_version: rowNumber(row, "base_version"),
					definition_json: rowString(row, "definition_json"),
					updated_at: rowNumber(row, "updated_at"),
				}
	}

	const saveDraft = (baseVersion: number, definitionJson: string): AutomationDraftRecord => {
		const ts = now()
		sql.exec(
			"INSERT INTO automation_draft (id, base_version, definition_json, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET base_version = excluded.base_version, definition_json = excluded.definition_json, updated_at = excluded.updated_at",
			baseVersion,
			definitionJson,
			ts,
		)
		return { base_version: baseVersion, definition_json: definitionJson, updated_at: ts }
	}

	const discardDraft = (): void => {
		sql.exec("DELETE FROM automation_draft WHERE id = 1")
	}

	const getStateValues = () =>
		Object.fromEntries(
			sqlAll(sql, "SELECT key, value_json FROM automation_state_kv ORDER BY key ASC").map(
				(row) => [rowString(row, "key"), rowString(row, "value_json")] as const,
			),
		)

	const setStateValue = (key: string, valueJson: string): void => {
		sql.exec(
			"INSERT INTO automation_state_kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
			key,
			valueJson,
			now(),
		)
	}

	const resetStateValues = (): void => {
		sql.exec("DELETE FROM automation_state_kv")
	}

	const replaceState = (input: ReplaceStateInput): ReplacedState =>
		sql.transaction(() => {
			const { answer, rows } = planStateReplacement(getStateValues(), input)
			if (rows !== null) {
				resetStateValues()
				for (const [key, valueJson] of Object.entries(rows)) {
					setStateValue(key, valueJson)
				}
			}
			return answer
		})

	const getSamplePin = (): string | null => {
		const row = sqlOne(sql, "SELECT sample_json FROM automation_sample_pin WHERE id = 1")
		return row === undefined ? null : rowString(row, "sample_json")
	}

	const setSamplePin = (sampleJson: string | null): void => {
		if (sampleJson === null) {
			sql.exec("DELETE FROM automation_sample_pin WHERE id = 1")
			return
		}
		sql.exec(
			"INSERT INTO automation_sample_pin (id, sample_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET sample_json = excluded.sample_json, updated_at = excluded.updated_at",
			sampleJson,
			now(),
		)
	}

	const getDecisionFeedback = (decisionKey: string): string | null => {
		const row = sqlOne(
			sql,
			"SELECT labels_json FROM automation_decision_feedback WHERE decision_key = ?",
			decisionKey,
		)
		return row === undefined ? null : rowString(row, "labels_json")
	}

	const writeDecisionFeedback = (decisionKey: string, json: string): void => {
		sql.exec(
			"INSERT INTO automation_decision_feedback (decision_key, labels_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(decision_key) DO UPDATE SET labels_json = excluded.labels_json, updated_at = excluded.updated_at",
			decisionKey,
			json,
			now(),
		)
	}

	const changeDecisionAnswers = (
		decisionKey: string,
		change: (
			answers: ReturnType<typeof parseDecisionAnswers>,
		) => ReturnType<typeof parseDecisionAnswers>,
	): void => {
		const key = decisionAnswersKey(decisionKey)
		const stored = getDecisionFeedback(key)
		const next = keepLabelledAnswers(
			change(parseDecisionAnswers(stored)),
			parseDecisionLabels(getDecisionFeedback(decisionKey)),
		)
		if (
			next.erased.length > 0 ||
			Object.values(next.questions).some((runs) => Object.keys(runs).length > 0)
		) {
			writeDecisionFeedback(key, JSON.stringify(next))
		} else if (stored !== null) {
			sql.exec("DELETE FROM automation_decision_feedback WHERE decision_key = ?", key)
		}
	}

	const setDecisionFeedback = (decisionKey: string, labelsJson: string): void => {
		writeDecisionFeedback(decisionKey, labelsJson)
		changeDecisionAnswers(decisionKey, (answers) => answers)
	}

	const recordDecisionAnswers = (
		decisionKey: string,
		question: string,
		answers: RunAnswers,
	): void =>
		changeDecisionAnswers(decisionKey, (stored) => addDecisionAnswers(stored, question, answers))

	const forgetDecisionAnswers = (run: number): void => {
		for (const row of sqlAll(sql, "SELECT decision_key FROM automation_decision_feedback")) {
			const key = rowString(row, "decision_key")
			if (!isDecisionAnswersKey(key)) {
				changeDecisionAnswers(key, ({ questions, erased }) => ({
					questions,
					erased: [...erased, run],
				}))
			}
		}
	}

	const eraseDecisionFeedback = (): void => {
		sql.exec("DELETE FROM automation_decision_feedback")
	}

	const getSessionCursor = (cursorKey: string): string | null => {
		const row = sqlOne(
			sql,
			"SELECT cursor_json FROM automation_session_cursors WHERE cursor_key = ?",
			cursorKey,
		)
		return row === undefined ? null : rowString(row, "cursor_json")
	}

	const setSessionCursor = (cursorKey: string, cursorJson: string): void => {
		sql.exec(
			"INSERT INTO automation_session_cursors (cursor_key, cursor_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(cursor_key) DO UPDATE SET cursor_json = excluded.cursor_json, updated_at = excluded.updated_at",
			cursorKey,
			cursorJson,
			now(),
		)
	}

	// Compare the entire position: a status change can drain pending sessions without moving after.
	const commitSessionCursor = (key: string, expected: string | null, next: string): void =>
		sql.transaction(() => {
			if (getSessionCursor(key) === expected) {
				setSessionCursor(key, next)
			}
		})

	const recordMcpEventFiring = (input: {
		readonly firing_id: string
		readonly subscription_id: string
		readonly event_id: string
		readonly run_id: string | null
		readonly payload_json: string
		readonly status: string
	}): McpEventFiringRecord => {
		const ts = now()
		sql.exec(
			"INSERT OR IGNORE INTO mcp_event_firings (firing_id, subscription_id, event_id, run_id, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			input.firing_id,
			input.subscription_id,
			input.event_id,
			input.run_id,
			input.payload_json,
			input.status,
			ts,
		)
		const row = sqlOne(sql, "SELECT * FROM mcp_event_firings WHERE firing_id = ?", input.firing_id)
		if (row === undefined) {
			throw new Error(`Failed to store MCP event firing ${input.firing_id}`)
		}
		return decodeFiring(row)
	}

	const getMcpEventFiring = (firingId: string): McpEventFiringRecord | null => {
		const row = sqlOne(sql, "SELECT * FROM mcp_event_firings WHERE firing_id = ?", firingId)
		return row === undefined ? null : decodeFiring(row)
	}

	const redactMcpEventFiring = (firingId: string): boolean => {
		const row = sqlOne(sql, "SELECT firing_id FROM mcp_event_firings WHERE firing_id = ?", firingId)
		if (row === undefined) {
			return false
		}
		sql.exec(
			"UPDATE mcp_event_firings SET payload_json = '{}', status = 'redacted' WHERE firing_id = ?",
			firingId,
		)
		return true
	}

	const eraseMcpEventFiring = (firingId: string): boolean => {
		const row = sqlOne(sql, "SELECT firing_id FROM mcp_event_firings WHERE firing_id = ?", firingId)
		if (row === undefined) {
			return false
		}
		sql.exec("DELETE FROM mcp_event_firings WHERE firing_id = ?", firingId)
		return true
	}

	const listMcpEventFirings = (
		subscriptionId?: string,
		limit = 100,
	): ReadonlyArray<McpEventFiringRecord> =>
		subscriptionId === undefined
			? sqlAll(
					sql,
					"SELECT * FROM mcp_event_firings ORDER BY created_at DESC LIMIT ?",
					Math.max(1, Math.min(limit, 500)),
				).map(decodeFiring)
			: sqlAll(
					sql,
					"SELECT * FROM mcp_event_firings WHERE subscription_id = ? ORDER BY created_at DESC LIMIT ?",
					subscriptionId,
					Math.max(1, Math.min(limit, 500)),
				).map(decodeFiring)

	return {
		getDetails,
		patchDetails,
		patchDetailsInTransaction,
		recordVersion,
		getVersion,
		listVersions,
		getDraft,
		saveDraft,
		discardDraft,
		getStateValues,
		setStateValue,
		resetStateValues,
		replaceState,
		getSamplePin,
		setSamplePin,
		getDecisionFeedback,
		setDecisionFeedback,
		recordDecisionAnswers,
		forgetDecisionAnswers,
		eraseDecisionFeedback,
		getSessionCursor,
		commitSessionCursor,
		setSessionCursor,
		recordMcpEventFiring,
		getMcpEventFiring,
		redactMcpEventFiring,
		eraseMcpEventFiring,
		listMcpEventFirings,
	}
}

// A Durable Object row holds at most 2 MB. A UTF-16 code unit takes at most 3 bytes in UTF-8, so
// a chunk of this many code units always fits.
const PROGRESS_CHUNK_UNITS = 512 * 1024

const progressChunks = (text: string): ReadonlyArray<string> => {
	const chunks: Array<string> = []
	let start = 0
	while (start < text.length) {
		let end = Math.min(start + PROGRESS_CHUNK_UNITS, text.length)
		const last = text.charCodeAt(end - 1)
		// Never split a surrogate pair across two rows.
		if (end < text.length && last >= 0xd8_00 && last <= 0xdb_ff) {
			end -= 1
		}
		chunks.push(text.slice(start, end))
		start = end
	}
	return chunks
}

export type RunStepInput = {
	readonly nodeId: string
	readonly status: "running" | "completed" | "failed"
	readonly inputJson: string
	readonly outputJson?: string | null
	readonly error?: string | null
	readonly stepSchemaVersion?: number
}

export type RunDetailsPatch = Partial<AutomationRunDetailsRecord> & {
	readonly expectedPosition?: string
	readonly completedWait?: { readonly expectedPosition: string; readonly step: RunStepInput }
}

export const makeAutomationRunRuntimeStore = (
	sql: DoSql,
	recordStep: (step: RunStepInput) => void,
) => {
	// A run's progress lists every step and output, so a long run outgrows a single row. Progress
	// over one chunk lives in run_progress_chunks and the column is left empty.
	const readProgress = (column: string): string => {
		const chunks = sqlAll(sql, "SELECT chunk FROM run_progress_chunks ORDER BY seq")
		return chunks.length === 0 ? column : chunks.map((row) => rowString(row, "chunk")).join("")
	}

	const writeProgress = (progress: string): string => {
		sql.exec("DELETE FROM run_progress_chunks")
		if (progress.length <= PROGRESS_CHUNK_UNITS) {
			return progress
		}
		for (const [seq, chunk] of progressChunks(progress).entries()) {
			sql.exec("INSERT INTO run_progress_chunks (seq, chunk) VALUES (?, ?)", seq, chunk)
		}
		return ""
	}

	// The details row as it is stored: its progress column is empty while chunks hold the progress.
	const readRow = (): AutomationRunDetailsRecord | undefined => {
		const row = sqlOne(
			sql,
			"SELECT run_details.*, EXISTS (SELECT 1 FROM run_spend_stop) AS spend_stopped FROM run_details WHERE id = 1",
		)
		return row === undefined ? undefined : decodeRunDetails(row)
	}

	const getDetails = (): AutomationRunDetailsRecord => {
		const stored = readRow()
		return stored === undefined
			? DEFAULT_RUN_DETAILS
			: { ...stored, progress_json: readProgress(stored.progress_json) }
	}

	const patchDetails = (patch: RunDetailsPatch): AutomationRunDetailsRecord =>
		sql.transaction(() => {
			const stored = readRow()
			if (stored === undefined) {
				sql.exec("INSERT INTO run_details (id) VALUES (1)")
			}
			const current = stored ?? DEFAULT_RUN_DETAILS
			if (
				patch.expectedPosition !== undefined &&
				(current.cancel_requested || current.position_json !== patch.expectedPosition)
			) {
				return getDetails()
			}
			if (patch.completedWait !== undefined) {
				if (
					current.cancel_requested ||
					current.position_json !== patch.completedWait.expectedPosition
				) {
					return getDetails()
				}
				recordStep(patch.completedWait.step)
			}
			const next: AutomationRunDetailsRecord = {
				automation_version: patch.automation_version ?? current.automation_version,
				trigger_type: patch.trigger_type ?? current.trigger_type,
				delivery_body:
					patch.delivery_body === undefined ? current.delivery_body : patch.delivery_body,
				delivery_sealed: patch.delivery_sealed ?? current.delivery_sealed,
				delivery_erased: patch.delivery_erased ?? current.delivery_erased,
				cancel_requested: patch.cancel_requested ?? current.cancel_requested,
				spend_stopped: current.spend_stopped || patch.spend_stopped === true,
				position_json: patch.position_json ?? current.position_json,
				progress_json: patch.progress_json ?? readProgress(current.progress_json),
				recovery_json:
					patch.recovery_json === undefined ? current.recovery_json : patch.recovery_json,
			}
			sql.exec(
				"UPDATE run_details SET automation_version = ?, trigger_type = ?, delivery_body = ?, delivery_sealed = ?, delivery_erased = ?, cancel_requested = ?, position_json = ?, progress_json = ?, recovery_json = ? WHERE id = 1",
				next.automation_version,
				next.trigger_type,
				next.delivery_body,
				next.delivery_sealed ? 1 : 0,
				next.delivery_erased ? 1 : 0,
				next.cancel_requested ? 1 : 0,
				next.position_json,
				patch.progress_json === undefined
					? current.progress_json
					: writeProgress(patch.progress_json),
				next.recovery_json,
			)
			if (next.spend_stopped && !current.spend_stopped) {
				sql.exec("INSERT INTO run_spend_stop (id) VALUES (1)")
			}
			return next
		})

	const eraseRuntimeTables = (): void => {
		sql.exec("DELETE FROM run_details")
		sql.exec("DELETE FROM run_spend_stop")
		sql.exec("DELETE FROM run_progress_chunks")
	}

	return {
		getDetails,
		patchDetails,
		eraseRuntimeTables,
	}
}
