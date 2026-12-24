# Preview a budget change, and confirm one that stops work

`POST /v1/budgets/{id}` takes `dry_run: true`. It answers with the budget as it would be, saves nothing, and adds `effect`: what the budget's scope used per day over the last seven days (`daily_average_units`), when spend would reach `hard_limit` at that rate (`reaches_limit_at`), whether the budget would block at once (`blocks_now`), and the running sessions and automation runs it would stop. `reason` is kept in the audit log.

Breaking: a change that makes a budget block at once, such as a `hard_limit` below what is already spent, is refused with `409` and code `budget_confirmation_required`. The message names what it would stop. Send `confirm: true` to save it. `checkfu apply` does not send it: save such a change with `checkfu budgets update --confirm`, and then apply again. A new budget starts with nothing spent, so creating one needs no confirmation.

Config changes: none.
