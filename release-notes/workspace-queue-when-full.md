# A workspace can queue work by default when it is full

`POST /v1/workspaces/{id}` takes `limits.when_full`. With `queue`, a message or run sent through the API without `admission` waits for a slot while the workspace runs `max_running_sessions` sessions, as `admission: "queue"` already did when asked for. `admission: "reject"` still gets the refusal. The default stays `reject`, so nothing changes until it is set. It applies to `POST /v1/sessions/{id}/events` and to runs. Messages in `initial_events`, channels, automations and subagents keep their own handling of a full workspace. Like the other limits, only the deployment's root key may change it.

Config changes: none. Tenant storage gains a column on `workspaces` (migration 68).
