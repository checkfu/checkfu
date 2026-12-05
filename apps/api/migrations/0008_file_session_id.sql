ALTER TABLE listing ADD COLUMN file_session_id TEXT;
CREATE INDEX listing_files_by_session ON listing (file_session_id, created_at, id)
	WHERE kind = 'file' AND status = 0;
