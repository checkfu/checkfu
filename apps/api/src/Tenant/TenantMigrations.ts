import { ALARM_JOBS_STATEMENTS } from "../Sqlite/AlarmJobs.ts"
import type { DoMigration } from "../Sqlite/Migrations.ts"

const timeRollup = (meter: "machine" | "agent") => {
	const totals = (from: string, durations: string) =>
		`INSERT INTO usage_day_totals (workspace_id, day_start_ms, agent_id, session_id, automation_id, model, requests, input_tokens, output_tokens, total_tokens, cost_micro_usd, ${meter}_ms) SELECT ${from}workspace_id, (${from}occurred_at_ms / 86400000) * 86400000, ${from}agent_id, ${from}session_id, ${from}automation_id, '', 0, 0, 0, 0, 0, ${durations}`
	const add = `ON CONFLICT (workspace_id, day_start_ms, agent_id, session_id, automation_id, model) DO UPDATE SET ${meter}_ms = ${meter}_ms + excluded.${meter}_ms`
	return [
		`${totals("", "SUM(duration_ms)")} FROM ${meter}_usage WHERE true GROUP BY 1, 2, 3, 4, 5 ${add}`,
		`CREATE TRIGGER ${meter}_usage_by_day AFTER INSERT ON ${meter}_usage BEGIN ${totals("NEW.", "NEW.duration_ms")} WHERE true ${add}; END`,
	]
}

