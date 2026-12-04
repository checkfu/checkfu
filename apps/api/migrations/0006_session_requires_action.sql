ALTER TABLE listing ADD COLUMN session_requires_action INTEGER;
CREATE INDEX listing_sessions_by_requires_action
ON listing (session_requires_action, created_at, id) WHERE session_requires_action IS NOT NULL;
