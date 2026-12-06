ALTER TABLE listing ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'ws_default';

CREATE INDEX listing_live_by_workspace ON listing (workspace_id, kind, created_at, id) WHERE status = 0;

CREATE INDEX listing_kept_by_workspace ON listing (workspace_id, kind, created_at, id) WHERE status <= 1;

CREATE INDEX listing_live_by_workspace_agent ON listing (workspace_id, kind, agent_id, created_at, id) WHERE status = 0;

CREATE INDEX listing_kept_by_workspace_agent ON listing (workspace_id, kind, agent_id, created_at, id) WHERE status <= 1;
