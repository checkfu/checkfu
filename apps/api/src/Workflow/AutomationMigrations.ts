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
	{
		version: 2,
		name: "automation_full_runtime_tables",
		statements: [
			"CREATE TABLE IF NOT EXISTS automation_details (id INTEGER PRIMARY KEY CHECK (id = 1), description TEXT, agent_id TEXT NOT NULL DEFAULT '', agent_version INTEGER NOT NULL DEFAULT 0, environment_id TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '', schedule_json TEXT, polling_json TEXT, platform_config_json TEXT, session_inputs_json TEXT NOT NULL DEFAULT '{}', metadata_json TEXT NOT NULL DEFAULT '{}', parent_session_id TEXT, runs_count INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, pause_reason TEXT, archived_at INTEGER)",
			"CREATE TABLE IF NOT EXISTS automation_versions (version INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT, agent_id TEXT NOT NULL, agent_version INTEGER NOT NULL, environment_id TEXT NOT NULL, text TEXT NOT NULL, schedule_json TEXT, graph_json TEXT NOT NULL, polling_json TEXT, platform_config_json TEXT, session_inputs_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS automation_draft (id INTEGER PRIMARY KEY CHECK (id = 1), base_version INTEGER NOT NULL, definition_json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS automation_state_kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS automation_sample_pin (id INTEGER PRIMARY KEY CHECK (id = 1), sample_json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS automation_decision_feedback (decision_key TEXT PRIMARY KEY, labels_json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS automation_session_cursors (cursor_key TEXT PRIMARY KEY, cursor_json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS mcp_event_firings (firing_id TEXT PRIMARY KEY, subscription_id TEXT NOT NULL, event_id TEXT NOT NULL, run_id TEXT, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS mcp_event_firings_sub_idx ON mcp_event_firings (subscription_id, created_at DESC)",
		],
	},
	{
		version: 3,
		name: "drop_dead_inbound_bindings",
		statements: ["DROP TABLE IF EXISTS inbound_bindings"],
	},
	{
		version: 4,
		name: "admission_runs_slot_index",
		statements: [
			"CREATE INDEX IF NOT EXISTS admission_runs_slot_idx ON admission_runs (slot_id, admitted_at)",
		],
	},
	{
		version: 5,
		name: "automation_schedule_retry",
		statements: ["ALTER TABLE automation_details ADD COLUMN schedule_retry_at INTEGER"],
	},
	{
		version: 6,
		name: "drop_session_reuse_bindings",
		statements: ["DROP TABLE IF EXISTS session_reuse_bindings"],
	},
	{
		version: 7,
		name: "agent_profiles",
		statements: [
			"ALTER TABLE automation_details ADD COLUMN agent_profile TEXT",
			"ALTER TABLE automation_versions ADD COLUMN agent_profile TEXT",
		],
	},
	{
		version: 8,
		name: "admission_runs_paused_at",
		statements: ["ALTER TABLE admission_runs ADD COLUMN paused_at INTEGER"],
	},
	{
		version: 9,
		name: "admission_runs_counted_at",
		statements: [
			"ALTER TABLE admission_runs ADD COLUMN counted_at INTEGER",
			"UPDATE admission_runs SET counted_at = finished_at WHERE status IN ('completed', 'failed', 'cancelled')",
		],
	},
]

const runSchemaThroughBatchItems = (withClaim: boolean): ReadonlyArray<DoMigration> => [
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
	{
		version: 2,
		name: "automation_run_full_runtime_tables",
		statements: [
			"CREATE TABLE IF NOT EXISTS run_details (id INTEGER PRIMARY KEY CHECK (id = 1), automation_version INTEGER NOT NULL DEFAULT 1, trigger_type TEXT NOT NULL DEFAULT 'manual', delivery_body TEXT, delivery_sealed INTEGER NOT NULL DEFAULT 0, delivery_erased INTEGER NOT NULL DEFAULT 0, cancel_requested INTEGER NOT NULL DEFAULT 0, position_json TEXT NOT NULL DEFAULT '{}', progress_json TEXT NOT NULL DEFAULT '{}', recovery_json TEXT)",
		],
	},
	{
		version: 3,
		name: "drop_dead_run_traces",
		statements: ["DROP TABLE IF EXISTS run_traces"],
	},
	{
		version: 4,
		name: "run_dispatch_claims",
		statements: [
			"CREATE TABLE IF NOT EXISTS run_dispatch_claims (marker TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL)",
		],
	},
	{
		version: 5,
		name: "run_progress_chunks",
		statements: [
			"CREATE TABLE IF NOT EXISTS run_progress_chunks (seq INTEGER PRIMARY KEY, chunk TEXT NOT NULL)",
		],
	},
	{
		version: 6,
		name: "run_model_requests",
		statements: [
			`CREATE TABLE IF NOT EXISTS run_model_requests (request_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, cost_micro_usd INTEGER NOT NULL, priced INTEGER NOT NULL, queued_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER, last_error TEXT${withClaim ? ", claim_id TEXT" : ""}) WITHOUT ROWID`,
			"CREATE TABLE IF NOT EXISTS run_spend_stop (id INTEGER PRIMARY KEY CHECK (id = 1))",
		],
	},
	{
		version: 7,
		name: "run_batch_items",
		statements: [
			"CREATE TABLE IF NOT EXISTS run_batch_items (node_id TEXT NOT NULL, visit INTEGER NOT NULL, idx INTEGER NOT NULL, status TEXT NOT NULL, session_id TEXT, turn INTEGER, since INTEGER, output TEXT, error_type TEXT, error_message TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (node_id, visit, idx)) WITHOUT ROWID",
			"CREATE INDEX IF NOT EXISTS run_batch_items_status_idx ON run_batch_items (node_id, visit, status, idx)",
		],
	},
]

const runBudgetSpend = (withUnpricedSpend: boolean) =>
	`CREATE TABLE IF NOT EXISTS run_budget_spend (payer_id TEXT PRIMARY KEY, spent_micro_usd INTEGER NOT NULL, unpriced_requests INTEGER NOT NULL${withUnpricedSpend ? ", unpriced_micro_usd INTEGER" : ""}) WITHOUT ROWID`

export const AUTOMATION_RUN_MIGRATIONS: ReadonlyArray<DoMigration> = [
	...runSchemaThroughBatchItems(false),
	{
		version: 8,
		name: "outbox_claim_identity",
		statements: ["ALTER TABLE run_model_requests ADD COLUMN claim_id TEXT"],
	},
	{ version: 9, name: "run_budget_spend", statements: [runBudgetSpend(false)] },
	{
		version: 10,
		name: "run_budget_unpriced_spend",
		statements: ["ALTER TABLE run_budget_spend ADD COLUMN unpriced_micro_usd INTEGER"],
	},
]

// ALTER TABLE reads the schema for every new run. Create the final table directly.
export const INITIAL_RUN_SCHEMA = {
	version: 10,
	statements: [
		...runSchemaThroughBatchItems(true).flatMap((step) => step.statements),
		runBudgetSpend(true),
	],
}
