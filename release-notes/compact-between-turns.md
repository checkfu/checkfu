# Compact works on an idle session

`POST /v1/sessions/{session_id}/compact` writes its summary again. The model request of the summary was refused because no turn was running, so a session with a long context got a 503.

- The summary is one model request of the session. It counts in the session's usage and spend and in the workspace's budgets. No session run's cost includes it, and a run's own spend limit does not apply to it.
- In a session that an automation run started, the summary counts in that run's budget while the run is going on, and no longer once it has ended.
- When a budget, the session's `model_spend_limit_micro_usd` or the budget of its unfinished automation run is spent, the request gets a 429 that says which. Nothing is sent to the provider.
- A fork that has not run a turn of its own yet gets a 409 that says to send it a message first. It gets its model with that turn.
- Resetting a context calls no model and is unchanged.

Config changes: none
