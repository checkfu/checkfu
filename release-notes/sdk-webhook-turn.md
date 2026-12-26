# The TypeScript SDK returns the turn of a session's webhook

`client.webhooks.unwrap()` and `unwrapWebhookEvent` return `data.turn` for `session.status_run_started`, `session.status_idled`, `session.status_terminated` and `session.outputs_recorded`. It is missing when the session was archived. The receiver guide now reads the last stop of the turn that an event is about, also when the session has gone on since.

Config changes: none
