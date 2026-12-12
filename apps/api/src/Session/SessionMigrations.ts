import { ALARM_JOBS_STATEMENTS } from "../Sqlite/AlarmJobs.ts"
import type { DoMigration } from "../Sqlite/Migrations.ts"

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
		name: "session_schedules_table",
		statements: [
			"CREATE TABLE IF NOT EXISTS session_schedules (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT NOT NULL, schedule_json TEXT NOT NULL, prompt TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'continue', watch_command TEXT, background_model TEXT, quiet_hours_json TEXT, end_at_ms INTEGER, status TEXT NOT NULL DEFAULT 'active', last_watch_hash TEXT, last_run_at_ms INTEGER, next_run_at_ms INTEGER, run_count INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS session_schedules_next_run_idx ON session_schedules (status, next_run_at_ms)",
		],
	},
	{
		version: 4,
		name: "session_interactions_table",
		statements: [
			"CREATE TABLE IF NOT EXISTS session_interactions (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', title TEXT NOT NULL, prompt TEXT, tool_name TEXT, tool_use_id TEXT, questions_json TEXT NOT NULL DEFAULT '[]', payload_json TEXT NOT NULL DEFAULT '{}', resolution_json TEXT, actor_json TEXT, resolved_by_json TEXT, expires_at_ms INTEGER, created_at_ms INTEGER NOT NULL, resolved_at_ms INTEGER)",
			"CREATE INDEX IF NOT EXISTS session_interactions_status_idx ON session_interactions (status, created_at_ms, id)",
		],
	},
]
