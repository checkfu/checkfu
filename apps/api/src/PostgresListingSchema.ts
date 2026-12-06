export const POSTGRES_LISTING_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS listing (
	kind TEXT NOT NULL,
	id TEXT COLLATE "C" NOT NULL,
	created_at BIGINT NOT NULL,
	agent_id TEXT,
	status INTEGER NOT NULL,
	PRIMARY KEY (kind, id)
)`,
	"CREATE INDEX IF NOT EXISTS listing_live ON listing (kind, created_at, id) WHERE status = 0",
	"CREATE INDEX IF NOT EXISTS listing_live_by_agent ON listing (kind, agent_id, created_at, id) WHERE status = 0",
	"CREATE INDEX IF NOT EXISTS listing_kept ON listing (kind, created_at, id) WHERE status <= 1",
	"CREATE INDEX IF NOT EXISTS listing_kept_by_agent ON listing (kind, agent_id, created_at, id) WHERE status <= 1",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS session_agent_version BIGINT",
	`ALTER TABLE listing ADD COLUMN IF NOT EXISTS session_title_search TEXT COLLATE "C"`,
	`ALTER TABLE listing ADD COLUMN IF NOT EXISTS file_name_search TEXT COLLATE "C"`,
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS resource_created_at BIGINT",
	`ALTER TABLE listing ADD COLUMN IF NOT EXISTS resource_name_search TEXT COLLATE "C"`,
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS resource_name_version BIGINT",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS deployment_id TEXT",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS session_status TEXT",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS session_status_seq BIGINT",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS session_requires_action INTEGER",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS run_trigger TEXT",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS run_has_error INTEGER",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS file_session_id TEXT",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS run_status TEXT",
	"ALTER TABLE listing ADD COLUMN IF NOT EXISTS workspace_id TEXT NOT NULL DEFAULT 'ws_default'",
	"CREATE INDEX IF NOT EXISTS listing_live_by_workspace ON listing (workspace_id, kind, created_at, id) WHERE status = 0",
	"CREATE INDEX IF NOT EXISTS listing_kept_by_workspace ON listing (workspace_id, kind, created_at, id) WHERE status <= 1",
	"CREATE INDEX IF NOT EXISTS listing_live_by_workspace_agent ON listing (workspace_id, kind, agent_id, created_at, id) WHERE status = 0",
	"CREATE INDEX IF NOT EXISTS listing_kept_by_workspace_agent ON listing (workspace_id, kind, agent_id, created_at, id) WHERE status <= 1",
	`CREATE INDEX IF NOT EXISTS listing_sessions_by_agent_version
	ON listing (agent_id, session_agent_version, created_at, id) WHERE kind = 'session' AND status <= 1`,
	`CREATE INDEX IF NOT EXISTS listing_sessions_by_deployment
	ON listing (deployment_id, created_at, id) WHERE kind = 'session' AND status <= 1`,
	`CREATE INDEX IF NOT EXISTS listing_sessions_by_status
	ON listing (session_status, created_at, id) WHERE kind = 'session' AND status <= 1`,
	`CREATE INDEX IF NOT EXISTS listing_sessions_by_requires_action
	ON listing (session_requires_action, created_at, id) WHERE session_requires_action IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS listing_runs_by_deployment
	ON listing (deployment_id, created_at, id) WHERE kind = 'deployment_run' AND status = 0`,
	`CREATE INDEX IF NOT EXISTS listing_files_by_session
	ON listing (file_session_id, created_at, id) WHERE kind = 'file' AND status = 0`,
	`CREATE TABLE IF NOT EXISTS session_listing_memory (
	session_id TEXT NOT NULL,
	memory_store_id TEXT NOT NULL,
	PRIMARY KEY (memory_store_id, session_id)
)`,
] as const
