# Create a budget safely a second time in the Dashboard

The Budgets page sends an `Idempotency-Key` with each new budget. When the answer to **Create budget** is lost, choosing it again without a change returns the budget that the first request made. A changed form makes a new one.

Config changes: none
