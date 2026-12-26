# A repeated session create in a paused workspace answers for its session

A session create with messages can open its session just before the workspace is paused, and the refusal then names that session. When you sent the create again with the same `Idempotency-Key` or `key`, the refusal named only the workspace. It now names the session again, with the same `409`, `workspace_paused` and message.

When the first create succeeded, sending it again while the workspace is paused now returns its session. It was refused with `409`.

A create that would open a new session with messages is still refused while the workspace is paused, and opens nothing. A mistake in the request, such as an agent ID that is not valid, is now reported before the pause.

Config changes: none
