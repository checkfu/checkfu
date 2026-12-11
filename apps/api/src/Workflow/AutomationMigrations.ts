import { ALARM_JOBS_STATEMENTS } from "../Sqlite/AlarmJobs.ts"
import type { DoMigration } from "../Sqlite/Migrations.ts"

export const AUTOMATION_MIGRATIONS: ReadonlyArray<DoMigration> = [
	{
		version: 1,
		name: "initial_automation_do_schema",
		statements: [
			"CREATE TABLE IF NOT EXISTS automation_meta (id INTEGER PRIMARY KEY CHECK (id = 1), automation_id TEXT NOT NULL, tenant_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, graph_json TEXT NOT NULL, max_concurrency INTEGER NOT NULL DEFAULT 4, reuse_key TEXT, schedule_cron TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS schedule_slots (slot_id TEXT PRIMARY KEY, scheduled_for INTEGER NOT NULL, run_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS schedule_slots_time_idx ON schedule_slots (scheduled_for DESC)",
			"CREATE TABLE IF NOT EXISTS polling_cursors (cursor_key TEXT PRIMARY KEY, cursor_value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS admission_runs (run_id TEXT PRIMARY KEY, slot_id TEXT, status TEXT NOT NULL, admitted_at INTEGER NOT NULL, finished_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS admission_active_idx ON admission_runs (status, admitted_at)",
			"CREATE TABLE IF NOT EXISTS inbound_bindings (binding_id TEXT PRIMARY KEY, channel TEXT NOT NULL, external_id TEXT NOT NULL, config_json TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS session_reuse_bindings (reuse_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			...ALARM_JOBS_STATEMENTS,
		],
	},
]

export const AUTOMATION_RUN_MIGRATIONS: ReadonlyArray<DoMigration> = [
	{
		version: 1,
		name: "initial_automation_run_do_schema",
		statements: [
			"CREATE TABLE IF NOT EXISTS run_meta (id INTEGER PRIMARY KEY CHECK (id = 1), run_id TEXT NOT NULL, automation_id TEXT NOT NULL, tenant_id TEXT NOT NULL, status TEXT NOT NULL, trigger_json TEXT NOT NULL, graph_json TEXT NOT NULL, outputs_json TEXT NOT NULL, error TEXT, strike_timestamps_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER)",
			"CREATE TABLE IF NOT EXISTS run_steps (step_seq INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, step_schema_version INTEGER NOT NULL, status TEXT NOT NULL, input_json TEXT NOT NULL, output_json TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS run_steps_node_idx ON run_steps (node_id, step_seq)",
			"CREATE TABLE IF NOT EXISTS run_waits (wait_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, deadline_at INTEGER, signal_payload_json TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS run_waits_open_idx ON run_waits (status, deadline_at)",
			"CREATE TABLE IF NOT EXISTS run_branches (branch_id TEXT PRIMARY KEY, fork_node_id TEXT NOT NULL, status TEXT NOT NULL, output_json TEXT, created_at INTEGER NOT NULL, finished_at INTEGER)",
			"CREATE TABLE IF NOT EXISTS run_traces (seq INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
			...ALARM_JOBS_STATEMENTS,
		],
	},
]
