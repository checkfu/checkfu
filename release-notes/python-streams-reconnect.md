# Follow a session from Python for as long as it runs

The Python client's `sessions.events.stream` used to end without an error when the server closed the connection, after about four minutes. It now reconnects after the last event it gave you and ends when the session is archived, like the TypeScript client.

After a lost answer or a `5xx`, it repeats a write only when that is safe. Archiving, and pausing or resuming a webhook or budget, are repeated. Resetting an Automation's state, saving its draft, replacing a signing secret, and deleting a memory or a session resource are sent again only when no connection was made or the API answered `429`. An exception's text now names the reason, such as `session_queue_full`, and a `403` raises `PermissionDeniedError`, a kind of `AuthenticationError`.

Breaking: in the Python client, a loop over `sessions.events.stream` that relied on the stream ending by itself now runs until the session is archived, so a script can hang. Leave the loop on the event you need: `break` when `event["type"]` is `session.status_idle` or `session.status_terminated`.

Config changes: none
