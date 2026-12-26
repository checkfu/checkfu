# The event log says when a handed-over message has to wait again

A message handed to the running turn, with `POST /v1/sessions/{session_id}/inputs/{input_id}/steer` or `while_running: "steer"`, waits for a later turn when it came after that turn's last model call, or when the turn ended without an answer. The event log now gets `user.message_requeued` for it, with `requeued_event_id` and `turn`, the turn it waits for. The event comes before the ending turn's `session.status_idle`, so a client that follows the message knows that this turn did not answer it.

Breaking: `user.message_requeued` is one of the event types that a TypeScript SDK or CLI of release 0.0.9 or older does not know, and it appears only for a steered message. Before the upgrade, pass `allowUnknownEventTypes: true` to `sessions.events.stream` of the Promise client; upgrade the CLI, the Effect client and apps that call `runWithLocalTools` right after the server.

Config changes: none.
