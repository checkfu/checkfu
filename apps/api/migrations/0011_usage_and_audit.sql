CREATE TABLE IF NOT EXISTS usage_ledger (
	id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL,
	session_id TEXT NOT NULL,
	agent_id TEXT NOT NULL,
	model TEXT NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	total_tokens INTEGER NOT NULL,
	cost_micro_usd INTEGER NOT NULL,
	occurred_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS usage_ledger_by_workspace_time
	ON usage_ledger (workspace_id, occurred_at_ms DESC, id DESC);

CREATE INDEX IF NOT EXISTS usage_ledger_by_session
	ON usage_ledger (session_id);

CREATE TABLE IF NOT EXISTS audit_records (
	id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL,
	sequence INTEGER NOT NULL,
	action TEXT NOT NULL,
	actor_id TEXT NOT NULL,
	resource_id TEXT NOT NULL,
	detail_json TEXT NOT NULL,
	previous_head_hash TEXT NOT NULL,
	content_hash TEXT NOT NULL,
	head_hash TEXT NOT NULL,
	redaction_target_record_id TEXT NOT NULL DEFAULT '',
	redaction_original_hash TEXT NOT NULL DEFAULT '',
	redaction_replacement_hash TEXT NOT NULL DEFAULT '',
	occurred_at_ms INTEGER NOT NULL,
	UNIQUE (workspace_id, sequence)
);

CREATE INDEX IF NOT EXISTS audit_records_by_workspace_seq
	ON audit_records (workspace_id, sequence DESC);

CREATE INDEX IF NOT EXISTS audit_records_by_workspace_action_time
	ON audit_records (workspace_id, action, occurred_at_ms DESC);
