# A waiting message says what it waits for and its place in line

The receipt of a `user.message` and each entry of `GET /v1/sessions/{id}/inputs` have two new fields. `queue_reason` is `running_turn` when the message waits for the session's own turn, and `running_session_limit` when it was sent with `admission: "queue"`, or the workspace's `limits.when_full` is `queue`, and it waits for one of the workspace's running sessions to go idle. In the inputs list it is `held` when the turn before it was stopped, so it needs another message to start. `queue_position` is the session's place in the workspace's line; 1 is next. A message that joins that line also writes a new event, `session.status_queued`, so a stream shows a wait instead of silence. `session.status_running` follows when its turn starts.

An SDK or CLI of release 0.0.9 or older does not know this event. The note "The TypeScript SDK keeps streaming when the server sends a new event type" says what to do before the upgrade.

Config changes: none.
