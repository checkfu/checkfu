ALTER TABLE listing ADD COLUMN session_agent_version INTEGER;
ALTER TABLE listing ADD COLUMN deployment_id TEXT;
ALTER TABLE listing ADD COLUMN session_status TEXT;
ALTER TABLE listing ADD COLUMN session_status_seq INTEGER;

CREATE INDEX listing_sessions_by_agent_version ON listing (agent_id, session_agent_version, created_at, id)
	WHERE kind = 'session' AND status <= 1;

CREATE INDEX listing_sessions_by_deployment ON listing (deployment_id, created_at, id)
	WHERE kind = 'session' AND status <= 1;

CREATE INDEX listing_sessions_by_status ON listing (session_status, created_at, id)
	WHERE kind = 'session' AND status <= 1;

CREATE TABLE session_listing_memory (
	session_id TEXT NOT NULL,
	memory_store_id TEXT NOT NULL,
	PRIMARY KEY (memory_store_id, session_id)
);