/** Append-only SQLite schema migrations applied inside each `TenantDO`. */
export const TENANT_MIGRATIONS: ReadonlyArray<DoMigration> = [
	{
		version: 1,
		name: "initial_tenant_schema",
		statements: [
			"CREATE TABLE IF NOT EXISTS tenant_meta (id INTEGER PRIMARY KEY CHECK (id = 1), tenant_id TEXT NOT NULL, name TEXT NOT NULL, default_environment_id TEXT, settings_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL, latest_version INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS agents_list_idx ON agents (archived, created_at, id)",
			"CREATE TABLE IF NOT EXISTS agent_versions (agent_id TEXT NOT NULL, version INTEGER NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL, config_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (agent_id, version))",
			"CREATE TABLE IF NOT EXISTS environments (id TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS environments_list_idx ON environments (archived, created_at, id)",
			"CREATE TABLE IF NOT EXISTS sessions_index (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, environment_id TEXT NOT NULL, status TEXT NOT NULL, turn INTEGER NOT NULL DEFAULT 0, title TEXT, archived INTEGER NOT NULL DEFAULT 0, reuse_key TEXT, metadata_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_status_sync_at INTEGER NOT NULL DEFAULT 0)",
			"CREATE INDEX IF NOT EXISTS sessions_list_idx ON sessions_index (archived, created_at, id)",
			"CREATE INDEX IF NOT EXISTS sessions_agent_idx ON sessions_index (agent_id, archived, created_at, id)",
			"CREATE UNIQUE INDEX IF NOT EXISTS sessions_reuse_key_idx ON sessions_index (reuse_key) WHERE reuse_key IS NOT NULL AND archived = 0",
			"CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, scopes_json TEXT NOT NULL, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER, created_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS api_keys_active_idx ON api_keys (revoked_at, created_at, id)",
			"CREATE TABLE IF NOT EXISTS usage_settled_ids (request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, settled_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS usage_daily (date_key TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost_micro_usd INTEGER NOT NULL DEFAULT 0, unpriced_requests INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (date_key, agent_id, model))",
			"CREATE TABLE IF NOT EXISTS usage_session_daily (date_key TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost_micro_usd INTEGER NOT NULL DEFAULT 0, unpriced_requests INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (date_key, session_id))",
			"CREATE TABLE IF NOT EXISTS budgets (id TEXT PRIMARY KEY, scope_kind TEXT NOT NULL, scope_resource_id TEXT NOT NULL, metric TEXT NOT NULL, window_kind TEXT NOT NULL, period_key TEXT NOT NULL, period_order INTEGER NOT NULL DEFAULT 0, hard_limit INTEGER NOT NULL, spent_units INTEGER NOT NULL DEFAULT 0, action TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS budgets_active_idx ON budgets (status, scope_kind, scope_resource_id)",
			"CREATE TABLE IF NOT EXISTS audit_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, actor TEXT NOT NULL, action TEXT NOT NULL, resource_kind TEXT NOT NULL, resource_id TEXT NOT NULL, details_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS audit_created_idx ON audit_events (created_at, seq)",
			"CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY, url TEXT NOT NULL, events_json TEXT NOT NULL, secret_hash TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS automations_meta (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, latest_version INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS vaults_meta (id TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS memory_stores_meta (id TEXT PRIMARY KEY, name TEXT NOT NULL, lineage_id TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS files_meta (id TEXT PRIMARY KEY, filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, origin_json TEXT, expires_at INTEGER, internal INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS files_list_idx ON files_meta (deleted, created_at, id)",
			"CREATE TABLE IF NOT EXISTS artifacts_meta (id TEXT PRIMARY KEY, name TEXT NOT NULL, latest_version INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS artifact_versions (artifact_id TEXT NOT NULL, version INTEGER NOT NULL, manifest_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (artifact_id, version))",
			"CREATE TABLE IF NOT EXISTS site_access (id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, policy_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS erasure_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, targets_json TEXT NOT NULL, progress_json TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER)",
			...ALARM_JOBS_STATEMENTS,
		],
	},
	{
		version: 2,
		name: "tenant_listing_usage_audit_tables",
		statements: [
			"CREATE TABLE IF NOT EXISTS listing (kind TEXT NOT NULL, id TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT 'ws_default', created_at INTEGER NOT NULL, agent_id TEXT, status INTEGER NOT NULL, resource_created_at INTEGER, resource_name_search TEXT, resource_name_version INTEGER, session_agent_version INTEGER, session_title_search TEXT, file_name_search TEXT, file_session_id TEXT, deployment_id TEXT, run_trigger TEXT, run_has_error INTEGER, run_status TEXT, session_status TEXT, session_status_seq INTEGER, session_requires_action INTEGER, PRIMARY KEY (kind, id))",
			"CREATE INDEX IF NOT EXISTS listing_live ON listing (kind, created_at, id) WHERE status = 0",
			"CREATE INDEX IF NOT EXISTS listing_live_by_agent ON listing (kind, agent_id, created_at, id) WHERE status = 0",
			"CREATE INDEX IF NOT EXISTS listing_kept ON listing (kind, created_at, id) WHERE status <= 1",
			"CREATE INDEX IF NOT EXISTS listing_kept_by_agent ON listing (kind, agent_id, created_at, id) WHERE status <= 1",
			"CREATE INDEX IF NOT EXISTS listing_sessions_by_agent_version ON listing (agent_id, session_agent_version, created_at, id) WHERE kind = 'session' AND status <= 1",
			"CREATE INDEX IF NOT EXISTS listing_sessions_by_deployment ON listing (deployment_id, created_at, id) WHERE kind = 'session' AND status <= 1",
			"CREATE INDEX IF NOT EXISTS listing_sessions_by_status ON listing (session_status, created_at, id) WHERE kind = 'session' AND status <= 1",
			"CREATE INDEX IF NOT EXISTS listing_runs_by_deployment ON listing (deployment_id, created_at, id) WHERE kind = 'deployment_run' AND status = 0",
			"CREATE INDEX IF NOT EXISTS listing_sessions_by_requires_action ON listing (session_requires_action, created_at, id) WHERE session_requires_action IS NOT NULL",
			"CREATE INDEX IF NOT EXISTS listing_files_by_session ON listing (file_session_id, created_at, id) WHERE kind = 'file' AND status = 0",
			"CREATE INDEX IF NOT EXISTS listing_live_by_workspace ON listing (workspace_id, kind, created_at, id) WHERE status = 0",
			"CREATE INDEX IF NOT EXISTS listing_kept_by_workspace ON listing (workspace_id, kind, created_at, id) WHERE status <= 1",
			"CREATE INDEX IF NOT EXISTS listing_live_by_workspace_agent ON listing (workspace_id, kind, agent_id, created_at, id) WHERE status = 0",
			"CREATE INDEX IF NOT EXISTS listing_kept_by_workspace_agent ON listing (workspace_id, kind, agent_id, created_at, id) WHERE status <= 1",
			"CREATE TABLE IF NOT EXISTS session_listing_memory (session_id TEXT NOT NULL, memory_store_id TEXT NOT NULL, PRIMARY KEY (memory_store_id, session_id))",
			"CREATE TABLE IF NOT EXISTS usage_ledger (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, cost_micro_usd INTEGER NOT NULL, occurred_at_ms INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS usage_ledger_by_workspace_time ON usage_ledger (workspace_id, occurred_at_ms DESC, id DESC)",
			"CREATE INDEX IF NOT EXISTS usage_ledger_by_session ON usage_ledger (session_id)",
			"CREATE TABLE IF NOT EXISTS audit_records (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, sequence INTEGER NOT NULL, action TEXT NOT NULL, actor_id TEXT NOT NULL, resource_id TEXT NOT NULL, detail_json TEXT NOT NULL, previous_head_hash TEXT NOT NULL, content_hash TEXT NOT NULL, head_hash TEXT NOT NULL, redaction_target_record_id TEXT NOT NULL DEFAULT '', redaction_original_hash TEXT NOT NULL DEFAULT '', redaction_replacement_hash TEXT NOT NULL DEFAULT '', occurred_at_ms INTEGER NOT NULL, UNIQUE (workspace_id, sequence))",
			"CREATE INDEX IF NOT EXISTS audit_records_by_workspace_seq ON audit_records (workspace_id, sequence DESC)",
			"CREATE INDEX IF NOT EXISTS audit_records_by_workspace_action_time ON audit_records (workspace_id, action, occurred_at_ms DESC)",
		],
	},
	{
		version: 3,
		name: "tenant_control_plane_tables",
		statements: [
			"CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, status TEXT NOT NULL, name TEXT NOT NULL, name_search TEXT NOT NULL, description TEXT NOT NULL, metadata_json TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER NOT NULL DEFAULT 0)",
			"CREATE INDEX IF NOT EXISTS workspaces_list_idx ON workspaces (status, created_at, id)",
			"CREATE TABLE IF NOT EXISTS idempotency_keys (scope TEXT NOT NULL, key_hash TEXT NOT NULL, fingerprint TEXT NOT NULL, resource_id TEXT NOT NULL, result_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, PRIMARY KEY (scope, key_hash))",
			"CREATE TABLE IF NOT EXISTS named_api_keys (id TEXT PRIMARY KEY, status TEXT NOT NULL, name TEXT NOT NULL, hint TEXT NOT NULL, secret_hash TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, archived_at INTEGER NOT NULL DEFAULT 0)",
			"CREATE INDEX IF NOT EXISTS named_api_keys_list_idx ON named_api_keys (status, workspace_id, created_at, id)",
			"CREATE TABLE IF NOT EXISTS audit_chain_head (workspace_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL DEFAULT 0, head_hash TEXT NOT NULL DEFAULT '', last_record_id TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0)",
			"CREATE TABLE IF NOT EXISTS workspace_budgets (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, name TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_resource_id TEXT NOT NULL, metric TEXT NOT NULL, window_kind TEXT NOT NULL, soft_limit INTEGER NOT NULL, hard_limit INTEGER NOT NULL, action TEXT NOT NULL, period_key TEXT NOT NULL, period_order INTEGER NOT NULL DEFAULT 0, spent_units INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER NOT NULL DEFAULT 0)",
			"CREATE INDEX IF NOT EXISTS workspace_budgets_list_idx ON workspace_budgets (workspace_id, status, created_at, id)",
			"CREATE TABLE IF NOT EXISTS budget_spend_dedup (budget_id TEXT NOT NULL, request_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (budget_id, request_id))",
			"CREATE TABLE IF NOT EXISTS erasure_jobs_v2 (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, scope_kind TEXT NOT NULL, target_session_id TEXT NOT NULL, status TEXT NOT NULL, objects_purged INTEGER NOT NULL DEFAULT 0, storage_purged INTEGER NOT NULL DEFAULT 0, index_purged INTEGER NOT NULL DEFAULT 0, blocked_reason TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER NOT NULL DEFAULT 0)",
			"CREATE INDEX IF NOT EXISTS erasure_jobs_v2_list_idx ON erasure_jobs_v2 (workspace_id, created_at, id)",
			"CREATE TABLE IF NOT EXISTS webhook_endpoints (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, url TEXT NOT NULL, description TEXT NOT NULL, event_types TEXT NOT NULL, definition_revision INTEGER NOT NULL, secret_revision INTEGER NOT NULL, secret_salt TEXT NOT NULL, previous_secret_revision INTEGER NOT NULL DEFAULT 0, previous_secret_salt TEXT NOT NULL DEFAULT '', previous_secret_expires_at INTEGER NOT NULL DEFAULT 0, failure_window_started_at INTEGER NOT NULL DEFAULT 0, last_failure_at INTEGER NOT NULL DEFAULT 0, consecutive_failures INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS webhook_endpoints_list_idx ON webhook_endpoints (workspace_id, status, created_at, id)",
			"CREATE TABLE IF NOT EXISTS webhook_directory (webhook_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
			"CREATE TABLE IF NOT EXISTS webhook_subscription_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, webhook_id TEXT NOT NULL, definition_revision INTEGER NOT NULL, occurred_at INTEGER NOT NULL, active INTEGER NOT NULL, event_types TEXT NOT NULL)",
			"CREATE INDEX IF NOT EXISTS webhook_sub_history_idx ON webhook_subscription_history (webhook_id, occurred_at, seq)",
			"CREATE TABLE IF NOT EXISTS webhook_outcome_dedup (webhook_id TEXT NOT NULL, outcome_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (webhook_id, outcome_id))",
		],
	},
	{
		version: 4,
		name: "tenant_vaults_and_mcp_events_tables",
		statements: [
			"CREATE TABLE IF NOT EXISTS vaults (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, display_name TEXT NOT NULL, metadata_json TEXT NOT NULL, configuration_version INTEGER NOT NULL DEFAULT 0, sealed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS vaults_list_idx ON vaults (workspace_id, status, created_at, id)",
			"CREATE TABLE IF NOT EXISTS vault_directory (vault_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
			"CREATE TABLE IF NOT EXISTS vault_credentials (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, vault_id TEXT NOT NULL, status TEXT NOT NULL, custody TEXT NOT NULL, url_claim TEXT NOT NULL, auth_json TEXT NOT NULL, display_name TEXT, metadata_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS vault_credentials_list_idx ON vault_credentials (vault_id, status, created_at, id)",
			"CREATE UNIQUE INDEX IF NOT EXISTS vault_credentials_active_claim_idx ON vault_credentials (url_claim) WHERE status = 'active'",
			"CREATE TABLE IF NOT EXISTS mcp_event_subscriptions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, automation_id TEXT NOT NULL, vault_id TEXT NOT NULL, credential_id TEXT NOT NULL, credential_revision TEXT NOT NULL, address TEXT NOT NULL, callback_url TEXT NOT NULL, event TEXT NOT NULL, arguments_json TEXT NOT NULL, reconcile_by_subscribe INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, settle_by INTEGER NOT NULL DEFAULT 0, reconciliations INTEGER NOT NULL DEFAULT 0, lease_remote_id TEXT, lease_refresh_before INTEGER, cleanup TEXT NOT NULL DEFAULT 'unclaimed', cleanup_settle_by INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS mcp_event_subs_workspace_idx ON mcp_event_subscriptions (workspace_id, automation_id, created_at, id)",
			"CREATE TABLE IF NOT EXISTS mcp_event_subscription_directory (subscription_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
			"CREATE TABLE IF NOT EXISTS mcp_event_authorizations (subscription_id TEXT NOT NULL, event_id TEXT NOT NULL, delivery_digest TEXT NOT NULL, workspace_id TEXT NOT NULL, automation_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (subscription_id, event_id))",
		],
	},
	{
		version: 5,
		name: "tenant_resources_and_directories",
		statements: [
			"CREATE TABLE IF NOT EXISTS files_v2 (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, filename TEXT NOT NULL, filename_search TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, origin_session_id TEXT NOT NULL DEFAULT '', origin_turn INTEGER NOT NULL DEFAULT 0, origin_path TEXT NOT NULL DEFAULT '', reservations INTEGER NOT NULL DEFAULT 0, open_reservation INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_in_seconds INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, internal INTEGER NOT NULL DEFAULT 0)",
			"CREATE INDEX IF NOT EXISTS files_v2_list_idx ON files_v2 (workspace_id, status, internal, created_at, id)",
			"CREATE INDEX IF NOT EXISTS files_v2_session_idx ON files_v2 (origin_session_id, status, created_at, id)",
			"CREATE INDEX IF NOT EXISTS files_v2_expiry_idx ON files_v2 (expires_at) WHERE status = 'ready' AND expires_at IS NOT NULL",
			"CREATE TABLE IF NOT EXISTS file_directory (file_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
			"CREATE TABLE IF NOT EXISTS environments_v2 (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, name_search TEXT NOT NULL, description TEXT, config_json TEXT NOT NULL, metadata_json TEXT NOT NULL, runner_key_digest TEXT NOT NULL DEFAULT '', runner_key_created_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS environments_v2_list_idx ON environments_v2 (workspace_id, status, created_at, id)",
			"CREATE TABLE IF NOT EXISTS environment_directory (environment_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
			"CREATE TABLE IF NOT EXISTS agents_v2 (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, current_version_id TEXT NOT NULL, name TEXT NOT NULL, name_search TEXT NOT NULL, harness TEXT NOT NULL, replies_only INTEGER NOT NULL DEFAULT 0, model_id TEXT NOT NULL, provider_credential_id TEXT NOT NULL DEFAULT '', model_effort TEXT NOT NULL DEFAULT '', has_system INTEGER NOT NULL DEFAULT 0, system TEXT NOT NULL DEFAULT '', has_description INTEGER NOT NULL DEFAULT 0, description TEXT NOT NULL DEFAULT '', mcp_servers TEXT NOT NULL DEFAULT '', tools TEXT NOT NULL DEFAULT '', skills TEXT NOT NULL DEFAULT '', skill_history TEXT NOT NULL DEFAULT '', subagents TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS agents_v2_list_idx ON agents_v2 (workspace_id, status, created_at, id)",
			"CREATE TABLE IF NOT EXISTS agent_versions_v2 (agent_id TEXT NOT NULL, version INTEGER NOT NULL, version_id TEXT NOT NULL, workspace_id TEXT NOT NULL, name TEXT NOT NULL, harness TEXT NOT NULL, replies_only INTEGER NOT NULL DEFAULT 0, model_id TEXT NOT NULL, provider_credential_id TEXT NOT NULL DEFAULT '', model_effort TEXT NOT NULL DEFAULT '', has_system INTEGER NOT NULL DEFAULT 0, system TEXT NOT NULL DEFAULT '', has_description INTEGER NOT NULL DEFAULT 0, description TEXT NOT NULL DEFAULT '', mcp_servers TEXT NOT NULL DEFAULT '', tools TEXT NOT NULL DEFAULT '', skills TEXT NOT NULL DEFAULT '', subagents TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, PRIMARY KEY (agent_id, version))",
			"CREATE TABLE IF NOT EXISTS agent_directory (agent_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
			"CREATE TABLE IF NOT EXISTS artifacts_v2 (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, name_search TEXT NOT NULL, manifest TEXT NOT NULL, capabilities TEXT NOT NULL, made_from TEXT NOT NULL, creation_request TEXT NOT NULL DEFAULT '', version_request TEXT NOT NULL DEFAULT '', file_count INTEGER NOT NULL DEFAULT 0, total_bytes INTEGER NOT NULL DEFAULT 0, reservations INTEGER NOT NULL DEFAULT 0, open_reservation INTEGER NOT NULL DEFAULT 0, publication_token TEXT NOT NULL DEFAULT '', pinned_version INTEGER NOT NULL DEFAULT 0, published_at INTEGER NOT NULL DEFAULT 0, public_access TEXT NOT NULL DEFAULT '', public_grant TEXT NOT NULL DEFAULT '', publication_visibility TEXT NOT NULL DEFAULT 'public', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS artifacts_v2_list_idx ON artifacts_v2 (workspace_id, status, created_at, id)",
			"CREATE TABLE IF NOT EXISTS artifact_versions_v2 (artifact_id TEXT NOT NULL, version INTEGER NOT NULL, workspace_id TEXT NOT NULL, manifest TEXT NOT NULL, capabilities TEXT NOT NULL, made_from TEXT NOT NULL, file_count INTEGER NOT NULL DEFAULT 0, total_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, PRIMARY KEY (artifact_id, version))",
			"CREATE TABLE IF NOT EXISTS artifact_directory (artifact_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
			"CREATE TABLE IF NOT EXISTS memory_stores_v2 (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, name TEXT NOT NULL, name_search TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}', configuration_version INTEGER NOT NULL DEFAULT 0, memory_count INTEGER NOT NULL DEFAULT 0, layout_version INTEGER NOT NULL DEFAULT 0, lineage_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS memory_stores_v2_list_idx ON memory_stores_v2 (workspace_id, status, created_at, id)",
			"CREATE TABLE IF NOT EXISTS memories_v2 (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, memory_store_id TEXT NOT NULL, path TEXT NOT NULL, status TEXT NOT NULL, content TEXT NOT NULL, content_sha256 TEXT NOT NULL, content_size_bytes INTEGER NOT NULL, version INTEGER NOT NULL, commit_id TEXT, session_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (memory_store_id, path))",
			"CREATE INDEX IF NOT EXISTS memories_v2_store_path_idx ON memories_v2 (memory_store_id, status, path)",
			"CREATE TABLE IF NOT EXISTS memory_store_directory (memory_store_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
			"CREATE TABLE IF NOT EXISTS session_directory (session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '', environment_id TEXT NOT NULL DEFAULT '')",
			"CREATE TABLE IF NOT EXISTS automation_directory (automation_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
		],
	},
	{
		version: 6,
		name: "tenant_automation_resource_refs",
		statements: [
			"CREATE TABLE IF NOT EXISTS automation_resource_refs (automation_id TEXT NOT NULL, resource_kind TEXT NOT NULL, resource_id TEXT NOT NULL, PRIMARY KEY (automation_id, resource_kind, resource_id))",
			"CREATE INDEX IF NOT EXISTS automation_resource_refs_lookup_idx ON automation_resource_refs (resource_kind, resource_id, automation_id)",
		],
	},
	{
		version: 7,
		name: "tenant_vault_end_user",
		statements: [
			"ALTER TABLE vaults ADD COLUMN end_user TEXT",
			"CREATE UNIQUE INDEX IF NOT EXISTS vaults_active_end_user_idx ON vaults (workspace_id, end_user) WHERE status = 'active' AND end_user IS NOT NULL",
		],
	},
	{
		version: 8,
		name: "drop_dead_v1_metadata_tables",
		statements: [
			"DROP TABLE IF EXISTS artifacts_meta",
			"DROP TABLE IF EXISTS artifact_versions",
			"DROP TABLE IF EXISTS site_access",
			"DROP TABLE IF EXISTS vaults_meta",
			"DROP TABLE IF EXISTS webhooks",
			"DROP TABLE IF EXISTS files_meta",
			"DROP TABLE IF EXISTS memory_stores_meta",
			"DROP TABLE IF EXISTS automations_meta",
			"DROP TABLE IF EXISTS erasure_jobs",
		],
	},
	{
		version: 9,
		name: "drop_dead_v1_usage_and_budget_tables",
		statements: [
			"DROP TABLE IF EXISTS budgets",
			"DROP TABLE IF EXISTS usage_settled_ids",
			"DROP TABLE IF EXISTS usage_daily",
			"DROP TABLE IF EXISTS usage_session_daily",
		],
	},
	{
		version: 10,
		name: "drop_dead_v1_agents_and_environments_tables",
		statements: [
			"DROP TABLE IF EXISTS tenant_meta",
			"DROP TABLE IF EXISTS agents",
			"DROP TABLE IF EXISTS agent_versions",
			"DROP TABLE IF EXISTS environments",
		],
	},
	{
		version: 11,
		name: "drop_final_dead_v1_tables",
		statements: ["DROP TABLE IF EXISTS sessions_index", "DROP TABLE IF EXISTS audit_events"],
	},
	{
		version: 12,
		name: "listing_sessions_by_end_user",
		statements: [
			"ALTER TABLE listing ADD COLUMN session_end_user TEXT",
			"CREATE INDEX IF NOT EXISTS listing_sessions_by_end_user ON listing (session_end_user, created_at, id) WHERE kind = 'session' AND status <= 1",
		],
	},
	{
		version: 13,
		name: "workspace_admission",
		statements: [
			"ALTER TABLE workspaces ADD COLUMN admission TEXT NOT NULL DEFAULT ''",
			"ALTER TABLE workspaces ADD COLUMN admission_reason TEXT NOT NULL DEFAULT ''",
			"ALTER TABLE workspaces ADD COLUMN admission_changed_at INTEGER NOT NULL DEFAULT 0",
		],
	},
	{
		version: 14,
		name: "webhook_outcome_dedup_recorded_at_idx",
		statements: [
			"CREATE INDEX IF NOT EXISTS webhook_outcome_dedup_recorded_at_idx ON webhook_outcome_dedup (recorded_at)",
		],
	},
	{
		version: 15,
		name: "list_sessions_by_vault",
		statements: [
			"DROP INDEX IF EXISTS vaults_active_end_user_idx",
			"ALTER TABLE vaults DROP COLUMN end_user",
			"DROP INDEX IF EXISTS listing_sessions_by_end_user",
			"ALTER TABLE listing DROP COLUMN session_end_user",
			"CREATE TABLE IF NOT EXISTS session_listing_vaults (session_id TEXT NOT NULL, vault_id TEXT NOT NULL, PRIMARY KEY (vault_id, session_id))",
		],
	},
	{
		version: 16,
		name: "tenant_retention_checkpoints_and_indexes",
		statements: [
			"ALTER TABLE audit_chain_head ADD COLUMN pruned_through_sequence INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE audit_chain_head ADD COLUMN pruned_head_hash TEXT NOT NULL DEFAULT ''",
			"CREATE INDEX IF NOT EXISTS audit_records_by_occurred_at ON audit_records (occurred_at_ms, workspace_id, sequence)",
			"CREATE INDEX IF NOT EXISTS idempotency_keys_created_at_idx ON idempotency_keys (created_at)",
			"CREATE INDEX IF NOT EXISTS budget_spend_dedup_recorded_at_idx ON budget_spend_dedup (recorded_at)",
			"ALTER TABLE listing ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0",
			"UPDATE listing SET updated_at = created_at WHERE status = 2 AND updated_at = 0",
			"CREATE INDEX IF NOT EXISTS listing_deleted_updated_idx ON listing (updated_at) WHERE status = 2",
			"CREATE INDEX IF NOT EXISTS session_listing_memory_by_session_idx ON session_listing_memory (session_id)",
			"CREATE INDEX IF NOT EXISTS session_listing_vaults_by_session_idx ON session_listing_vaults (session_id)",
			"CREATE INDEX IF NOT EXISTS webhook_sub_history_occurred_at_idx ON webhook_subscription_history (occurred_at, seq)",
		],
	},
	{
		version: 17,
		name: "workspace_limits",
		statements: [
			"ALTER TABLE workspaces ADD COLUMN requests_per_minute INTEGER NOT NULL DEFAULT 3000",
			"ALTER TABLE workspaces ADD COLUMN max_running_sessions INTEGER NOT NULL DEFAULT 100",
		],
	},
	{
		version: 18,
		name: "usage_ledger_automation_runs",
		statements: [
			"ALTER TABLE usage_ledger ADD COLUMN automation_id TEXT NOT NULL DEFAULT ''",
			"ALTER TABLE usage_ledger ADD COLUMN automation_run_id TEXT NOT NULL DEFAULT ''",
			"CREATE INDEX IF NOT EXISTS usage_ledger_by_automation ON usage_ledger (automation_id, occurred_at_ms DESC) WHERE automation_id != ''",
		],
	},
	{
		version: 19,
		name: "budget_alerts",
		statements: [
			"CREATE TABLE IF NOT EXISTS budget_alerts (budget_id TEXT NOT NULL, period_key TEXT NOT NULL, event_type TEXT NOT NULL, limit_units INTEGER NOT NULL, request_id TEXT NOT NULL, occurred_at INTEGER NOT NULL, PRIMARY KEY (budget_id, period_key, event_type, limit_units))",
			"CREATE INDEX IF NOT EXISTS budget_alerts_by_request ON budget_alerts (request_id)",
		],
	},
	{
		version: 20,
		name: "workspace_budgets_active_since",
		statements: [
			"ALTER TABLE workspace_budgets ADD COLUMN active_since INTEGER NOT NULL DEFAULT 0",
		],
	},
	{
		version: 21,
		name: "usage_day_totals",
		statements: [
			"CREATE TABLE IF NOT EXISTS usage_day_totals (workspace_id TEXT NOT NULL, day_start_ms INTEGER NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL, automation_id TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, cost_micro_usd INTEGER NOT NULL, PRIMARY KEY (workspace_id, day_start_ms, agent_id, session_id, automation_id, model))",
			"INSERT INTO usage_day_totals SELECT workspace_id, (occurred_at_ms / 86400000) * 86400000, agent_id, session_id, automation_id, model, COUNT(*), SUM(input_tokens), SUM(output_tokens), SUM(total_tokens), SUM(cost_micro_usd) FROM usage_ledger GROUP BY 1, 2, 3, 4, 5, 6",
			"CREATE INDEX IF NOT EXISTS usage_day_totals_by_day ON usage_day_totals (day_start_ms)",
			"CREATE INDEX IF NOT EXISTS usage_ledger_by_time ON usage_ledger (occurred_at_ms)",
		],
	},
	{
		version: 22,
		name: "workspace_stop",
		statements: [
			"ALTER TABLE workspaces ADD COLUMN stop_requested_at INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE workspaces ADD COLUMN stop_completed_at INTEGER NOT NULL DEFAULT 0",
		],
	},
	{
		version: 23,
		name: "drop_erasure_jobs",
		statements: ["DROP TABLE IF EXISTS erasure_jobs_v2"],
	},
	{
		version: 24,
		name: "agent_requires_action_timeout",
		statements: [
			"ALTER TABLE agents_v2 ADD COLUMN requires_action_timeout_seconds INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE agent_versions_v2 ADD COLUMN requires_action_timeout_seconds INTEGER NOT NULL DEFAULT 0",
		],
	},
	{
		version: 25,
		name: "workspace_budget_unpriced",
		statements: [
			"ALTER TABLE workspace_budgets ADD COLUMN unpriced_period_key TEXT NOT NULL DEFAULT ''",
		],
	},
	{
		version: 26,
		name: "workspace_event_archive",
		statements: ["ALTER TABLE workspaces ADD COLUMN event_archive_after_turns INTEGER"],
	},
	{
		version: 27,
		name: "admission_queue",
		statements: [
			"CREATE TABLE IF NOT EXISTS admission_queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, queued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS admission_queue_by_workspace ON admission_queue (workspace_id, seq)",
		],
	},
	{
		version: 28,
		name: "agent_git_identity",
		statements: [
			"ALTER TABLE agents_v2 ADD COLUMN git_identity TEXT NOT NULL DEFAULT ''",
			"ALTER TABLE agent_versions_v2 ADD COLUMN git_identity TEXT NOT NULL DEFAULT ''",
		],
	},
	{
		version: 29,
		name: "agent_default_spend_limit",
		statements: [
			"ALTER TABLE agents_v2 ADD COLUMN default_model_spend_limit_micro_usd INTEGER",
			"ALTER TABLE agent_versions_v2 ADD COLUMN default_model_spend_limit_micro_usd INTEGER",
		],
	},
	{
		version: 30,
		name: "agent_memory_stores",
		statements: [
			"ALTER TABLE agents_v2 ADD COLUMN memory_stores TEXT NOT NULL DEFAULT '[]'",
			"ALTER TABLE agent_versions_v2 ADD COLUMN memory_stores TEXT NOT NULL DEFAULT '[]'",
		],
	},
	{
		version: 31,
		name: "agent_turn_limits",
		statements: [
			"ALTER TABLE agents_v2 ADD COLUMN turn_timeout_seconds INTEGER",
			"ALTER TABLE agent_versions_v2 ADD COLUMN turn_timeout_seconds INTEGER",
			"ALTER TABLE agents_v2 ADD COLUMN stream_idle_timeout_seconds INTEGER",
			"ALTER TABLE agent_versions_v2 ADD COLUMN stream_idle_timeout_seconds INTEGER",
			"ALTER TABLE agents_v2 ADD COLUMN max_identical_tool_calls INTEGER",
			"ALTER TABLE agent_versions_v2 ADD COLUMN max_identical_tool_calls INTEGER",
		],
	},
	{
		version: 32,
		name: "machine_usage",
		statements: [
			"CREATE TABLE IF NOT EXISTS machine_usage (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL, automation_id TEXT NOT NULL DEFAULT '', duration_ms INTEGER NOT NULL, occurred_at_ms INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS machine_usage_by_workspace_time ON machine_usage (workspace_id, occurred_at_ms)",
			"CREATE INDEX IF NOT EXISTS machine_usage_by_time ON machine_usage (occurred_at_ms)",
		],
	},
	{
		version: 33,
		name: "runs_index",
		statements: [
			"CREATE TABLE IF NOT EXISTS runs_index (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_version INTEGER NOT NULL, turn INTEGER NOT NULL, status TEXT NOT NULL, stop_reason TEXT, error_type TEXT, actor TEXT, cost_micro_usd INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, started_at INTEGER, finished_at INTEGER NOT NULL, duration_ms INTEGER, first_token_ms INTEGER, first_tool_ms INTEGER)",
			"CREATE INDEX IF NOT EXISTS runs_index_by_workspace_time ON runs_index (workspace_id, finished_at, id)",
			"CREATE INDEX IF NOT EXISTS runs_index_by_agent_time ON runs_index (workspace_id, agent_id, finished_at, id)",
			"CREATE INDEX IF NOT EXISTS runs_index_by_status ON runs_index (workspace_id, status, finished_at, id)",
			"CREATE INDEX IF NOT EXISTS runs_index_by_session ON runs_index (session_id, finished_at)",
			"CREATE INDEX IF NOT EXISTS runs_index_by_time ON runs_index (finished_at)",
		],
	},
	{
		version: 34,
		name: "agent_handoff_tools",
		statements: [
			"ALTER TABLE agents_v2 ADD COLUMN handoff_tools TEXT NOT NULL DEFAULT '[]'",
			"ALTER TABLE agent_versions_v2 ADD COLUMN handoff_tools TEXT NOT NULL DEFAULT '[]'",
		],
	},
	{
		version: 35,
		name: "eval_sets",
		statements: [
			"CREATE TABLE IF NOT EXISTS eval_sets (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS eval_sets_by_workspace ON eval_sets (workspace_id, created_at, id)",
			"CREATE TABLE IF NOT EXISTS eval_set_versions (eval_set_id TEXT NOT NULL, version INTEGER NOT NULL, case_count INTEGER NOT NULL, body_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (eval_set_id, version))",
			"CREATE TABLE IF NOT EXISTS eval_runs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, eval_set_id TEXT NOT NULL, eval_set_version INTEGER NOT NULL, agent_id TEXT NOT NULL, agent_version INTEGER NOT NULL, cases_json TEXT NOT NULL, results_json TEXT, created_at INTEGER NOT NULL, completed_at INTEGER)",
			"CREATE INDEX IF NOT EXISTS eval_runs_by_set ON eval_runs (workspace_id, eval_set_id, created_at, id)",
		],
	},
	{
		version: 36,
		name: "failure_issues",
		statements: [
			"CREATE TABLE IF NOT EXISTS failure_issues (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_version INTEGER NOT NULL, error_type TEXT NOT NULL, status TEXT NOT NULL, resolution_note TEXT, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, status_changed_at INTEGER, created_at INTEGER NOT NULL, UNIQUE (workspace_id, agent_id, agent_version, error_type))",
			"CREATE INDEX IF NOT EXISTS failure_issues_by_last_seen ON failure_issues (workspace_id, last_seen_at, id)",
			"CREATE INDEX IF NOT EXISTS runs_index_by_error ON runs_index (workspace_id, agent_id, agent_version, error_type, finished_at)",
		],
	},
	{
		version: 37,
		name: "memory_consolidation_marks",
		statements: [
			"CREATE TABLE IF NOT EXISTS memory_consolidation_marks (memory_store_id TEXT NOT NULL, path TEXT NOT NULL, session_id TEXT NOT NULL, event_seq INTEGER NOT NULL, status_seq INTEGER NOT NULL, PRIMARY KEY (memory_store_id, path, session_id))",
		],
	},
	{
		version: 38,
		name: "runs_index_handed_off",
		statements: ["ALTER TABLE runs_index ADD COLUMN handed_off INTEGER NOT NULL DEFAULT 0"],
	},
	{
		version: 39,
		name: "named_api_key_use_and_expiry",
		statements: [
			"ALTER TABLE named_api_keys ADD COLUMN last_used_at INTEGER",
			"ALTER TABLE named_api_keys ADD COLUMN expires_at INTEGER",
		],
	},
	{
		version: 40,
		name: "agent_usage",
		statements: [
			"CREATE TABLE IF NOT EXISTS agent_usage (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL, automation_id TEXT NOT NULL DEFAULT '', duration_ms INTEGER NOT NULL, occurred_at_ms INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS agent_usage_by_workspace_time ON agent_usage (workspace_id, occurred_at_ms)",
			"CREATE INDEX IF NOT EXISTS agent_usage_by_time ON agent_usage (occurred_at_ms)",
		],
	},
	{
		version: 41,
		name: "storage_usage",
		statements: [
			"CREATE TABLE IF NOT EXISTS storage_usage (workspace_id TEXT NOT NULL, day_start_ms INTEGER NOT NULL, files_bytes INTEGER NOT NULL, artifacts_bytes INTEGER NOT NULL, memories_bytes INTEGER NOT NULL, PRIMARY KEY (workspace_id, day_start_ms))",
			"CREATE INDEX IF NOT EXISTS storage_usage_by_day ON storage_usage (day_start_ms)",
		],
	},
	{
		version: 42,
		name: "usage_unpriced_requests",
		statements: [
			"ALTER TABLE usage_ledger ADD COLUMN unpriced INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE usage_day_totals ADD COLUMN unpriced_requests INTEGER NOT NULL DEFAULT 0",
		],
	},
	{
		version: 43,
		name: "runs_index_unpriced_requests",
		statements: ["ALTER TABLE runs_index ADD COLUMN unpriced_requests INTEGER NOT NULL DEFAULT 0"],
	},
	{
		version: 44,
		name: "session_token_cutoffs",
		statements: [
			"CREATE TABLE IF NOT EXISTS session_token_cutoffs (session_id TEXT PRIMARY KEY, not_before INTEGER NOT NULL)",
		],
	},
	{
		version: 45,
		name: "eval_run_system_override",
		statements: ["ALTER TABLE eval_runs ADD COLUMN system_override TEXT"],
	},
	{
		version: 46,
		name: "webhook_filters",
		statements: [
			"ALTER TABLE webhook_endpoints ADD COLUMN filters TEXT NOT NULL DEFAULT ''",
			"ALTER TABLE webhook_subscription_history ADD COLUMN filters TEXT NOT NULL DEFAULT ''",
		],
	},
	{
		version: 47,
		name: "agent_draft",
		statements: ["ALTER TABLE agents_v2 ADD COLUMN draft_json TEXT NOT NULL DEFAULT ''"],
	},
	{
		version: 48,
		name: "named_api_key_scopes",
		statements: ["ALTER TABLE named_api_keys ADD COLUMN scopes TEXT"],
	},
	{
		version: 49,
		name: "usage_by_actor",
		statements: [
			"ALTER TABLE usage_ledger ADD COLUMN actor TEXT",
			"CREATE TABLE usage_actor_day_totals (workspace_id TEXT NOT NULL, day_start_ms INTEGER NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL, automation_id TEXT NOT NULL, actor TEXT NOT NULL, requests INTEGER NOT NULL, unpriced_requests INTEGER NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, cost_micro_usd INTEGER NOT NULL, PRIMARY KEY (workspace_id, day_start_ms, agent_id, session_id, automation_id, actor))",
			"CREATE INDEX usage_actor_day_totals_by_day ON usage_actor_day_totals (day_start_ms)",
		],
	},
	{
		version: 50,
		name: "history_stores",
		statements: [
			"CREATE TABLE history_stores (workspace_id TEXT NOT NULL,reader TEXT NOT NULL,config TEXT NOT NULL,PRIMARY KEY(workspace_id,reader))",
		],
	},
	{
		version: 51,
		name: "runs_by_actor",
		statements: [
			"CREATE INDEX runs_index_by_actor ON runs_index (workspace_id,actor,finished_at) WHERE actor IS NOT NULL",
		],
	},
	{
		version: 52,
		name: "run_goals",
		statements: [
			"CREATE TABLE goals (workspace_id TEXT NOT NULL,id TEXT NOT NULL,agent_id TEXT NOT NULL,config TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(workspace_id,id))",
			"ALTER TABLE runs_index ADD COLUMN goal_results TEXT NOT NULL DEFAULT '{}'",
		],
	},
	{
		version: 53,
		name: "trace_exporters",
		statements: [
			"CREATE TABLE otel_exporters (workspace_id TEXT NOT NULL,id TEXT NOT NULL,config TEXT NOT NULL,sealed_headers TEXT NOT NULL,created_at INTEGER NOT NULL,last_delivery TEXT,PRIMARY KEY(workspace_id,id))",
		],
	},
	{
		version: 54,
		name: "workspace_members",
		statements: [
			"CREATE TABLE workspace_members (workspace_id TEXT NOT NULL,id TEXT NOT NULL,identifier TEXT NOT NULL,display_name TEXT NOT NULL,role TEXT NOT NULL,created_at INTEGER NOT NULL,revoked_at INTEGER,PRIMARY KEY(workspace_id,id))",
			"CREATE UNIQUE INDEX active_workspace_member ON workspace_members(workspace_id,identifier) WHERE revoked_at IS NULL",
			"ALTER TABLE workspaces ADD COLUMN membership_revision INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE workspaces ADD COLUMN membership_watermark INTEGER",
			"ALTER TABLE named_api_keys ADD COLUMN member_id TEXT",
			"ALTER TABLE named_api_keys ADD COLUMN created_by_member TEXT",
		],
	},
	{
		version: 55,
		name: "dashboard_sessions",
		statements: [
			"CREATE TABLE dashboard_sessions (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, principal TEXT NOT NULL, workspace_id TEXT, member_id TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER)",
			"CREATE INDEX dashboard_expiration ON dashboard_sessions(expires_at)",
			"CREATE INDEX dashboard_principal ON dashboard_sessions(principal,created_at)",
		],
	},
	{
		version: 56,
		name: "workspace_invites",
		statements: [
			"CREATE TABLE workspace_invites(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,identifier TEXT NOT NULL,display_name TEXT NOT NULL,role TEXT NOT NULL,token_hash TEXT UNIQUE NOT NULL,created_by TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,revoked_at INTEGER,accepted_at INTEGER)",
			"CREATE INDEX workspace_invites_pending ON workspace_invites(workspace_id,expires_at) WHERE accepted_at IS NULL AND revoked_at IS NULL",
		],
	},
	{
		version: 57,
		name: "agent_experiments",
		statements: [
			"CREATE TABLE agent_experiments(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL,agent_id TEXT NOT NULL,baseline INTEGER NOT NULL,share INTEGER NOT NULL,state TEXT NOT NULL,confirmation TEXT NOT NULL,draft_hash TEXT NOT NULL)",
			"CREATE INDEX agent_experiments_agent ON agent_experiments(agent_id)",
			"CREATE UNIQUE INDEX agent_experiments_active ON agent_experiments(agent_id) WHERE state IN ('draft','running')",
			"CREATE TABLE experiment_sessions(session_id TEXT PRIMARY KEY,experiment_id TEXT NOT NULL,version INTEGER NOT NULL)",
			"CREATE INDEX experiment_sessions_experiment ON experiment_sessions(experiment_id,session_id)",
		],
	},
	{
		version: 58,
		name: "agent_profiles",
		statements: [
			"CREATE TABLE agent_profiles(workspace_id TEXT NOT NULL,agent_id TEXT NOT NULL,name TEXT NOT NULL,version INTEGER NOT NULL,generation INTEGER NOT NULL,follow_latest INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(workspace_id,agent_id,name))",
		],
	},
	{
		version: 59,
		name: "oauth_grants",
		statements: [
			"CREATE TABLE oauth_grants(hash TEXT PRIMARY KEY,session TEXT NOT NULL REFERENCES dashboard_sessions(token_hash) ON DELETE CASCADE,family TEXT NOT NULL,binding TEXT NOT NULL,proof TEXT,kind TEXT NOT NULL,expires INTEGER NOT NULL)",
			"CREATE INDEX oauth_family ON oauth_grants(family)",
			"CREATE INDEX oauth_session ON oauth_grants(session)",
		],
	},
	{
		version: 60,
		name: "pending_workspace_byte_purges",
		statements: [
			"CREATE INDEX pending_workspace_byte_purges ON alarm_jobs(payload_json,job_id) WHERE kind = 'byte_purge'",
		],
	},
	{
		version: 61,
		name: "workspace_byte_erasure",
		statements: [
			"CREATE TABLE workspace_byte_erasure (workspace_id TEXT PRIMARY KEY)",
			"CREATE INDEX workspace_files_to_erase ON files_v2(workspace_id, id) WHERE status != 'deleted'",
			"CREATE INDEX workspace_artifacts_to_erase ON artifacts_v2(workspace_id, id) WHERE status != 'deleted'",
		],
	},
	{
		version: 62,
		name: "platform_event_targets",
		statements: [
			"ALTER TABLE listing ADD COLUMN platform_epoch INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE listing ADD COLUMN platform_known INTEGER NOT NULL DEFAULT 0",
			"CREATE INDEX platform_unindexed ON listing(workspace_id,id) WHERE kind='automation' AND status=0 AND platform_known=0",
			"CREATE TABLE platform_targets(workspace TEXT NOT NULL,event TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(workspace,event,id))",
			"CREATE INDEX platform_by_id ON platform_targets(id)",
			"CREATE TRIGGER platform_removed AFTER DELETE ON listing WHEN OLD.kind='automation' BEGIN DELETE FROM platform_targets WHERE id=OLD.id; END",
		],
	},
	{
		version: 63,
		name: "eval_runs_by_suggestion",
		statements: [
			"CREATE INDEX eval_runs_by_suggestion ON eval_runs(workspace_id,eval_set_id,eval_set_version,agent_id,agent_version,system_override,created_at,id)",
		],
	},
	{
		version: 64,
		name: "session_settlement_fence",
		statements: [
			"ALTER TABLE workspace_byte_erasure ADD COLUMN usage_erased INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE listing ADD COLUMN cleanup_done INTEGER NOT NULL DEFAULT 0",
			"CREATE INDEX pending_sessions ON listing(workspace_id,id) WHERE kind='session' AND status=2 AND cleanup_done=0",
			"CREATE TABLE retired_sessions (workspace_id TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(workspace_id,id))",
			"CREATE TRIGGER retain_session_cleanup BEFORE DELETE ON listing WHEN OLD.kind='session' AND OLD.status=2 AND OLD.cleanup_done=0 BEGIN INSERT OR IGNORE INTO retired_sessions VALUES(OLD.workspace_id,OLD.id); END",
		],
	},
	{
		version: 65,
		name: "unpriced_reset",
		statements: [
			"ALTER TABLE workspace_budgets ADD COLUMN unpriced_since INTEGER NOT NULL DEFAULT 0",
		],
	},
	{
		version: 66,
		name: "agent_model_fallbacks",
		statements: [
			"ALTER TABLE agents_v2 ADD COLUMN model_fallbacks TEXT NOT NULL DEFAULT '[]'",
			"ALTER TABLE agent_versions_v2 ADD COLUMN model_fallbacks TEXT NOT NULL DEFAULT '[]'",
		],
	},
	{
		version: 67,
		name: "agent_max_tool_calls_per_turn",
		statements: [
			"ALTER TABLE agents_v2 ADD COLUMN max_tool_calls_per_turn INTEGER",
			"ALTER TABLE agent_versions_v2 ADD COLUMN max_tool_calls_per_turn INTEGER",
		],
	},
	{
		version: 68,
		name: "workspace_queue_when_full",
		statements: ["ALTER TABLE workspaces ADD COLUMN queue_when_full INTEGER NOT NULL DEFAULT 0"],
	},
	{
		version: 69,
		name: "file_expiry_jobs",
		statements: [
			"INSERT INTO alarm_jobs (rowid, job_id, kind, due_at, payload_json, attempts, max_attempts, backoff_ms, last_error) SELECT random(), 'file_expiry:' || id, 'file_expiry', expires_at, 'null', 0, 0, 5000, NULL FROM files_v2 WHERE status = 'ready' AND expires_at IS NOT NULL",
		],
	},
	{
		// Each day's machine and agent time, in rows whose model is empty. Triggers keep them, so rows an older release writes count too.
		version: 70,
		name: "time_usage_by_day",
		statements: [
			"ALTER TABLE usage_day_totals ADD COLUMN machine_ms INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE usage_day_totals ADD COLUMN agent_ms INTEGER NOT NULL DEFAULT 0",
			...timeRollup("machine"),
			...timeRollup("agent"),
		],
	},
	{
		version: 71,
		name: "workspace_default_models",
		statements: [
			"ALTER TABLE workspaces ADD COLUMN default_model TEXT",
			"ALTER TABLE workspaces ADD COLUMN default_fast_model TEXT",
		],
	},
	{
		// 0 also for a workspace deleted before this column: its next delete finishes what is left.
		version: 72,
		name: "workspace_records_erased",
		statements: ["ALTER TABLE workspaces ADD COLUMN records_erased INTEGER NOT NULL DEFAULT 0"],
	},
	{
		// Null for a credential made by hand, or before these columns: its service is not known.
		version: 73,
		name: "vault_credential_catalog_source",
		statements: [
			"ALTER TABLE vault_credentials ADD COLUMN catalog_service TEXT",
			"ALTER TABLE vault_credentials ADD COLUMN catalog_credential TEXT",
		],
	},
	{
		// Only new writers request publication. Existing rows and writes from older Workers stay quiet.
		version: 74,
		name: "pending_resource_events",
		statements: [
			"ALTER TABLE files_v2 ADD COLUMN pending_creation_origin TEXT",
			"ALTER TABLE artifacts_v2 ADD COLUMN pending_creation INTEGER NOT NULL DEFAULT 0",
			"ALTER TABLE artifacts_v2 ADD COLUMN pending_version INTEGER",
			"ALTER TABLE artifacts_v2 ADD COLUMN pending_version_at INTEGER",
		],
	},
]
