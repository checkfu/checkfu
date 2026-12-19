# Work can wait in line for a running slot

A `user.message` event and `POST /v1/sessions/{id}/runs` accept `admission: "queue"`. When the workspace already runs `max_running_sessions` sessions, a message sent that way is accepted rather than refused with `429 workspace_concurrency_limited`. It waits as a queued message (listed by `GET /v1/sessions/{id}/inputs`), and its turn starts when a slot frees, in the order sessions joined the line. A message that does not ask to wait is still refused, including when a slot is free but promised to a session already in line. A message that waits an hour is dropped, and the session logs a `session.error` of type `admission_timeout`. The default, `admission: "reject"`, behaves as before.

Config changes: none. Tenant storage gains an `admission_queue` table (migration 27).
