import { ALARM_JOBS_STATEMENTS } from "../Sqlite/AlarmJobs.ts"
import type { DoMigration } from "../Sqlite/Migrations.ts"

/** Append-only SQLite schema migrations applied inside each `SessionDO`. */
export const SESSION_MIGRATIONS: ReadonlyArray<DoMigration> = [
	{
		version: 1,
		name: "initial_session_schema",
		statements: [
			"CREATE TABLE IF NOT EXISTS session_meta (id INTEGER PRIMARY KEY CHECK (id = 1), session_id TEXT NOT NULL, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_version INTEGER NOT NULL, environment_id TEXT NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL, lineage_id TEXT NOT NULL, ref_name TEXT NOT NULL, harness_home_ref TEXT NOT NULL, parent_session_id TEXT, state_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, turn INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, spillover_r2_key TEXT, bytes INTEGER NOT NULL, commit_id TEXT, created_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS events_turn_idx ON events (turn, seq)",
			"CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, turn INTEGER NOT NULL, status TEXT NOT NULL, stop_reason TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, last_heartbeat_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS steps (step_seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, turn INTEGER NOT NULL, step_schema_version INTEGER NOT NULL, kind TEXT NOT NULL, commit_id TEXT, payload_json TEXT NOT NULL, spillover_r2_key TEXT, compaction_summary TEXT, created_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS steps_turn_idx ON steps (turn, step_seq)",
			"CREATE TABLE IF NOT EXISTS pending_inputs (seq INTEGER PRIMARY KEY AUTOINCREMENT, input_id TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS children (child_session_id TEXT PRIMARY KEY, parent_turn INTEGER NOT NULL, branch_ref TEXT NOT NULL UNIQUE, harness TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, finished_at INTEGER)",
			"CREATE TABLE IF NOT EXISTS tenant_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload_json TEXT NOT NULL, queued_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, last_error TEXT)",
			"CREATE INDEX IF NOT EXISTS tenant_outbox_due_idx ON tenant_outbox (next_attempt_at ASC, seq ASC)",
			...ALARM_JOBS_STATEMENTS,
		],
	},
	{
		version: 2,
		name: "session_full_runtime_tables",
		statements: [
			"CREATE TABLE IF NOT EXISTS session_details (id INTEGER PRIMARY KEY CHECK (id = 1), title TEXT, metadata_json TEXT NOT NULL DEFAULT '{}', overrides_json TEXT NOT NULL DEFAULT '{}', resources_json TEXT NOT NULL DEFAULT '[]', system_context_json TEXT NOT NULL DEFAULT '{}', runtime_json TEXT, archived INTEGER NOT NULL DEFAULT 0, archived_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, initial_messages_remaining INTEGER NOT NULL DEFAULT 0, model_spend_limit_json TEXT, open_model_request_id TEXT, model_requests_started INTEGER NOT NULL DEFAULT 0, awaiting_ids_json TEXT NOT NULL DEFAULT '[]', paused INTEGER NOT NULL DEFAULT 0, asked_calls INTEGER NOT NULL DEFAULT 0, interrupted INTEGER NOT NULL DEFAULT 0, model_spend_stop TEXT)",
			"CREATE TABLE IF NOT EXISTS tool_confirmations (id TEXT PRIMARY KEY, turn INTEGER NOT NULL, tool_use_id TEXT NOT NULL, tool_name TEXT NOT NULL, server_name TEXT, input_json TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, approved INTEGER, result_json TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS tool_confirmations_turn_idx ON tool_confirmations (turn, status)",
			"CREATE TABLE IF NOT EXISTS session_outputs (turn INTEGER PRIMARY KEY, saved_json TEXT NOT NULL, skipped_json TEXT NOT NULL, saved_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS session_model_requests (request_id TEXT PRIMARY KEY, turn INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost_micro_usd INTEGER NOT NULL DEFAULT 0, priced INTEGER NOT NULL DEFAULT 1, pricing_json TEXT NOT NULL DEFAULT '{}', started_at INTEGER NOT NULL, settled_at INTEGER)",
			"CREATE TABLE IF NOT EXISTS session_idempotency (key_hash TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
		],
	},
	{
		version: 3,
		name: "session_durable_deletion_marker",
		statements: [
			"CREATE TABLE IF NOT EXISTS session_deletion (id INTEGER PRIMARY KEY CHECK (id = 1), payload_json TEXT NOT NULL, requested_at INTEGER NOT NULL)",
		],
	},
	{
		version: 4,
		name: "session_idempotency_created_at_index",
		statements: [
			"CREATE INDEX IF NOT EXISTS session_idempotency_created_at_idx ON session_idempotency (created_at ASC, key_hash ASC)",
		],
	},
	{
		version: 5,
		name: "session_spend_stop_in_turn_state",
		statements: ["ALTER TABLE session_details DROP COLUMN model_spend_stop"],
	},
	{
		version: 6,
		name: "session_model_request_reported_cost",
		statements: [
			"ALTER TABLE session_model_requests ADD COLUMN cost_reported INTEGER NOT NULL DEFAULT 0",
		],
	},
	{
		version: 7,
		name: "session_steered_inputs",
		statements: [
			"CREATE TABLE IF NOT EXISTS steered_inputs (seq INTEGER PRIMARY KEY AUTOINCREMENT, input_id TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
		],
	},
	{
		version: 8,
		name: "session_run_records",
		statements: [
			"CREATE TABLE IF NOT EXISTS run_records (turn INTEGER PRIMARY KEY, record_json TEXT NOT NULL)",
		],
	},
	{
		version: 9,
		name: "session_drop_children",
		statements: ["DROP TABLE IF EXISTS children"],
	},
	{
		version: 10,
		name: "session_action_expiry",
		statements: ["ALTER TABLE tool_confirmations ADD COLUMN expires_at INTEGER"],
	},
	{
		version: 11,
		name: "session_tool_callbacks",
		statements: ["ALTER TABLE tool_confirmations ADD COLUMN callback_hash TEXT"],
	},
	{
		version: 12,
		name: "session_tombstone",
		statements: [
			"CREATE TABLE IF NOT EXISTS session_tombstone (id INTEGER PRIMARY KEY CHECK (id = 1), deleted_at INTEGER NOT NULL)",
		],
	},
	{
		version: 13,
		name: "session_subagents",
		statements: [
			"CREATE TABLE IF NOT EXISTS subagent_sessions (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL UNIQUE, turn INTEGER NOT NULL, created_at INTEGER NOT NULL)",
		],
	},
	{
		version: 14,
		name: "session_event_archive",
		statements: ["ALTER TABLE events ADD COLUMN archive_r2_key TEXT"],
	},
	{
		version: 15,
		name: "session_history_index",
		statements: [
			"CREATE TABLE IF NOT EXISTS history_index_state (id INTEGER PRIMARY KEY CHECK (id = 1), indexed_seq INTEGER NOT NULL)",
		],
	},
	{
		version: 16,
		name: "session_model_request_reserve",
		statements: [
			"ALTER TABLE session_model_requests ADD COLUMN reserved_micro_usd INTEGER NOT NULL DEFAULT 0",
		],
	},
	{
		version: 17,
		name: "session_model_requests_by_turn",
		statements: [
			"CREATE INDEX IF NOT EXISTS session_model_requests_turn_idx ON session_model_requests (turn)",
		],
	},
	{
		version: 18,
		name: "session_scheduled_inputs",
		statements: [
			"CREATE TABLE IF NOT EXISTS scheduled_inputs (input_id TEXT PRIMARY KEY, scheduled_for INTEGER NOT NULL, payload_json TEXT NOT NULL, event_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
		],
	},
	{
		version: 19,
		name: "session_history_imports",
		statements: [
			"CREATE TABLE IF NOT EXISTS history_imports (cursor INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL, next_cursor INTEGER NOT NULL, summary TEXT)",
		],
	},
	{
		version: 20,
		name: "outbox_claim_identity",
		statements: ["ALTER TABLE tenant_outbox ADD COLUMN claim_id TEXT"],
	},
	{
		version: 21,
		name: "session_message_automation",
		statements: [
			"ALTER TABLE events ADD COLUMN automation_id TEXT",
			"CREATE INDEX events_message_owner_idx ON events (turn, automation_id) WHERE type = 'user.message'",
		],
	},
	{
		version: 22,
		name: "unpriced_ack",
		statements: [
			"ALTER TABLE session_meta ADD COLUMN unpriced_acks INTEGER NOT NULL DEFAULT 0",
			"CREATE TRIGGER acknowledge_unpriced AFTER DELETE ON tenant_outbox WHEN OLD.kind='usage_settlement' AND json_type(OLD.payload_json,'$.costMicroUsd')='null' BEGIN UPDATE session_meta SET unpriced_acks=unpriced_acks+1 WHERE id=1; END",
		],
	},
	{
		version: 23,
		name: "archived_through_turn",
		statements: [
			"ALTER TABLE session_meta ADD COLUMN archived_through_turn INTEGER NOT NULL DEFAULT -1",
		],
	},
	{
		version: 24,
		name: "model_request_cached_tokens",
		statements: [
			"ALTER TABLE session_model_requests ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE session_model_requests ADD COLUMN cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE session_model_requests ADD COLUMN cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0",
		],
	},
	{
		version: 25,
		name: "event_commit_and_spill_indexes",
		statements: [
			"CREATE INDEX events_commit_idx ON events (seq) WHERE commit_id IS NOT NULL",
			"CREATE INDEX events_spilled_idx ON events (seq) WHERE spillover_r2_key IS NOT NULL",
		],
	},
	{
		// A spend stop used to make the session idle before its turn had an ending. One that never got it is
		// stopped as it is now, `running`, and the recovery tick ends it.
		version: 26,
		name: "end_turns_stopped_by_spend",
		statements: [
			"UPDATE session_meta SET state_json = json_set(state_json, '$.status', 'running', '$.lastStopReason', NULL, '$.spend.tenantBudgetBlocked', json('true')) WHERE json_extract(state_json, '$.status') = 'idle' AND json_extract(state_json, '$.lastStopReason') = 'budget_reached' AND EXISTS (SELECT 1 FROM session_details WHERE open_model_request_id IS NOT NULL AND archived = 0 AND deleted = 0)",
			"INSERT OR IGNORE INTO alarm_jobs (job_id, kind, due_at, payload_json, max_attempts) SELECT 'session:recovery-tick', 'session_recovery_tick', 0, 'null', 0 FROM session_meta m, session_details d WHERE json_extract(m.state_json, '$.status') = 'running' AND json_extract(m.state_json, '$.spend.tenantBudgetBlocked') = 1 AND d.open_model_request_id IS NOT NULL",
		],
	},
	{
		// A message dropped while it waited for a running slot belongs to no turn. One that still has a place in a
		// turn that has not started moves out of the turns. A fork still being copied has turns past its own count
		// that did start, and is left alone.
		version: 27,
		name: "dropped_messages_leave_the_next_turn",
		statements: [
			"UPDATE events SET turn = 0 WHERE type = 'user.message' AND turn > (SELECT json_extract(state_json, '$.turn') FROM session_meta WHERE json_extract(state_json, '$.status') <> 'terminated') AND event_id NOT IN (SELECT input_id FROM pending_inputs) AND NOT EXISTS (SELECT 1 FROM events AS r WHERE r.type = 'session.status_running' AND r.turn > (SELECT json_extract(state_json, '$.turn') FROM session_meta))",
		],
	},
	{
		version: 28,
		name: "scheduled_input_repeats",
		statements: ["ALTER TABLE scheduled_inputs ADD COLUMN repeat_json TEXT"],
	},
	{
		// What a session settled before this version was never reported to the session that started it.
		version: 29,
		name: "subagent_spend",
		statements: [
			"ALTER TABLE session_meta ADD COLUMN unreported_micro_usd INTEGER NOT NULL DEFAULT 0",
			"UPDATE session_meta SET unreported_micro_usd = COALESCE(json_extract(state_json, '$.spend.settledMicroUsd'), 0)",
			"ALTER TABLE subagent_sessions ADD COLUMN spend_turn INTEGER",
			"ALTER TABLE subagent_sessions ADD COLUMN run_limit_micro_usd INTEGER",
			"ALTER TABLE subagent_sessions ADD COLUMN unreported_micro_usd INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE subagent_sessions ADD COLUMN unreported_final INTEGER NOT NULL DEFAULT 0",
			"CREATE TABLE subagent_model_requests (request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn INTEGER NOT NULL, status TEXT NOT NULL, micro_usd INTEGER, started_at INTEGER NOT NULL)",
		],
	},
	{
		version: 30,
		name: "session_action_input_schema",
		statements: ["ALTER TABLE tool_confirmations ADD COLUMN input_schema_json TEXT"],
	},
]
