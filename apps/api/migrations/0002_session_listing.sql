ALTER TABLE listing ADD COLUMN session_agent_version INTEGER;
ALTER TABLE listing ADD COLUMN session_automation_id TEXT;
ALTER TABLE listing ADD COLUMN session_memory_store_ids TEXT;

CREATE INDEX listing_by_automation ON listing (session_automation_id, created_at, id) WHERE kind = 'session';
