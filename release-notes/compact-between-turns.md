# Compact works on an idle session

`POST /v1/sessions/{session_id}/compact` writes its summary again. The model request of the summary was refused because no turn was running, so a session with a long context got a 503.

- The summary is one model request of the session. It counts in the session's usage and spend and in the workspace's budgets. No run's cost includes it, and a run's own spend limit does not apply to it.
- When a budget, the session's `model_spend_limit_micro_usd` or its automation run's budget is spent, the request gets a 429 that says which. Nothing is sent to the provider.
- Resetting a context calls no model and is unchanged.

Config changes: none
