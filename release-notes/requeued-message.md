# The event log says when a handed-over message has to wait again

A message handed to the running turn, with `POST /v1/sessions/{session_id}/inputs/{input_id}/steer` or `while_running: "steer"`, waits for a later turn when it came after that turn's last model call, or when the turn ended without an answer. The event log now gets `user.message_requeued` for it, with `requeued_event_id` and `turn`, the turn it waits for. The event comes before the ending turn's `session.status_idle`, so a client that follows the message knows that this turn did not answer it.

Breaking: a TypeScript SDK or CLI of release 0.0.9 or older fails on an event type it does not know, and `user.message_requeued` is one more such type. This stops the event stream, `runWithLocalTools`, the Effect client's `sessions.listEvents` and the CLI's event list and `sessions connect`. The Python SDK passes every event on. The event appears only in a session where a message was handed to a running turn. On a TypeScript SDK of 0.0.9 or older, pass `allowUnknownEventTypes: true` to `sessions.events.stream` before the server is upgraded; then upgrade the SDK and delete the option. The option covers only direct calls of `sessions.events.stream`: for the rest, and for the CLI, upgrade the client together with the server.

Config changes: none.
