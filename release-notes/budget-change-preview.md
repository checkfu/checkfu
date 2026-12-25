# Preview a budget change before saving it

`POST /v1/budgets/{id}` takes `dry_run: true`. It answers with the budget as it would be, saves nothing, and adds `effect`: what the budget's scope used per day over the last seven days (`daily_average_units`), when spend would reach `hard_limit` at that rate (`reaches_limit_at`), whether the budget would block at once (`blocks_now`), and the running sessions and automation runs it would stop. `reason` on an update is kept in the audit log. An update without these fields works as before.

Config changes: none.
