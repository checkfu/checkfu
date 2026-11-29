ALTER TABLE listing ADD COLUMN run_trigger TEXT;
ALTER TABLE listing ADD COLUMN run_has_error INTEGER;

CREATE INDEX listing_runs_by_deployment ON listing (deployment_id, created_at, id)
	WHERE kind = 'deployment_run' AND status = 0;
