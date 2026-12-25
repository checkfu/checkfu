# A budget preview shows a key only what it may read

`effect`, the answer to `POST /v1/budgets/{id}` with `dry_run: true`, counts what the change would stop in `running_session_count` and `running_automation_run_count`, for every key. `running_sessions` is there for a key with `sessions:read`, `running_automation_runs` with `automations:read`, and `daily_average_units` with `reaches_limit_at` with `usage:read`. `blocks_now` is also true for a budget that a request of unknown price blocks.

Config changes: none.
