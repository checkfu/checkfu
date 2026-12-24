# Follow a session from Python for as long as it runs

The Python client's `sessions.events.stream` used to end without an error when the server closed the connection, after about four minutes. It now reconnects after the last event it gave you and ends when the session is archived, like the TypeScript client. A loop that relied on the stream ending by itself must now stop on the event it needs, such as `session.status_idle`.

It also repeats a failed write only when the API marks it safe: resetting an Automation's state, saving its draft, replacing a signing secret, and deleting a memory or a session resource are now sent once, while archiving, pausing and resuming are retried. An exception's text now names the reason, such as `session_queue_full`, and a `403` raises `PermissionDeniedError`, a kind of `AuthenticationError`.

Config changes: none
