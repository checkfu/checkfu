# Retry a budget create safely

`POST /v1/budgets` takes an `Idempotency-Key`. A repeat with the same key and body answers with the budget the first request made, and a different body answers 409 with `idempotency_key_reused`. Before, a retry after a lost answer made a second budget.

Config changes: none.
