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
]
