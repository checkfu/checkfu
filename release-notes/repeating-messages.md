# A message to a session can repeat

A `user.message` takes `repeat`, a cron `expression` and an IANA `timezone`. The session sends the message at each of those times, at most once per clock hour. A product can give every end user a daily or weekly message in their own session without an Automation per user, so the limit on live Automations does not apply.

- The receipt and `GET /v1/sessions/{session_id}/inputs` show `repeat` and, in `scheduled_for`, the next time. `DELETE /v1/sessions/{session_id}/inputs/{input_id}` ends it, as archiving or deleting the session does.
- Each message sent is a `user.message` event with an ID of its own. It starts a turn under the same spend limits and budgets as any other message.
- Times missed while the service could not run are sent once. A time is skipped while the message sent before it still waits for its turn.
- A repeating message that comes due while a turn waits for an approval or another answer ends that turn, as any sent message does.
- While the workspace is paused, a message that came due waits and starts its turn once the workspace is resumed; later times are skipped.
- A repeating message counts as one of the 32 scheduled messages of a session. It is not sent together with `scheduled_for`, and a session token cannot set it.

Archiving a session now also removes its scheduled messages from the list of inputs.

A repeating message needs this release on every object. If you roll back, an older release sends each repeating message once more and then drops it.

Config changes: none.
