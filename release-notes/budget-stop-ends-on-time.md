# End a turn on time when a budget stops it

When settled spend reached twice a blocking budget or a session's `model_spend_limit_micro_usd`, the session became `idle` but its `session.status_idle` event and webhook came about 10 seconds later, the reply that crossed the limit was missing from the events, and the session's own `usage` left out the turn. The event now follows at once, the reply is kept, and `usage` includes what the turn spent. Budgets, `GET /v1/usage` and `GET /v1/sessions/{id}/usage` always counted it.

Config changes: none.
