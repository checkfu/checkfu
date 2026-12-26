# The TypeScript SDK keeps streaming when the server sends a new event type

`sessions.events.stream` now yields an event type it does not know as `unknown_event`, with the event as sent under `raw`. Before, the stream failed unless you passed `allowUnknownEventTypes: true`, so an app on an older SDK could break when the server was upgraded. The option is gone: delete it from your calls. An event the SDK does know but that lacks required fields still fails the stream.

`checkfu sessions:events stream` prints such an event as it was sent.

Breaking: a TypeScript SDK or CLI of release 0.0.9 or older fails on an event type it does not know. This stops the event stream, `runWithLocalTools`, the Effect client's `sessions.listEvents` and the CLI's event list and `sessions connect`. The Python SDK passes every event on. A server of this release sends seven such types: `session.machine_used`, `session.model_fallback`, `session.status_queued`, `session.subagent_idle`, `session.agent_updated`, `user.message_steered` and `user.message_requeued`. `session.machine_used` is written in any session whose turn uses its machine. The other six appear only with fallback models, subagents, `admission: "queue"` or a workspace whose `limits.when_full` is `queue`, a move to another agent version, or a steered message. On a TypeScript SDK of 0.0.9 or older, pass `allowUnknownEventTypes: true` to `sessions.events.stream` before the server is upgraded; then upgrade the SDK and delete the option. The option covers only direct calls of `sessions.events.stream`: for the rest, and for the CLI, upgrade the client right after the server.

Breaking: `allowUnknownEventTypes` is gone from the SDK of this release, and TypeScript refuses a call that still passes it. Delete it when you upgrade the SDK. The type `AnyPromiseStreamOptions` is gone from `@checkfu/sdk` with it: use `PromiseStreamOptions`.

Breaking: in both TypeScript clients, an event from `sessions.events.stream` can now have the type `unknown_event` in every call, not only with `allowUnknownEventTypes: true`. Such an event has no `created_at`, so TypeScript refuses code that reads that field, or passes the event to a function that takes only the known events, such as `JsonSessionStreamEvent`, before the type is checked. Skip events whose `type` is `unknown_event` first, or let the function accept `UnknownSessionEventJson` too (`UnknownSessionEvent` in the Effect client).

Config changes: none
